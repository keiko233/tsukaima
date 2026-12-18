import { describe, expect, test } from "bun:test";
import {
	TSKB_EXT_FENCE_V1,
	deviceControlTargetSnapshotSchema,
	isRealtimeEligibleDeviceTarget,
} from "@tsukaima/contracts";
import { parseDeviceControlConfig } from "./config.ts";
import { createGatewayFastPathState, queryTargetFenceState } from "./fast-path-gateway.ts";
import { buildGatewaySnapshot, type ConnectedNodeSession } from "./ws-gateway-events.ts";
import { runThrottledLocalRefresh } from "./ws-gateway-target-routing.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

const NOW_MS = 1_770_000_000_000;

function makeRemoteSession(options: {
	readonly agentBootNonce?: string;
	readonly capabilities: readonly ("frame.capture" | "pointer" | "shell")[];
	readonly fenceExtension: boolean;
	readonly nodeId: string;
	readonly targetId: string;
}): ConnectedNodeSession {
	return {
		...(options.agentBootNonce === undefined ? {} : { agentBootNonce: options.agentBootNonce }),
		authActorId: "token:synthetic",
		authKind: "machine-token",
		connectedAtMs: NOW_MS,
		...(options.fenceExtension ? { extensions: [TSKB_EXT_FENCE_V1] } : {}),
		hostname: "synthetic-host.local",
		lastHeartbeatMs: NOW_MS,
		nodeId: options.nodeId,
		nodeName: `Node ${options.nodeId}`,
		remoteAddress: "198.51.100.42",
		targets: new Map([
			[
				options.targetId,
				{
					capabilities: [...options.capabilities],
					label: `Target ${options.targetId}`,
					nodeId: options.nodeId,
					platform: "linux",
					resolution: { height: 1_080, width: 1_920 },
					targetId: options.targetId,
				},
			],
		]),
		version: "0.66.0",
	};
}

describe("device-control realtime snapshot & fence parity", () => {
	test("exposes tskbExtFenceV1 in snapshot only when extension and boot nonce exist, and requires frame.capture on remote fence checks", async () => {
		const eligibleRemote = makeRemoteSession({
			agentBootNonce: "0123456789abcdef",
			capabilities: ["frame.capture", "pointer"],
			fenceExtension: true,
			nodeId: "node-syn-eligible",
			targetId: "linux:syn-eligible:0",
		});
		const headlessRemote = makeRemoteSession({
			agentBootNonce: "fedcba9876543210",
			capabilities: ["shell"],
			fenceExtension: true,
			nodeId: "node-syn-headless",
			targetId: "ssh:syn-headless:22",
		});
		const legacyRemote = makeRemoteSession({
			capabilities: ["frame.capture"],
			fenceExtension: false,
			nodeId: "node-syn-legacy",
			targetId: "linux:syn-legacy:0",
		});
		const nodes = new Map<string, ConnectedNodeSession>([
			[eligibleRemote.nodeId, eligibleRemote],
			[headlessRemote.nodeId, headlessRemote],
			[legacyRemote.nodeId, legacyRemote],
		]);

		const rawSnapshot = buildGatewaySnapshot({
			config: parseDeviceControlConfig({ enabled: true }),
			events: [],
			httpHealthEndpoint: null,
			listenEndpoint: null,
			listening: true,
			nodes,
			watchers: new Map(),
		});
		const parsed = deviceControlTargetSnapshotSchema.parse(rawSnapshot);
		const [nEligible, nHeadless, nLegacy] = parsed.nodes;
		expect(nEligible?.tskbExtFenceV1).toBe(true);
		expect(nHeadless?.tskbExtFenceV1).toBe(true);
		expect(nLegacy?.tskbExtFenceV1).toBeUndefined();

		expect(isRealtimeEligibleDeviceTarget(nEligible!, nEligible!.targets[0]!)).toBe(true);
		expect(isRealtimeEligibleDeviceTarget(nHeadless!, nHeadless!.targets[0]!)).toBe(false);
		expect(isRealtimeEligibleDeviceTarget(nLegacy!, nLegacy!.targets[0]!)).toBe(false);

		const fastPathState = createGatewayFastPathState();
		const fakeGateway = {
			findTarget: (tid: string) => {
				for (const session of nodes.values()) {
					const target = session.targets.get(tid);
					if (target !== undefined) return { nodeId: session.nodeId, target };
				}
				return null;
			},
			refreshLocalProviders: async () => {},
		} as unknown as DeviceGatewayService;

		const eligibleFence = await queryTargetFenceState(
			fakeGateway,
			nodes,
			fastPathState,
			"linux:syn-eligible:0",
		);
		expect(eligibleFence.supported).toBe(true);

		const headlessFence = await queryTargetFenceState(
			fakeGateway,
			nodes,
			fastPathState,
			"ssh:syn-headless:22",
		);
		expect(headlessFence.supported).toBe(false);

		const legacyFence = await queryTargetFenceState(
			fakeGateway,
			nodes,
			fastPathState,
			"linux:syn-legacy:0",
		);
		expect(legacyFence.supported).toBe(false);
	});

	test("throttles local refresh hooks to once per 5s cooldown window per owner", async () => {
		const owner = {};
		let count = 0;
		const hooks = new Map<string, () => Promise<void>>([
			[
				"adb",
				async () => {
					count += 1;
				},
			],
		]);
		await runThrottledLocalRefresh(owner, hooks, 5_000, NOW_MS);
		expect(count).toBe(1);
		await runThrottledLocalRefresh(owner, hooks, 5_000, Date.now() + 1_000);
		expect(count).toBe(1);
		await runThrottledLocalRefresh(owner, hooks, 5_000, Date.now() + 6_000);
		expect(count).toBe(2);
	});
});
