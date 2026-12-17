import { describe, expect, test } from "bun:test";
import type { PluginLiveServerSocketCloseEvent, PluginLiveServerSocketData } from "@tsukaima/sdk";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_BASE_URL,
	GEMINI_LIVE_CANCEL_EVENT,
	GEMINI_LIVE_CONNECT_EVENT,
	GEMINI_LIVE_WS_URL,
	GeminiLiveInteractionError,
	GeminiLiveInteractionsClient,
	type GeminiLiveErrorCode,
} from "../src/services/ai-provider-live-gemini.ts";
import {
	API_KEY,
	captureError,
	captureThrow,
	createFetch,
	createRequest,
	expectNoKey,
	jsonResponse,
	rejectionOf,
	socketFactory,
	waitFor,
} from "./ai-provider-live-gemini-fixtures.ts";

describe("Gemini Live interaction cancellation", () => {
	test("cancels over REST without opening a cleanup socket", async () => {
		const { fetchImpl, requests } = createFetch(() => new Response(null, { status: 200 }));
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: fetchImpl,
			webSocketFactory: factory,
		});
		await expect(client.cancelLiveInteraction({ interactionId: "int 1" })).resolves.toEqual({
			cancelled: true,
			fallbackUsed: false,
		});
		expect(requests[0]).toMatchObject({
			url: `${GEMINI_LIVE_BASE_URL}/v1beta/interactions/int%201/cancel`,
			method: "POST",
			headers: { "x-goog-api-key": API_KEY },
			hasBody: false,
		});
		expect(sockets).toHaveLength(0);
	});

	test("falls back to a cleanup WebSocket with connect and cancel on REST failure", async () => {
		const { fetchImpl } = createFetch(() => new Response(null, { status: 500 }));
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: fetchImpl,
			webSocketFactory: factory,
		});
		const pending = client.cancelLiveInteraction({ interactionId: "int/1" });
		await waitFor(() => sockets.length === 1);
		const socket = sockets[0]!;
		expect(socket.url).toBe(GEMINI_LIVE_WS_URL);
		expect(socket.headers).toEqual({ "x-goog-api-key": API_KEY });
		socket.emit("open");
		await expect(pending).resolves.toEqual({ cancelled: true, fallbackUsed: true });
		expect(socket.sent).toEqual([
			JSON.stringify({ event_type: GEMINI_LIVE_CONNECT_EVENT, id: "int/1" }),
			JSON.stringify({ event_type: GEMINI_LIVE_CANCEL_EVENT }),
		]);
		expect(socket.closes).toEqual([{ code: 1000, reason: "cancelled" }]);
	});

	test("retries one cleanup socket and reports false when both fail", async () => {
		const { fetchImpl } = createFetch(() => new Response(null, { status: 500 }));
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: fetchImpl,
			webSocketFactory: factory,
		});
		const pending = client.cancelLiveInteraction({ interactionId: "int-1" });
		await waitFor(() => sockets.length === 1);
		sockets[0]!.emit("error");
		await waitFor(() => sockets.length === 2);
		sockets[1]!.emit("open");
		await expect(pending).resolves.toEqual({ cancelled: true, fallbackUsed: true });

		const bothFail = client.cancelLiveInteraction({ interactionId: "int-1" });
		await waitFor(() => sockets.length === 3);
		sockets[2]!.emit("error");
		await waitFor(() => sockets.length === 4);
		sockets[3]!.emit("error");
		await expect(bothFail).resolves.toEqual({ cancelled: false, fallbackUsed: true });
	});

	test("propagates quota, auth, and abort errors without fallback", async () => {
		for (const [status, code] of [
			[429, "LIVE_QUOTA_EXHAUSTED"],
			[401, "LIVE_AUTH_FAILED"],
		] as const) {
			const { fetchImpl } = createFetch(() => new Response(null, { status }));
			const { factory, sockets } = socketFactory();
			const client = new GeminiLiveInteractionsClient({
				apiKey: API_KEY,
				fetch: fetchImpl,
				webSocketFactory: factory,
			});
			const error = await captureError(() =>
				client.cancelLiveInteraction({ interactionId: "int-1" }),
			);
			expect(error.code).toBe(code);
			expect(error.status).toBe(status);
			expect(sockets).toHaveLength(0);
		}

		const { fetchImpl } = createFetch(() => new Response(null, { status: 500 }));
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: fetchImpl,
			webSocketFactory: factory,
		});
		const controller = new AbortController();
		const pending = rejectionOf(
			client.cancelLiveInteraction({ interactionId: "int-1", signal: controller.signal }),
		);
		await waitFor(() => sockets.length === 1);
		controller.abort();
		const aborted = await pending;
		expect(aborted).toBeInstanceOf(GeminiLiveInteractionError);
		expect((aborted as GeminiLiveInteractionError).code).toBe("LIVE_ABORTED");
		expect(sockets[0]!.closes).toEqual([{ code: 1000, reason: "aborted" }]);
	});
});

