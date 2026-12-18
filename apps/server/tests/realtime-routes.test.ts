import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
	REALTIME_BEACON_STOP_PATH,
	createRealtimeRoutesPlugin,
	type RealtimeRouteAuthPort,
} from "../src/http/realtime-routes.ts";
import { REALTIME_HEARTBEAT_INTERVAL_MS } from "../src/services/realtime/realtime-liveness.ts";
import type {
	RealtimeClientControlMessage,
	RealtimeControlSocket,
	RealtimeRoutesPort,
} from "../src/services/realtime/realtime-runtime-port.ts";
import { REALTIME_CONTROL_WS_PATH } from "../src/services/realtime/realtime-session-core.ts";
import type { RealtimeSessionSummary } from "@tsukaima/contracts";

const TRUSTED_ORIGIN = "http://127.0.0.1:7421";
const UNTRUSTED_ORIGIN = "https://attacker.invalid";
const COOKIE = "tsukaima_session=synthetic-admin";
const SESSION_ID = `rtc_${"a".repeat(24)}`;
const TEARDOWN_TOKEN = "b".repeat(64);

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function sessionSummary(): RealtimeSessionSummary {
	return {
		hardDeadlineAt: "2026-12-18T12:00:00.000Z",
		interactionId: "interaction_synthetic",
		modelId: "gemini-live-1",
		pendingApproval: null,
		providerId: "synthetic-live",
		realtimeSessionId: SESSION_ID,
		targetId: "linux:demo:target",
		transport: "server_ws",
	};
}

function createFixture(options?: { readonly exists?: boolean; readonly realtime?: boolean }) {
	let exists = options?.exists ?? true;
	const authCalls: Headers[] = [];
	const subscribed: RealtimeControlSocket[] = [];
	const heartbeats: string[] = [];
	const messages: Array<{
		readonly message: RealtimeClientControlMessage;
		readonly sessionId: string;
	}> = [];
	const detaches: string[] = [];
	const teardowns: Array<{ readonly sessionId: string; readonly token: string }> = [];

	const auth: RealtimeRouteAuthPort = {
		async getSession(headers) {
			authCalls.push(headers);
			return headers.get("cookie") === COOKIE ? { username: "synthetic-admin" } : undefined;
		},
		isTrustedOrigin(origin) {
			return origin === TRUSTED_ORIGIN;
		},
	};

	const port: RealtimeRoutesPort = {
		detachControlSocket(realtimeSessionId) {
			detaches.push(realtimeSessionId);
		},
		heartbeat(realtimeSessionId) {
			heartbeats.push(realtimeSessionId);
			return exists;
		},
		receiveControlMessage(realtimeSessionId, message) {
			messages.push({ message, sessionId: realtimeSessionId });
		},
		status(realtimeSessionId) {
			return exists && realtimeSessionId === SESSION_ID ? sessionSummary() : null;
		},
		subscribeControlSocket(realtimeSessionId, socket) {
			if (!exists || realtimeSessionId !== SESSION_ID) return false;
			subscribed.push(socket);
			return true;
		},
		async teardownByToken(realtimeSessionId, teardownToken) {
			teardowns.push({ sessionId: realtimeSessionId, token: teardownToken });
			if (!exists || realtimeSessionId !== SESSION_ID || teardownToken !== TEARDOWN_TOKEN) {
				return { stopped: false };
			}
			exists = false;
			return { stopped: true };
		},
	};

	const app = new Elysia()
		.use(
			createRealtimeRoutesPlugin({
				auth,
				realtime: options?.realtime === false ? undefined : port,
			}),
		)
		.listen({ hostname: "127.0.0.1", port: 0 });
	stops.push(() => app.stop(true));
	const portNumber = app.server?.port;
	if (portNumber === undefined) throw new Error("expected Elysia test listener port");
	return {
		app,
		authCalls,
		baseHttp: `http://127.0.0.1:${portNumber}`,
		baseWs: `ws://127.0.0.1:${portNumber}`,
		detaches,
		heartbeats,
		messages,
		port,
		subscribed,
		teardowns,
	};
}

