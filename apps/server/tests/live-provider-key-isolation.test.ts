import { describe, expect, test } from "bun:test";
import type {
	PluginLiveServerSocketCloseEvent,
	PluginLiveServerSocketData,
	PluginModelProvider,
} from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { AiProviderRegistry } from "../src/services/ai-provider-registry.ts";
import {
	GeminiLiveInteractionError,
	GeminiLiveInteractionsClient,
	type GeminiLiveFetch,
	type GeminiLiveWebSocketFactory,
} from "../src/services/ai-provider-live-gemini.ts";
import type { PluginHost } from "../src/services/plugin-host.ts";
import { PluginModelBroker } from "../src/services/plugin-model-broker.ts";
import {
	API_KEY,
	HEX_TOKEN,
	NOW,
	captureError,
	captureThrow,
	createFetch,
	createRequest,
	expectNoKey,
	jsonResponse,
	socketFactory,
	waitFor,
	type CapturedRequest,
} from "./ai-provider-live-gemini-fixtures.ts";

function liveProvider(
	liveSession: GeminiLiveInteractionsClient,
	configured = true,
): PluginModelProvider {
	return {
		createPort: () => ({ modelId: "", models: [], providerId: "gemini" }),
		id: "gemini",
		isConfigured: () => configured,
		liveSession,
	};
}

function asFetch(fn: GeminiLiveFetch): typeof globalThis.fetch {
	return Object.assign(fn, { preconnect: () => {} }) as unknown as typeof globalThis.fetch;
}

function createLiveBroker(
	respond: (request: CapturedRequest) => Response | Promise<Response>,
	options: { readonly webSocketFactory?: GeminiLiveWebSocketFactory | undefined } = {},
) {
	const { fetchImpl, requests } = createFetch(respond);
	const { factory, sockets } = socketFactory();
	const client = new GeminiLiveInteractionsClient({
		apiKey: API_KEY,
		fetch: fetchImpl,
		now: () => NOW,
		providerId: "gemini",
		webSocketFactory: options.webSocketFactory ?? factory,
	});
	const broker = new PluginModelBroker();
	broker.registerProvider("test", liveProvider(client));
	return { broker, client, requests, sockets };
}