describe("Gemini Live error mapping and key isolation", () => {
	test("maps HTTP statuses including quota fallback hints", async () => {
		const cases: readonly (readonly [number, GeminiLiveErrorCode])[] = [
			[400, "LIVE_INVALID_REQUEST"],
			[401, "LIVE_AUTH_FAILED"],
			[403, "LIVE_AUTH_FAILED"],
			[404, "LIVE_NOT_FOUND"],
			[422, "LIVE_INVALID_REQUEST"],
			[429, "LIVE_QUOTA_EXHAUSTED"],
			[500, "LIVE_UPSTREAM_ERROR"],
			[503, "LIVE_UPSTREAM_ERROR"],
		];
		for (const [status, code] of cases) {
			const { fetchImpl } = createFetch(() => new Response("{}", { status }));
			const client = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: fetchImpl });
			const error = await captureError(() => client.createLiveInteraction(createRequest()));
			expect(error.code).toBe(code);
			expect(error.status).toBe(status);
			expectNoKey(error);
		}
		const { fetchImpl } = createFetch(() => new Response("{}", { status: 429 }));
		const client = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: fetchImpl });
		const quota = await captureError(() => client.createLiveInteraction(createRequest()));
		expect(quota.fallbackModelId).toBe(GEMINI_LIVE_1_MODEL);
		expect(quota.hint).toContain(GEMINI_LIVE_1_MODEL);
	});

	test("redacts network, JSON, response-id, request-id, and configuration errors", async () => {
		const { fetchImpl: networkFetch } = createFetch(() => {
			throw new Error(`connect failed for ${API_KEY}`);
		});
		const networkClient = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: networkFetch,
		});
		const networkError = await captureError(() =>
			networkClient.createLiveInteraction(createRequest()),
		);
		expect(networkError.code).toBe("LIVE_NETWORK_ERROR");
		expectNoKey(networkError);

		const { fetchImpl: jsonFetch } = createFetch(() => new Response("not-json", { status: 200 }));
		const jsonClient = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: jsonFetch });
		const jsonError = await captureError(() => jsonClient.createLiveInteraction(createRequest()));
		expect(jsonError.code).toBe("LIVE_INVALID_RESPONSE");
		expectNoKey(jsonError);

		const { fetchImpl: leakIdFetch } = createFetch(() => jsonResponse({ id: API_KEY }));
		const leakIdClient = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: leakIdFetch,
		});
		const leakIdError = await captureError(() =>
			leakIdClient.createLiveInteraction(createRequest()),
		);
		expect(leakIdError.code).toBe("LIVE_INVALID_RESPONSE");
		expectNoKey(leakIdError);

		const { fetchImpl: noCallFetch, requests } = createFetch(() => jsonResponse({ id: "unused" }));
		const requestIdClient = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			fetch: noCallFetch,
		});
		const requestIdError = await captureError(() =>
			requestIdClient.mintLiveEphemeralToken({ interactionId: API_KEY }),
		);
		expect(requestIdError.code).toBe("LIVE_INVALID_REQUEST");
		expect(requests).toHaveLength(0);
		expectNoKey(requestIdError);

		const baseUrlError = captureThrow(
			() =>
				new GeminiLiveInteractionsClient({
					apiKey: API_KEY,
					baseUrl: `https://example.test/${API_KEY}`,
				}),
		);
		expect(baseUrlError).toBeInstanceOf(GeminiLiveInteractionError);
		expect((baseUrlError as GeminiLiveInteractionError).code).toBe("LIVE_INVALID_REQUEST");
		expectNoKey(baseUrlError);

		const { fetchImpl: unusedFetch, requests: unusedRequests } = createFetch(() =>
			jsonResponse({ id: "unused" }),
		);
		const unconfigured = new GeminiLiveInteractionsClient({
			apiKey: "   ",
			fetch: unusedFetch,
		});
		const missingKey = await captureError(() =>
			unconfigured.createLiveInteraction(createRequest()),
		);
		expect(missingKey.code).toBe("LIVE_NOT_CONFIGURED");
		expect(unusedRequests).toHaveLength(0);
	});

	test("maps abort errors and pre-aborted signals without leaking the key", async () => {
		const { fetchImpl } = createFetch(() => {
			const error = new Error(`aborted ${API_KEY}`);
			error.name = "AbortError";
			throw error;
		});
		const client = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: fetchImpl });
		const abortError = await captureError(() => client.createLiveInteraction(createRequest()));
		expect(abortError.code).toBe("LIVE_ABORTED");
		expectNoKey(abortError);

		const { fetchImpl: noCallFetch, requests } = createFetch(() => jsonResponse({ id: "unused" }));
		const preAborted = new GeminiLiveInteractionsClient({ apiKey: API_KEY, fetch: noCallFetch });
		const controller = new AbortController();
		controller.abort();
		const preAbortedError = await captureError(() =>
			preAborted.createLiveInteraction(createRequest({ signal: controller.signal })),
		);
		expect(preAbortedError.code).toBe("LIVE_ABORTED");
		expect(requests).toHaveLength(0);
		expectNoKey(preAbortedError);
	});
});