function wsOutcome(url: string, headers?: Record<string, string>): Promise<"closed" | "open"> {
	return new Promise((resolve) => {
		const ws = new WebSocket(url, headers === undefined ? undefined : { headers });
		let settled = false;
		const settle = (outcome: "closed" | "open"): void => {
			if (settled) return;
			settled = true;
			if (outcome === "open") ws.close();
			resolve(outcome);
		};
		ws.addEventListener("open", () => settle("open"));
		ws.addEventListener("error", () => {});
		ws.addEventListener("close", () => settle("closed"));
	});
}

interface TestWsClient {
	nextMessage(): Promise<Record<string, unknown>>;
	readonly ws: WebSocket;
}

function openWs(url: string, headers: Record<string, string>): Promise<TestWsClient> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { headers });
		const queue: Record<string, unknown>[] = [];
		const waiters: Array<(value: Record<string, unknown>) => void> = [];
		ws.addEventListener("message", (event) => {
			const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
			const waiter = waiters.shift();
			if (waiter === undefined) queue.push(parsed);
			else waiter(parsed);
		});
		ws.addEventListener("open", () => {
			resolve({
				nextMessage: () => {
					const queued = queue.shift();
					if (queued !== undefined) return Promise.resolve(queued);
					return new Promise((resolved) => waiters.push(resolved));
				},
				ws,
			});
		});
		ws.addEventListener("error", () => reject(new Error("ws failed to open")));
		ws.addEventListener("close", (event) => {
			reject(new Error(`ws closed before open: ${event.code}`));
		});
	});
}

function waitFor(condition: () => boolean, timeoutMs = 1_500): Promise<void> {
	return new Promise((resolve, reject) => {
		const startedAt = Date.now();
		const timer = setInterval(() => {
			if (condition()) {
				clearInterval(timer);
				resolve();
			} else if (Date.now() - startedAt > timeoutMs) {
				clearInterval(timer);
				reject(new Error("condition timed out"));
			}
		}, 5);
	});
}

