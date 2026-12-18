import { describe, expect, test } from "bun:test";
import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import { parseDeviceControlConfig } from "./config.ts";
import { DeviceGatewayService } from "./ws-gateway.ts";

const RESOLUTION = { height: 720, width: 1_280 };
const LOGGER = { debug() {}, error() {}, info() {}, trace() {}, warn() {} };

function syntheticTarget(targetId: string): DeviceTargetDescriptor {
	return {
		capabilities: ["frame.capture", "touch", "keyboard", "system"],
		label: "Synthetic target",
		platform: "android",
		resolution: RESOLUTION,
		targetId,
	};
}

describe("Fast-Path per-node allocatedRunnerRunEpoch", () => {
	test("allocates monotonically per node and isolates different nodes", async () => {
		const gateway = new DeviceGatewayService(
			LOGGER,
			parseDeviceControlConfig({ enabled: true }),
			undefined,
		);
		try {
			gateway.mountLocalNode({
				handler: async () => ({ ok: true }),
				nodeId: "builtin:node-a",
				nodeName: "Synthetic node A",
				targets: [syntheticTarget("android:a-1"), syntheticTarget("android:a-2")],
				version: "0.65.0",
			});
			gateway.mountLocalNode({
				handler: async () => ({ ok: true }),
				nodeId: "builtin:node-b",
				nodeName: "Synthetic node B",
				targets: [syntheticTarget("android:b-1")],
				version: "0.65.0",
			});

			const a1 = await gateway.fenceState("android:a-1");
			const a2 = await gateway.fenceState("android:a-2");
			const a3 = await gateway.fenceState("android:a-1");
			const b1 = await gateway.fenceState("android:b-1");
			const b2 = await gateway.fenceState("android:b-1");

			expect(a1.allocatedRunnerRunEpoch).toBe(1);
			expect(a2.allocatedRunnerRunEpoch).toBe(2);
			expect(a3.allocatedRunnerRunEpoch).toBe(3);
			expect(b1.allocatedRunnerRunEpoch).toBe(1);
			expect(b2.allocatedRunnerRunEpoch).toBe(2);
		} finally {
			await gateway.stop();
		}
	});
});
