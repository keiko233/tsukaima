import { describe, expect, test } from "bun:test";
import type { DeviceHostEnvelope, DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	createPluginContext,
	LocalIngressBridge,
	LocalRpcBridge,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
} from "@tsukaima/sdk";
import { parseDeviceControlConfig } from "./config.ts";
import { deviceControlManifest } from "./manifest.ts";
import { registerDeviceControlRpc } from "./rpc.ts";
import {
	getCachedDeviceSnapshot,
	publishDeviceSnapshot,
	subscribeDeviceSnapshot,
} from "./ui-snapshot-store.ts";
import { DeviceGatewayService } from "./ws-gateway.ts";
import type { GatewaySocketData } from "./ws-gateway-events.ts";

function makeTarget(
	targetId: string,
	overrides: Partial<DeviceTargetDescriptor> = {},
): DeviceTargetDescriptor {
	return {
		capabilities: ["frame.capture", "pointer", "keyboard", "shell"],
		label: `Target ${targetId}`,
		platform: "linux",
		resolution: { height: 1080, width: 1920 },
		targetId,
		...overrides,
	};
}

interface FakeWsClient {
	readonly closed: Array<{ readonly code?: number; readonly reason?: string }>;
	readonly sent: DeviceHostEnvelope[];
	readonly socket: PluginIngressSocket<GatewaySocketData>;
}

function createFakeWsClient(tokenId: string): FakeWsClient {
	const sent: DeviceHostEnvelope[] = [];
	const closed: Array<{ readonly code?: number; readonly reason?: string }> = [];
	const principal: PluginIngressPrincipal = {
		actorId: `machine-token:${tokenId}:edge`,
		kind: "machine-token",
		scopes: ["ingress:device-control"],
		tokenId,
	};
	const socket: PluginIngressSocket<GatewaySocketData> = {
		close(code?: number, reason?: string) {
			closed.push({
				...(code === undefined ? {} : { code }),
				...(reason === undefined ? {} : { reason }),
			});
		},
		id: `ws-${tokenId}`,
		principal,
		requestUrl: "ws://127.0.0.1/ws/plugins/device-control/node",
		send(data) {
			if (typeof data === "string") {
				sent.push(JSON.parse(data) as DeviceHostEnvelope);
			}
		},
		state: { nodeId: undefined, principal },
		subpath: "/node",
	};
	return { closed, sent, socket };
}

