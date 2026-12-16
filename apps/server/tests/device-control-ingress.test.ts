import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineTokenCreated, MachineTokenSummary } from "@tsukaima/contracts";
import {
	DEVICE_ACT_TOOL,
	DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH,
	DEVICE_ISSUE_TOKEN_RPC,
	DEVICE_LIST_TOKENS_RPC,
	DEVICE_LIST_TOOL,
	DEVICE_OBSERVE_TOOL,
	DEVICE_REVOKE_TOKEN_RPC,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC,
	type AgentInstallCommand,
	type DeviceControlSnapshot,
} from "@tsukaima-plugin/device-control";
import {
	DeviceNodeClient,
	MockDeviceDriver,
	resolveDeviceGatewayUrl,
} from "../../../tools/device-node/src/index.ts";
import { createApp } from "../src/app.ts";
import { PluginStatusStore } from "../src/services/plugin-status.ts";

const directories: string[] = [];
const TEST_ADMIN = { password: "example-admin-password-5678", username: "admin" };

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

describe("device-control <-> device-node over main server single-port ingress & Better Auth", () => {
	test("issues scoped Better Auth tokens via plugin RPC, connects DeviceNodeClient on main port, executes observe/act, and enforces revocation", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-dc-unified-"));
		directories.push(directory);

		const { app, auth, lifecycle } = createApp({
			TSUKAIMA_ADMIN_PASSWORD: TEST_ADMIN.password,
			TSUKAIMA_ADMIN_USERNAME: TEST_ADMIN.username,
			TSUKAIMA_AUTH_SECRET: "example-auth-secret-placeholder-for-unit-tests-03",
			TSUKAIMA_DATA_DIR: directory,
		});
		app.listen({ hostname: "127.0.0.1", port: 0 });
		const port = app.server?.port;
		if (port === undefined) throw new Error("expected Elysia listener port");
		const baseHttp = `http://127.0.0.1:${port}`;
		lifecycle.pluginHost.ingress.setPublicBaseUrl(baseHttp);

		await lifecycle.start();
		await auth.ensureInitialized();

		try {
			// 1. Issue a least-privilege token via device-control's plugin RPC
			const issued = (await lifecycle.pluginHost.invokeRpc(DEVICE_ISSUE_TOKEN_RPC, {
				expiresInDays: 90,
				name: "GTX 1080 Workstation",
			})) as MachineTokenCreated;
			expect(issued.secret.startsWith("tsk_m_")).toBe(true);
			expect(issued.token.scopes).toEqual(["ingress:device-control"]);
			expect(issued.token.createdByPluginId).toBe("device-control");

			const listed = (await lifecycle.pluginHost.invokeRpc(
				DEVICE_LIST_TOKENS_RPC,
				{},
			)) as MachineTokenSummary[];
			expect(listed.map((item) => item.id)).toContain(issued.token.id);

			// 2. A foreign-scoped Better Auth machine token is rejected with 403
			const foreign = await auth.machineTokens.create({
				name: "Foreign MCP Token",
				scopes: ["ingress:mcp"],
			});
			const foreignHealth = await fetch(`${baseHttp}/api/plugins/device-control/health`, {
				headers: { Authorization: `Bearer ${foreign.secret}` },
			});
			expect(foreignHealth.status).toBe(403);

			const badClient = new DeviceNodeClient({
				authToken: foreign.secret,
				drivers: [new MockDeviceDriver()],
				gatewayUrl: resolveDeviceGatewayUrl({ server: baseHttp }),
				nodeId: "node-foreign",
			});
			await expect(badClient.connect()).rejects.toThrow();

			// 3. Connect DeviceNodeClient directly to the main server port using --server URL derivation
			const driver = new MockDeviceDriver();
			const client = new DeviceNodeClient({
				authToken: issued.secret,
				drivers: [driver],
				gatewayUrl: resolveDeviceGatewayUrl({ server: baseHttp }),
				nodeId: "node-gtx1080-mainport",
				nodeName: "GTX 1080 Main-Port Node",
			});
			await client.connect();

			try {
				const healthRes = await fetch(`${baseHttp}/api/plugins/device-control/health`, {
					headers: { Authorization: `Bearer ${issued.secret}` },
				});
				expect(healthRes.status).toBe(200);
				expect(await healthRes.json()).toMatchObject({
					connectedNodes: 1,
					enabled: true,
					ok: true,
					targets: 1,
				});

				const snap = (await lifecycle.pluginHost.invokeRpc(
					DEVICE_SNAPSHOT_RPC,
					{},
				)) as DeviceControlSnapshot;
				expect(snap.listenEndpoint).toBe(`ws://127.0.0.1:${port}/ws/plugins/device-control/node`);
				expect(snap.nodes).toHaveLength(1);
				expect(snap.nodes[0]).toMatchObject({
					authKind: "machine-token",
					nodeId: "node-gtx1080-mainport",
				});
				expect(snap.nodes[0]?.authActorId).toContain(issued.token.id);

				// Execute device_list, device_observe, and device_act (#ref click) through PluginHost
				const listOut = await lifecycle.pluginHost.invokeTool(
					DEVICE_LIST_TOOL,
					{},
					{ chatKind: "webui", isAdmin: true },
				);
				expect(listOut.ok).toBe(true);

				const obsOut = await lifecycle.pluginHost.invokeTool(
					DEVICE_OBSERVE_TOOL,
					{ targetId: "virtual:arknights-tablet" },
					{ chatKind: "webui", isAdmin: true },
				);
				expect(obsOut.ok).toBe(true);
				if (obsOut.ok) {
					expect(obsOut.result.content[0]?.text).toContain('[#1 button "Start Action"');
				}

				const actOut = await lifecycle.pluginHost.invokeTool(
					DEVICE_ACT_TOOL,
					{
						observeAfter: false,
						settleMs: 0,
						steps: [{ action: "tap", kind: "touch", targetRef: "#1" }],
						targetId: "virtual:arknights-tablet",
					},
					{ chatKind: "webui", isAdmin: true },
				);
				expect(actOut.ok).toBe(true);
				expect(driver.executedSteps).toHaveLength(1);
				expect(driver.executedSteps[0]?.step).toMatchObject({
					action: "tap",
					kind: "touch",
					targetRef: "#1",
					x: 860,
					y: 885,
				});
			} finally {
				await client.close();
			}

			// 4. Revoking the token via plugin RPC immediately blocks reconnects and HTTP health checks
			const revokeRes = (await lifecycle.pluginHost.invokeRpc(DEVICE_REVOKE_TOKEN_RPC, {
				tokenId: issued.token.id,
			})) as { readonly revoked: boolean };
			expect(revokeRes.revoked).toBe(true);

			const revokedHealth = await fetch(`${baseHttp}/api/plugins/device-control/health`, {
				headers: { Authorization: `Bearer ${issued.secret}` },
			});
			expect(revokedHealth.status).toBe(401);

			const revokedClient = new DeviceNodeClient({
				authToken: issued.secret,
				drivers: [new MockDeviceDriver()],
				gatewayUrl: resolveDeviceGatewayUrl({ server: baseHttp }),
				nodeId: "node-revoked",
			});
			await expect(revokedClient.connect()).rejects.toThrow();
		} finally {
			auth.stop();
			await lifecycle.stop();
			await app.stop(true);
		}
	});

	test("suppresses redundant SSE broadcasts in PluginStatusStore when semantic status is unchanged", () => {
		const store = new PluginStatusStore();
		const notifications: Array<{ pluginId: string; summary: string | null }> = [];
		const unsub = store.subscribe((pluginId, status) => {
			notifications.push({ pluginId, summary: status?.summary ?? null });
		});

		store.set("device-control", {
			code: "status_connected",
			level: "ok",
			metrics: { nodes: 1, targets: 1 },
			summary: "1 node(s), 1 target(s) online",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		// Identical semantic content with a newer timestamp must not notify SSE listeners
		store.set("device-control", {
			code: "status_connected",
			level: "ok",
			metrics: { nodes: 1, targets: 1 },
			summary: "1 node(s), 1 target(s) online",
			updatedAt: "2026-01-01T00:00:05.000Z",
		});
		expect(notifications).toHaveLength(1);

		store.set("device-control", {
			code: "status_connected",
			level: "ok",
			metrics: { nodes: 1, targets: 2 },
			summary: "1 node(s), 2 target(s) online",
			updatedAt: "2026-01-01T00:00:10.000Z",
		});
		expect(notifications).toHaveLength(2);

		store.clear("device-control");
		store.clear("device-control");
		expect(notifications).toHaveLength(3);
		expect(notifications[2]?.summary).toBeNull();
		unsub();
	});

	test("serves a short-lived one-time device-agent.sh install script from a signed RPC URL", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-dc-agent-install-"));
		directories.push(directory);

		const { app, auth, lifecycle } = createApp({
			TSUKAIMA_ADMIN_PASSWORD: TEST_ADMIN.password,
			TSUKAIMA_ADMIN_USERNAME: TEST_ADMIN.username,
			TSUKAIMA_AUTH_SECRET: "example-auth-secret-placeholder-for-unit-tests-03",
			TSUKAIMA_DATA_DIR: directory,
		});
		app.listen({ hostname: "127.0.0.1", port: 0 });
		const port = app.server?.port;
		if (port === undefined) throw new Error("expected Elysia listener port");
		const baseHttp = `http://127.0.0.1:${port}`;
		lifecycle.pluginHost.ingress.setPublicBaseUrl(baseHttp);

		await lifecycle.start();
		await auth.ensureInitialized();

		try {
			const generated = (await lifecycle.pluginHost.invokeRpc(
				DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC,
				{ nodeId: "linux-agent:example-box", targetId: "linux:agent:example-box" },
			)) as AgentInstallCommand;
			expect(generated.command).toBe(generated.curlCommand);
			expect(generated.curlCommand).toContain("curl -fsSL ");
			expect(generated.curlCommand).toContain(" | sh");
			expect(generated.url).toContain(DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH);
			expect(generated.url).not.toContain("tsk_m_");

			const head = await fetch(generated.url, { method: "HEAD" });
			expect(head.status).toBe(200);
			expect(head.headers.get("content-type")).toContain("text/x-shellscript");

			const response = await fetch(generated.url);
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const script = await response.text();
			expect(script).toContain("tsk_m_");
			expect(script).toContain("--node-id linux-agent:example-box");
			expect(script).toContain("--target-id linux:agent:example-box");
			expect(script).toContain(
				`--gateway-url ${baseHttp.replace(/^http:/u, "ws:")}/ws/plugins/device-control/node`,
			);

			const replay = await fetch(generated.url);
			expect(replay.status).toBe(410);
		} finally {
			auth.stop();
			await lifecycle.stop();
			await app.stop(true);
		}
	});
});