describe("realtime HTTP and WebSocket routes", () => {
	test("rejects cross-origin, cross-site, and unauthenticated WebSocket upgrades", async () => {
		const fixture = createFixture();
		const url = `${fixture.baseWs}${REALTIME_CONTROL_WS_PATH}?realtimeSessionId=${SESSION_ID}`;

		expect(
			await wsOutcome(url, {
				Cookie: COOKIE,
				Origin: UNTRUSTED_ORIGIN,
			}),
		).toBe("closed");
		expect(
			await wsOutcome(url, {
				Cookie: COOKIE,
				Origin: TRUSTED_ORIGIN,
				"Sec-Fetch-Site": "cross-site",
			}),
		).toBe("closed");
		expect(
			await wsOutcome(url, {
				Origin: TRUSTED_ORIGIN,
			}),
		).toBe("closed");
		expect(fixture.subscribed).toHaveLength(0);
		expect(fixture.authCalls).toHaveLength(1);
	});

	test("attaches an authenticated WebSocket, exchanges heartbeats and media, and detaches on close", async () => {
		const fixture = createFixture();
		const client = await openWs(
			`${fixture.baseWs}${REALTIME_CONTROL_WS_PATH}?realtimeSessionId=${SESSION_ID}`,
			{
				Cookie: COOKIE,
				Origin: TRUSTED_ORIGIN,
				"Sec-Fetch-Site": "same-origin",
			},
		);
		const { ws } = client;
		try {
			expect(await client.nextMessage()).toEqual({
				heartbeatIntervalMs: REALTIME_HEARTBEAT_INTERVAL_MS,
				realtimeSessionId: SESSION_ID,
				transport: "server_ws",
				type: "realtime.ready",
			});
			expect(fixture.subscribed).toHaveLength(1);

			ws.send(JSON.stringify({ type: "ping" }));
			expect(await client.nextMessage()).toEqual({ type: "realtime.pong" });

			ws.send(JSON.stringify({ data: "YXVkaW8=", type: "audio" }));
			ws.send(
				JSON.stringify({
					data: "dmlkZW8=",
					mimeType: "image/jpeg",
					type: "video",
				}),
			);
			await waitFor(() => fixture.messages.length === 2);
			expect(fixture.heartbeats).toEqual([SESSION_ID, SESSION_ID, SESSION_ID]);
			expect(fixture.messages).toEqual([
				{ message: { data: "YXVkaW8=", type: "audio" }, sessionId: SESSION_ID },
				{
					message: { data: "dmlkZW8=", mimeType: "image/jpeg", type: "video" },
					sessionId: SESSION_ID,
				},
			]);
		} finally {
			ws.close();
		}
		await waitFor(() => fixture.detaches.length === 1);
		expect(fixture.detaches).toEqual([SESSION_ID]);
	});

	test("rejects cross-site and untrusted-origin unload beacons before teardown", async () => {
		const fixture = createFixture();
		const payload = JSON.stringify({
			realtimeSessionId: SESSION_ID,
			teardownToken: TEARDOWN_TOKEN,
		});
		const baseHeaders = {
			"content-type": "text/plain;charset=UTF-8",
			Cookie: COOKIE,
			Origin: TRUSTED_ORIGIN,
		};

		const crossSite = await fetch(`${fixture.baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: payload,
			headers: { ...baseHeaders, "Sec-Fetch-Site": "cross-site" },
			method: "POST",
		});
		expect(crossSite.status).toBe(403);

		const untrusted = await fetch(`${fixture.baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: payload,
			headers: { ...baseHeaders, Origin: UNTRUSTED_ORIGIN },
			method: "POST",
		});
		expect(untrusted.status).toBe(403);
		expect(fixture.teardowns).toHaveLength(0);
	});

	test("rejects invalid tokens uniformly and tears down for the exact teardown token", async () => {
		const fixture = createFixture();
		const post = (body: string): Promise<Response> =>
			fetch(`${fixture.baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
				body,
				headers: {
					"content-type": "text/plain;charset=UTF-8",
					Origin: TRUSTED_ORIGIN,
					"Sec-Fetch-Site": "same-origin",
				},
				method: "POST",
			});

		const badToken = await post(
			JSON.stringify({ realtimeSessionId: SESSION_ID, teardownToken: "c".repeat(64) }),
		);
		const missingSession = await post(
			JSON.stringify({
				realtimeSessionId: `rtc_${"d".repeat(24)}`,
				teardownToken: TEARDOWN_TOKEN,
			}),
		);
		expect(badToken.status).toBe(403);
		expect(missingSession.status).toBe(403);
		expect(await badToken.text()).toBe(await missingSession.text());
		expect(fixture.teardowns).toHaveLength(2);

		const malformed = await post("{");
		expect(malformed.status).toBe(400);

		const good = await post(
			JSON.stringify({ realtimeSessionId: SESSION_ID, teardownToken: TEARDOWN_TOKEN }),
		);
		expect(good.status).toBe(200);
		expect(await good.json()).toEqual({ stopped: true });
		expect(fixture.teardowns.at(-1)).toEqual({
			sessionId: SESSION_ID,
			token: TEARDOWN_TOKEN,
		});
	});

	test("fails closed when the realtime runtime is unavailable", async () => {
		const fixture = createFixture({ realtime: false });
		const wsResult = await wsOutcome(
			`${fixture.baseWs}${REALTIME_CONTROL_WS_PATH}?realtimeSessionId=${SESSION_ID}`,
			{ Cookie: COOKIE, Origin: TRUSTED_ORIGIN },
		);
		expect(wsResult).toBe("closed");

		const response = await fetch(`${fixture.baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: JSON.stringify({
				realtimeSessionId: SESSION_ID,
				teardownToken: TEARDOWN_TOKEN,
			}),
			headers: {
				"content-type": "text/plain",
				Origin: TRUSTED_ORIGIN,
			},
			method: "POST",
		});
		expect(response.status).toBe(503);
	});
});