describe("DeviceGatewayService targetId collision routing and token revocation", () => {
	test("disambiguates colliding targetIds across nodes and rewrites commands/results/events transparently", async () => {
		const ingress = new LocalIngressBridge({
			baseUrl: () => "http://127.0.0.1:7420",
			grantedPermissions: deviceControlManifest.permissions,
			pluginId: "device-control",
		});
		const noopLogger = { debug() {}, error() {}, info() {}, trace() {}, warn() {} };
		const gateway = new DeviceGatewayService(
			noopLogger,
			parseDeviceControlConfig({ enabled: true }),
			ingress,
		);
		await gateway.start();

		try {
			const sshSeenCommands: string[] = [];
			gateway.mountLocalNode({
				handler: async (payload) => {
					if (payload.command === "observe") {
						sshSeenCommands.push(`observe:${payload.options.targetId}`);
						return {
							captureBackend: "wayland-spectacle",
							capturedAtMs: Date.now(),
							inputBackend: "kde-eis+atspi2",
							resolution: { height: 1080, width: 1920 },
							targetId: payload.options.targetId,
						};
					}
					return { ok: true };
				},
				nodeId: "host-ssh:box-a",
				nodeName: "Built-in Linux SSH (box-a)",
				targets: [makeTarget("linux:box-a", { captureBackend: "wayland-spectacle" })],
				version: "0.58.4",
			});

			const route = ingress.matchWebSocket("/node");
			expect(route).toBeDefined();
			const agent = createFakeWsClient("mtok_agent_a");
			await route!.options.open?.(agent.socket, agent.socket.principal);
			await route!.options.message(
				agent.socket,
				JSON.stringify({
					nodeId: "linux-agent:box-a",
					nodeName: "Linux Agent (box-a)",
					targets: [makeTarget("linux:box-a", { captureBackend: "x11-shm" })],
					type: "node.hello",
					version: "0.58.4",
				}),
			);

			const targets = gateway.listTargets();
			expect(targets).toHaveLength(2);
			const sshTarget = targets.find((t) => t.nodeId === "host-ssh:box-a");
			const agentTarget = targets.find((t) => t.nodeId === "linux-agent:box-a");
			expect(sshTarget?.targetId).toBe("linux:box-a");
			expect(agentTarget?.targetId).toBe("linux:box-a@linux-agent:box-a");

			// Observe on SSH target hits host-ssh with raw targetId.
			const sshObs = await gateway.observe({
				includeFrame: false,
				includeUiTree: false,
				maxUiNodes: 20,
				somGrid: false,
				targetId: "linux:box-a",
			});
			expect(sshObs.targetId).toBe("linux:box-a");
			expect(sshObs.captureBackend).toBe("wayland-spectacle");
			expect(sshSeenCommands).toEqual(["observe:linux:box-a"]);

			// Observe on colliding agent target rewrites outbound command to raw `linux:box-a`
			// and rewrites returned observation back to `linux:box-a@linux-agent:box-a`.
			const agentObsPromise = gateway.observe({
				includeFrame: false,
				includeUiTree: false,
				maxUiNodes: 20,
				somGrid: false,
				targetId: "linux:box-a@linux-agent:box-a",
			});
			const commandEnv = agent.sent.find(
				(env): env is Extract<DeviceHostEnvelope, { type: "host.command" }> =>
					env.type === "host.command" && env.payload.command === "observe",
			);
			expect(commandEnv).toBeDefined();
			expect(
				commandEnv!.payload.command === "observe" && commandEnv!.payload.options.targetId,
			).toBe("linux:box-a");
			await route!.options.message(
				agent.socket,
				JSON.stringify({
					ok: true,
					payload: {
						captureBackend: "x11-shm",
						capturedAtMs: Date.now(),
						resolution: { height: 1080, width: 1920 },
						targetId: "linux:box-a",
					},
					requestId: commandEnv!.requestId,
					type: "node.result",
				}),
			);
			const agentObs = await agentObsPromise;
			expect(agentObs.targetId).toBe("linux:box-a@linux-agent:box-a");
			expect(agentObs.captureBackend).toBe("x11-shm");

			// Inbound node.event using raw targetId is rewritten to the disambiguated targetId.
			const seenEvents: string[] = [];
			gateway.onDeviceEvent((_nodeId, payload) => {
				if (payload.event === "human.intervened") {
					seenEvents.push(payload.targetId);
				}
			});
			await route!.options.message(
				agent.socket,
				JSON.stringify({
					nodeId: "linux-agent:box-a",
					payload: {
						cooldownMs: 3_000,
						event: "human.intervened",
						occurredAtMs: Date.now(),
						reason: "x11_pointer_drift",
						targetId: "linux:box-a",
					},
					type: "node.event",
				}),
			);
			expect(seenEvents).toEqual(["linux:box-a@linux-agent:box-a"]);
			expect(
				gateway.findTarget("linux:box-a@linux-agent:box-a")?.target.humanYieldUntilMs,
			).toBeGreaterThan(Date.now());
		} finally {
			await gateway.stop();
		}
	});

	test("tokens.revoke immediately disconnects active WebSocket nodes bound to the revoked token", async () => {
		const rpc = new LocalRpcBridge();
		const revokedIds: string[] = [];
		const ingress = new LocalIngressBridge({
			baseUrl: () => "http://127.0.0.1:7420",
			grantedPermissions: deviceControlManifest.permissions,
			pluginId: "device-control",
			tokenPort: {
				issueForPlugin: async () => {
					throw new Error("not used");
				},
				listForPlugin: async () => [],
				revokeForPlugin: async (_pluginId, tokenId) => {
					revokedIds.push(tokenId);
					return true;
				},
			},
		});
		const context = createPluginContext({
			grantedPermissions: deviceControlManifest.permissions,
			ingress,
			logger: { debug() {}, error() {}, info() {}, trace() {}, warn() {} },
			pluginId: "device-control",
			rpc,
		});
		const gateway = new DeviceGatewayService(
			context.logger,
			parseDeviceControlConfig({ enabled: true }),
			context.ingress,
		);
		registerDeviceControlRpc(context, gateway);
		await gateway.start();

		try {
			const route = ingress.matchWebSocket("/node")!;
			const agentA = createFakeWsClient("mtok_revoke_me");
			const agentB = createFakeWsClient("mtok_keep_me");
			for (const [client, nodeId, targetId] of [
				[agentA, "linux-agent:a", "linux:agent:a"],
				[agentB, "linux-agent:b", "linux:agent:b"],
			] as const) {
				await route.options.open?.(client.socket, client.socket.principal);
				await route.options.message(
					client.socket,
					JSON.stringify({
						nodeId,
						nodeName: nodeId,
						targets: [makeTarget(targetId)],
						type: "node.hello",
						version: "0.58.4",
					}),
				);
			}
			expect(gateway.listTargets()).toHaveLength(2);

			const res = (await rpc.invoke("tokens.revoke", {
				tokenId: "mtok_revoke_me",
			})) as {
				readonly disconnectedNodes: number;
				readonly revoked: boolean;
				readonly snapshot: { readonly nodes: readonly { readonly nodeId: string }[] };
			};

			expect(revokedIds).toEqual(["mtok_revoke_me"]);
			expect(res.revoked).toBe(true);
			expect(res.disconnectedNodes).toBe(1);
			expect(res.snapshot.nodes.map((n) => n.nodeId)).toEqual(["linux-agent:b"]);
			expect(agentA.closed).toEqual([{ code: 1008, reason: "token_revoked" }]);
			expect(agentB.closed).toEqual([]);
		} finally {
			await gateway.stop();
		}
	});

	test("ui snapshot store broadcasts latest snapshot to subscribers", () => {
		const seen: number[] = [];
		const unsub = subscribeDeviceSnapshot((snap) => seen.push(snap.nodes.length));
		try {
			const snap = {
				activeAutopilots: 0,
				allowRemoteShell: true,
				enabled: true,
				events: [],
				hostAdbEnabled: false,
				hostSshEnabled: true,
				httpHealthEndpoint: null,
				ingressScope: "ingress:device-control",
				listenEndpoint: null,
				listening: true,
				nodes: [],
				watchers: [],
			};
			publishDeviceSnapshot(snap);
			expect(getCachedDeviceSnapshot()).toBe(snap);
			expect(seen).toEqual([0]);
		} finally {
			unsub();
		}
	});

	test("accepts fast_path capabilities in node.hello and closes invalid pre-handshake envelopes with warning", async () => {
		const ingress = new LocalIngressBridge({
			baseUrl: () => "http://127.0.0.1:7420",
			grantedPermissions: deviceControlManifest.permissions,
			pluginId: "device-control",
		});
		const warnings: Array<{ readonly message: string; readonly meta?: Record<string, unknown> }> =
			[];
		const logger = {
			debug() {},
			error() {},
			info() {},
			trace() {},
			warn(message: string, meta?: Record<string, unknown>) {
				warnings.push(meta === undefined ? { message } : { message, meta });
			},
		};
		const gateway = new DeviceGatewayService(
			logger,
			parseDeviceControlConfig({ enabled: true }),
			ingress,
		);
		await gateway.start();

		try {
			const route = ingress.matchWebSocket("/node");
			expect(route).toBeDefined();

			const validClient = createFakeWsClient("mtok_valid_fast_path");
			await route!.options.open?.(validClient.socket, validClient.socket.principal);
			await route!.options.message(
				validClient.socket,
				JSON.stringify({
					agentBootNonce: "0123456789abcdef",
					binaryFrames: true,
					extensions: ["tskb_ext_fence_v1"],
					nodeId: "linux-agent:fast",
					nodeName: "Fast Path Linux",
					protocolVersion: 2,
					targets: [
						makeTarget("linux:agent:fast", {
							capabilities: [
								"frame.capture",
								"video.stream",
								"ui.tree",
								"a11y",
								"pointer",
								"keyboard",
								"system",
								"fast_path.som",
								"fast_path.fence_v1",
								"shell",
							],
						}),
					],
					type: "node.hello",
					version: "0.60.0",
					videoCodecs: ["h264", "jpeg"],
				}),
			);
			expect(validClient.closed).toEqual([]);
			expect(validClient.sent[0]?.type).toBe("host.welcome");
			expect(gateway.snapshot().nodes.map((n) => n.nodeId)).toEqual(["linux-agent:fast"]);

			const badClient = createFakeWsClient("mtok_invalid_hello");
			await route!.options.open?.(badClient.socket, badClient.socket.principal);
			await route!.options.message(
				badClient.socket,
				JSON.stringify({
					nodeId: "linux-agent:bad",
					nodeName: "Bad Capabilities",
					targets: [
						{
							...makeTarget("linux:agent:bad"),
							capabilities: ["unsupported.capability"],
						},
					],
					type: "node.hello",
					version: "0.60.0",
				}),
			);
			expect(badClient.closed).toEqual([{ code: 1008, reason: "invalid_node_envelope" }]);
			expect(warnings.some((w) => w.message === "rejected invalid device node envelope")).toBe(
				true,
			);
		} finally {
			await gateway.stop();
		}
	});
});