describe("Live provider key isolation through PluginModelBroker", () => {
	test("keeps the API key out of every returned value and upstream URL", async () => {
		const { broker, requests, sockets } = createLiveBroker((request) => {
			if (request.method === "POST" && request.url.endsWith("/interactions")) {
				return jsonResponse({ id: "int-1" });
			}
			if (request.method === "POST" && request.url.endsWith("/auth_tokens")) {
				return jsonResponse({
					auth_token: `auth_tokens/${HEX_TOKEN}`,
					expires_at: "2026-12-18T00:20:00.000Z",
				});
			}
			if (request.method === "DELETE") return new Response(null, { status: 204 });
			if (request.method === "POST" && request.url.endsWith("/cancel")) {
				return new Response(null, { status: 200 });
			}
			return jsonResponse({}, 404);
		});

		const created = await broker.createLiveInteraction(createRequest({ providerId: "gemini" }));
		expect(created).toMatchObject({
			interactionId: "int-1",
			modelId: "gemini-live-duplex-1",
			providerId: "gemini",
		});
		expectNoKey(created, JSON.stringify(created));

		const minted = await broker.mintLiveEphemeralToken({
			interactionId: "int-1",
			providerId: "gemini",
		});
		expect(minted).toEqual({
			authToken: `auth_tokens/${HEX_TOKEN}`,
			expiresAt: "2026-12-18T00:20:00.000Z",
		});
		expectNoKey(minted, JSON.stringify(minted));

		const revoked = await broker.revokeLiveEphemeralToken({
			authToken: `auth_tokens/${HEX_TOKEN}`,
			interactionId: "int-1",
			providerId: "gemini",
		});
		expect(revoked).toEqual({ revoked: true });
		expectNoKey(revoked, JSON.stringify(revoked));

		const cancelled = await broker.cancelLiveInteraction({
			interactionId: "int-1",
			providerId: "gemini",
		});
		expect(cancelled).toEqual({ cancelled: true, fallbackUsed: false });
		expectNoKey(cancelled, JSON.stringify(cancelled));

		const pending = broker.openLiveServerWebSocket({
			interactionId: "int-1",
			onMessage: () => {},
			providerId: "gemini",
		});
		await waitFor(() => sockets.length === 1);
		sockets[0]!.emit("open");
		const handle = await pending;
		expectNoKey(handle, JSON.stringify(handle));
		handle.send("client-payload");
		expect(sockets[0]!.sent).toEqual(["client-payload"]);
		handle.close(1000, "done");
		expect(sockets[0]!.closes).toEqual([{ code: 1000, reason: "done" }]);

		expect(requests).toHaveLength(4);
		for (const request of requests) {
			expect(request.url).not.toContain(API_KEY);
			expect(request.url).not.toContain(encodeURIComponent(API_KEY));
			expect(request.headers["x-goog-api-key"]).toBe(API_KEY);
			expect(JSON.stringify(request.body ?? null)).not.toContain(API_KEY);
		}
		expect(sockets[0]!.url).not.toContain(API_KEY);
		expect(sockets[0]!.headers).toEqual({ "x-goog-api-key": API_KEY });

		expectNoKey(
			JSON.stringify(broker.providers()),
			JSON.stringify(broker.provider("gemini")),
			JSON.stringify(broker.provider("gemini")?.liveSession),
		);
	});

	test("redacts the API key from errors thrown or returned by every broker method", async () => {
		const network = createLiveBroker(() => {
			throw new Error(`network failed using ${API_KEY}`);
		});
		const createError = await captureError(() =>
			network.broker.createLiveInteraction(createRequest({ providerId: "gemini" })),
		);
		expect(createError.code).toBe("LIVE_NETWORK_ERROR");
		expectNoKey(createError);

		const leakyMint = createLiveBroker(() =>
			jsonResponse({ auth_token: API_KEY, expires_at: `2026-12-18T00:20:00.000Z ${API_KEY}` }),
		);
		const mintError = await captureError(() =>
			leakyMint.broker.mintLiveEphemeralToken({ interactionId: "int-1", providerId: "gemini" }),
		);
		expect(mintError.code).toBe("LIVE_INVALID_RESPONSE");
		expectNoKey(mintError);

		const leakyRevoke = createLiveBroker(
			() => new Response(`upstream error body ${API_KEY}`, { status: 500 }),
		);
		const revokeError = await captureError(() =>
			leakyRevoke.broker.revokeLiveEphemeralToken({
				authToken: HEX_TOKEN,
				interactionId: "int-1",
				providerId: "gemini",
			}),
		);
		expect(revokeError.code).toBe("LIVE_UPSTREAM_ERROR");
		expectNoKey(revokeError);

		const invalidToken = await leakyRevoke.broker.revokeLiveEphemeralToken({
			authToken: API_KEY,
			interactionId: "int-1",
			providerId: "gemini",
		});
		expect(invalidToken).toEqual({ revoked: false });
		expectNoKey(invalidToken, JSON.stringify(invalidToken));

		const leakyCancel = createLiveBroker(
			() => new Response(`auth denied ${API_KEY}`, { status: 401 }),
		);
		const cancelError = await captureError(() =>
			leakyCancel.broker.cancelLiveInteraction({ interactionId: "int-1", providerId: "gemini" }),
		);
		expect(cancelError.code).toBe("LIVE_AUTH_FAILED");
		expectNoKey(cancelError);

		const fallbackCancel = createLiveBroker(() => new Response("{}", { status: 500 }));
		const pendingCancel = fallbackCancel.broker.cancelLiveInteraction({
			interactionId: "int-1",
			providerId: "gemini",
		});
		await waitFor(() => fallbackCancel.sockets.length === 1);
		fallbackCancel.sockets[0]!.emit("error");
		await waitFor(() => fallbackCancel.sockets.length === 2);
		fallbackCancel.sockets[1]!.emit("error");
		const cancelResult = await pendingCancel;
		expect(cancelResult).toEqual({ cancelled: false, fallbackUsed: true });
		expectNoKey(cancelResult, JSON.stringify(cancelResult));

		const leakyCreateId = createLiveBroker(() => jsonResponse({ id: API_KEY }));
		const createIdError = await captureError(() =>
			leakyCreateId.broker.createLiveInteraction(createRequest({ providerId: "gemini" })),
		);
		expect(createIdError.code).toBe("LIVE_INVALID_RESPONSE");
		expectNoKey(createIdError);

		const invalidId = createLiveBroker(() => jsonResponse({ id: "unused" }));
		for (const call of [
			() =>
				invalidId.broker.mintLiveEphemeralToken({
					interactionId: API_KEY,
					providerId: "gemini",
				}),
			() =>
				invalidId.broker.revokeLiveEphemeralToken({
					authToken: HEX_TOKEN,
					interactionId: API_KEY,
					providerId: "gemini",
				}),
			() =>
				invalidId.broker.cancelLiveInteraction({
					interactionId: API_KEY,
					providerId: "gemini",
				}),
			() =>
				invalidId.broker.openLiveServerWebSocket({
					interactionId: API_KEY,
					onMessage: () => {},
					providerId: "gemini",
				}),
		]) {
			const error = await captureError(call);
			expect(error.code).toBe("LIVE_INVALID_REQUEST");
			expectNoKey(error);
		}
		expect(invalidId.requests).toHaveLength(0);
		expect(invalidId.sockets).toHaveLength(0);

		const throwingWebSocket = createLiveBroker(() => jsonResponse({}), {
			webSocketFactory: () => {
				throw new Error(`websocket open failed with ${API_KEY}`);
			},
		});
		const openError = await captureError(() =>
			throwingWebSocket.broker.openLiveServerWebSocket({
				interactionId: "int-1",
				onMessage: () => {},
				providerId: "gemini",
			}),
		);
		expect(openError.code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(openError);
	});

	test("maps quota and auth failures through the broker with safe fallback hints", async () => {
		const quota = createLiveBroker(() => new Response(`quota ${API_KEY}`, { status: 429 }));
		for (const call of [
			() => quota.broker.createLiveInteraction(createRequest({ providerId: "gemini" })),
			() =>
				quota.broker.mintLiveEphemeralToken({
					interactionId: "int-1",
					providerId: "gemini",
				}),
			() =>
				quota.broker.revokeLiveEphemeralToken({
					authToken: HEX_TOKEN,
					interactionId: "int-1",
					providerId: "gemini",
				}),
			() =>
				quota.broker.cancelLiveInteraction({
					interactionId: "int-1",
					providerId: "gemini",
				}),
		]) {
			const error = await captureError(call);
			expect(error).toBeInstanceOf(GeminiLiveInteractionError);
			expect(error.code).toBe("LIVE_QUOTA_EXHAUSTED");
			expect(error.status).toBe(429);
			expect(error.fallbackModelId).toBe("gemini-live-1");
			expect(error.hint).toContain("gemini-live-1");
			expectNoKey(error);
		}

		const auth = createLiveBroker(() => new Response(`forbidden ${API_KEY}`, { status: 403 }));
		const authError = await captureError(() =>
			auth.broker.createLiveInteraction(createRequest({ providerId: "gemini" })),
		);
		expect(authError.code).toBe("LIVE_AUTH_FAILED");
		expect(authError.status).toBe(403);
		expectNoKey(authError);

		const notFound = createLiveBroker(() => new Response(null, { status: 404 }));
		await expect(
			notFound.broker.revokeLiveEphemeralToken({
				authToken: HEX_TOKEN,
				interactionId: "int-1",
				providerId: "gemini",
			}),
		).resolves.toEqual({ revoked: false });
	});

	test("redacts WebSocket frames, close reasons, and socket errors exposed via the broker handle", async () => {
		const { broker, sockets } = createLiveBroker(() => jsonResponse({}));
		const messages: PluginLiveServerSocketData[] = [];
		const closed: PluginLiveServerSocketCloseEvent[] = [];
		const errors: Error[] = [];
		const pending = broker.openLiveServerWebSocket({
			interactionId: "int-ws",
			onClose: (event) => closed.push(event),
			onError: (error) => errors.push(error),
			onMessage: (data) => messages.push(data),
			providerId: "gemini",
		});
		await waitFor(() => sockets.length === 1);
		const socket = sockets[0]!;
		expect(socket.url).not.toContain(API_KEY);
		expect(socket.headers).toEqual({ "x-goog-api-key": API_KEY });
		socket.emit("open");
		const handle = await pending;

		socket.emit("message", { data: `server echo ${API_KEY}` });
		const binary = new Uint8Array([4, 5, 6]);
		socket.emit("message", { data: binary });
		expect(messages).toEqual(["server echo [REDACTED]", binary]);
		expectNoKey(messages);

		socket.emit("close", { code: 1011, reason: `closed ${API_KEY}` });
		expect(closed).toEqual([{ code: 1011, reason: "closed [REDACTED]" }]);
		expectNoKey(closed);

		socket.emit("error");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(GeminiLiveInteractionError);
		expect((errors[0] as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(errors[0]);

		socket.sendError = new Error(`send failed ${API_KEY}`);
		const sendError = captureThrow(() => handle.send("payload"));
		expect(sendError).toBeInstanceOf(GeminiLiveInteractionError);
		expect((sendError as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(sendError);

		socket.closeError = new Error(`close failed ${API_KEY}`);
		const closeError = captureThrow(() => handle.close(1000, "done"));
		expect(closeError).toBeInstanceOf(GeminiLiveInteractionError);
		expect((closeError as GeminiLiveInteractionError).code).toBe("LIVE_WEBSOCKET_ERROR");
		expectNoKey(closeError);
		expectNoKey(handle, JSON.stringify(handle));
	});

	test("keeps registry and provider catalog serialization free of the API key", async () => {
		const { fetchImpl } = createFetch(() => new Response("{}", { status: 429 }));
		const providers = new Map<string, PluginModelProvider>();
		const host = {
			registerModelProvider: (_ownerId: string, registered: PluginModelProvider) => {
				providers.set(registered.id, registered);
				return () => {
					providers.delete(registered.id);
				};
			},
		} as unknown as PluginHost;
		const registry = new AiProviderRegistry({
			database: () => undefined,
			env: { GEMINI_API_KEY: API_KEY },
			fetch: asFetch(fetchImpl),
			logger: createLogger({ capacity: 100, level: "error", target: "test" }),
			pluginHost: () => host,
		});
		try {
			await registry.start();
			await registry.upsert({
				profile: {
					enabled: true,
					id: "default",
					kind: "gemini",
					models: [{ enabled: true, id: "gemini-live-duplex-1", modelType: "audio" }],
				},
			});
			const gemini = providers.get("gemini");
			expect(gemini?.liveSession).toBeDefined();
			expectNoKey(
				JSON.stringify(registry.list()),
				JSON.stringify(gemini),
				JSON.stringify(gemini?.liveSession),
				String(gemini?.liveSession?.createLiveInteraction),
			);

			const broker = new PluginModelBroker();
			broker.registerProvider("ai-providers", gemini!);
			const error = await captureError(() =>
				broker.createLiveInteraction(createRequest({ providerId: "gemini" })),
			);
			expect(error.code).toBe("LIVE_QUOTA_EXHAUSTED");
			expect(error.fallbackModelId).toBe("gemini-live-1");
			expectNoKey(error, JSON.stringify(error));
		} finally {
			registry.stop();
		}
	});
});