describe("Gemini Live server WebSocket", () => {
	test("opens the upstream socket with headers and redacts frames and events", async () => {
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			webSocketFactory: factory,
		});
		const messages: PluginLiveServerSocketData[] = [];
		const closed: PluginLiveServerSocketCloseEvent[] = [];
		const errors: Error[] = [];
		const pending = client.openLiveServerWebSocket({
			interactionId: "int-ws",
			onClose: (event) => closed.push(event),
			onError: (error) => errors.push(error),
			onMessage: (data) => messages.push(data),
		});
		await waitFor(() => sockets.length === 1);
		const socket = sockets[0]!;
		expect(socket.url).toBe(GEMINI_LIVE_WS_URL);
		expect(socket.headers).toEqual({ "x-goog-api-key": API_KEY });
		socket.emit("open");
		const handle = await pending;
		expect(socket.sent).toEqual([]);
		expectNoKey(handle);

		handle.send("heartbeat");
		expect(socket.sent).toEqual(["heartbeat"]);
		socket.emit("message", { data: `server echo ${API_KEY}` });
		const binary = new Uint8Array([1, 2, 3]);
		socket.emit("message", { data: binary });
		const buffer = new ArrayBuffer(2);
		socket.emit("message", { data: buffer });
		expect(messages).toEqual(["server echo [REDACTED]", binary, buffer]);
		expectNoKey(messages);

		socket.emit("close", { code: 1011, reason: `closed ${API_KEY}` });
		expect(closed).toEqual([{ code: 1011, reason: "closed [REDACTED]" }]);
		socket.emit("error");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(GeminiLiveInteractionError);
		expect((errors[0] as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(errors[0]);
	});

	test("rejects before-open close, abort, factory errors, and socket write errors", async () => {
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			webSocketFactory: factory,
		});
		const closedEarly = rejectionOf(
			client.openLiveServerWebSocket({ interactionId: "int-1", onMessage: () => {} }),
		);
		await waitFor(() => sockets.length === 1);
		sockets[0]!.emit("close", { code: 1006, reason: `leak ${API_KEY}` });
		const closedError = await closedEarly;
		expect(closedError).toBeInstanceOf(GeminiLiveInteractionError);
		expect((closedError as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(closedError);

		const controller = new AbortController();
		const aborted = rejectionOf(
			client.openLiveServerWebSocket({
				interactionId: "int-2",
				onMessage: () => {},
				signal: controller.signal,
			}),
		);
		await waitFor(() => sockets.length === 2);
		controller.abort();
		const abortError = await aborted;
		expect((abortError as GeminiLiveInteractionError).code).toBe("LIVE_ABORTED");
		expect(sockets[1]!.closes).toEqual([{ code: 1000, reason: "aborted" }]);

		const throwingClient = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			webSocketFactory: () => {
				throw new Error(`factory failed ${API_KEY}`);
			},
		});
		const factoryError = await captureError(() =>
			throwingClient.openLiveServerWebSocket({ interactionId: "int-3", onMessage: () => {} }),
		);
		expect(factoryError.code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(factoryError);

		const { factory: writeFactory, sockets: writeSockets } = socketFactory();
		const writeClient = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			webSocketFactory: writeFactory,
		});
		const pending = writeClient.openLiveServerWebSocket({
			interactionId: "int-4",
			onMessage: () => {},
		});
		await waitFor(() => writeSockets.length === 1);
		writeSockets[0]!.emit("open");
		const handle = await pending;
		writeSockets[0]!.sendError = new Error(`send failed ${API_KEY}`);
		expect(() => handle.send("payload")).toThrow(GeminiLiveInteractionError);
		try {
			handle.send("payload");
		} catch (error) {
			expect((error as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
			expectNoKey(error);
		}
		writeSockets[0]!.closeError = new Error(`close failed ${API_KEY}`);
		let closeError: unknown;
		try {
			handle.close();
		} catch (error) {
			closeError = error;
		}
		expect(closeError).toBeInstanceOf(GeminiLiveInteractionError);
		expect((closeError as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(closeError);
	});

	test("rejects pre-aborted signals and validates interaction ids before opening", async () => {
		const { factory, sockets } = socketFactory();
		const client = new GeminiLiveInteractionsClient({
			apiKey: API_KEY,
			webSocketFactory: factory,
		});
		const controller = new AbortController();
		controller.abort();
		const aborted = await captureError(() =>
			client.openLiveServerWebSocket({
				interactionId: "int-1",
				onMessage: () => {},
				signal: controller.signal,
			}),
		);
		expect(aborted.code).toBe("LIVE_ABORTED");
		expect(sockets).toHaveLength(0);

		const invalid = await captureError(() =>
			client.openLiveServerWebSocket({ interactionId: API_KEY, onMessage: () => {} }),
		);
		expect(invalid.code).toBe("LIVE_INVALID_REQUEST");
		expect(sockets).toHaveLength(0);
		expectNoKey(invalid);
	});
});
