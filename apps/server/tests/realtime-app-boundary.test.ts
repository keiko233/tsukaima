import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RealtimeSessionTicket } from "@tsukaima/contracts";
import { createApp } from "../src/app.ts";
import { REALTIME_BEACON_STOP_PATH } from "../src/http/realtime-routes.ts";
import {
	IMAGE_BYTES,
	TARGET_ID,
	TRUSTED_ORIGIN,
	UNTRUSTED_ORIGIN,
	cleanupRealtimeBoundaryResources,
	createFakeDevice,
	createFakeLiveSession,
	createFakePluginDevice,
	createFakePluginModel,
	openControlSocket,
	registerBoundaryCleanup,
} from "./realtime-boundary-harness.ts";
import { signIn } from "./test-auth.ts";

afterEach(cleanupRealtimeBoundaryResources);

const ADMIN_PASSWORD = "synthetic-boundary-credential";

describe("realtime app boundary wiring", () => {
	test("mounts admin realtime RPC, control WebSocket, and beacon teardown with plugin ports", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-realtime-app-boundary-"));
		const device = createFakeDevice(() => Date.now());
		const live = createFakeLiveSession(() => Date.now());
		const { app, auth, lifecycle } = createApp(
			{
				TSUKAIMA_ADMIN_PASSWORD: ADMIN_PASSWORD,
				TSUKAIMA_ADMIN_USERNAME: "operator",
				TSUKAIMA_DATA_DIR: dir,
				TSUKAIMA_LOG_FILE_ENABLED: "false",
				TSUKAIMA_LOG_LEVEL: "error",
				TSUKAIMA_PORT: "7420",
				TSUKAIMA_WEB_ORIGIN: TRUSTED_ORIGIN,
			},
			{
				plugins: [createFakePluginDevice(device), createFakePluginModel(live.liveSession)],
			},
		);
		registerBoundaryCleanup(async () => {
			app.stop(true);
			auth.stop();
			await lifecycle.stop().catch(() => undefined);
			await rm(dir, { force: true, recursive: true });
		});
		await lifecycle.start();

		app.listen({ hostname: "127.0.0.1", port: 0, reusePort: false });
		const port = app.server?.port;
		if (port === undefined) throw new Error("expected app listener port");
		const baseHttp = `http://127.0.0.1:${port}`;
		const baseWs = `ws://127.0.0.1:${port}`;
		const cookie = await signIn(app, "operator", ADMIN_PASSWORD);

		const created = await app.handle(
			new Request("http://localhost/rpc/admin/realtime/createSession", {
				body: JSON.stringify({
					json: {
						conversationId: "conv-synthetic-app-boundary",
						targetId: TARGET_ID,
						transport: "webrtc",
					},
				}),
				headers: {
					"content-type": "application/json",
					cookie,
					origin: TRUSTED_ORIGIN,
				},
				method: "POST",
			}),
		);
		expect(created.status).toBe(200);
		const createdRaw = (await created.json()) as Record<string, unknown>;
		const ticket = ("json" in createdRaw ? createdRaw.json : createdRaw) as RealtimeSessionTicket;
		expect(ticket.realtimeSessionId).toMatch(/^rtc_[0-9a-f]{24}$/u);
		expect(live.calls.create).toHaveLength(1);
		expect(live.calls.mint).toHaveLength(1);

		const client = await openControlSocket(baseWs, ticket, {
			Cookie: cookie,
			Origin: TRUSTED_ORIGIN,
			"Sec-Fetch-Site": "same-origin",
		});
		registerBoundaryCleanup(async () => {
			if (
				client.ws.readyState === WebSocket.OPEN ||
				client.ws.readyState === WebSocket.CONNECTING
			) {
				client.ws.close();
			}
		});
		await client.waitFor((event) => event.type === "realtime.ready");
		const frame = await client.waitFor((event) => event.type === "realtime.frame", 5_000);
		expect(frame).toMatchObject({
			imageBase64: Buffer.from(IMAGE_BYTES).toString("base64"),
			targetId: TARGET_ID,
			type: "realtime.frame",
		});

		const toolNames =
			lifecycle.conversationHost?.registry
				.snapshot()
				.tools()
				.map(({ tool }) => tool.name) ?? [];
		expect(toolNames).not.toContain("realtime_device_inspect");
		expect(toolNames).not.toContain("realtime_device_act");
		expect(toolNames).not.toContain("realtime_goal_control");

		const crossSite = await fetch(`${baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: JSON.stringify({
				realtimeSessionId: ticket.realtimeSessionId,
				teardownToken: ticket.teardownToken,
			}),
			headers: {
				"content-type": "text/plain",
				Origin: TRUSTED_ORIGIN,
				"Sec-Fetch-Site": "cross-site",
			},
			method: "POST",
		});
		expect(crossSite.status).toBe(403);

		const crossOrigin = await fetch(`${baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: JSON.stringify({
				realtimeSessionId: ticket.realtimeSessionId,
				teardownToken: ticket.teardownToken,
			}),
			headers: {
				"content-type": "text/plain",
				Origin: UNTRUSTED_ORIGIN,
			},
			method: "POST",
		});
		expect(crossOrigin.status).toBe(403);

		const stopped = await fetch(`${baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: JSON.stringify({
				realtimeSessionId: ticket.realtimeSessionId,
				teardownToken: ticket.teardownToken,
			}),
			headers: {
				"content-type": "text/plain;charset=UTF-8",
				Origin: TRUSTED_ORIGIN,
				"Sec-Fetch-Site": "same-origin",
			},
			method: "POST",
		});
		expect(stopped.status).toBe(200);
		expect(await stopped.json()).toEqual({ stopped: true });
		await client.waitFor((event) => event.type === "realtime.session.closed");
		expect(await client.closed).toEqual({ code: 1000, reason: "session_closed" });
		expect(live.calls.revoke).toHaveLength(1);
		expect(live.calls.cancel).toHaveLength(1);
	});
});
