import { describe, expect, test } from "bun:test";
import { DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS } from "@tsukaima/contracts";
import type { PluginContext, PluginTool } from "@tsukaima/sdk";
import { renderDeviceTurnContextHint } from "./rpc.ts";
import { registerDeviceObserveTools } from "./tools/observe-tools.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

function fakeGateway(enabled = true): DeviceGatewayService {
	return {
		config: {
			allowRemoteShell: false,
			enabled,
		},
		listTargets: () => [
			{
				activeApp: { packageName: "com.hypergryph.arknights", title: "Arknights" },
				capabilities: ["capture", "touch"],
				platform: "android",
				resolution: { height: 1080, width: 1920 },
				targetId: "android:emulator-5554",
			},
		],
		recentEvents: () => [],
	} as unknown as DeviceGatewayService;
}

describe("device-control goal routing hints", () => {
	test("renderDeviceTurnContextHint includes explicit Chat-vs-Goal routing rule", () => {
		const hint = renderDeviceTurnContextHint(fakeGateway(true));
		expect(hint).toBeDefined();
		expect(hint).toContain("goal_start");
		expect(hint).toContain('adapterKind: "device"');
		expect(hint).toContain("android:emulator-5554");
		expect(hint!.length).toBeLessThanOrEqual(DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS);
	});

	test("renderDeviceTurnContextHint returns undefined when disabled", () => {
		expect(renderDeviceTurnContextHint(fakeGateway(false))).toBeUndefined();
	});

	test("device_observe tool description directs multi-step and game loops to goal_start", () => {
		const registered: PluginTool[] = [];
		const context = {
			tools: {
				register: (tool: PluginTool) => {
					registered.push(tool);
				},
			},
		} as unknown as PluginContext;

		registerDeviceObserveTools(context, fakeGateway(true));
		const observeTool = registered.find((tool) => tool.modelName === "device_observe");
		expect(observeTool).toBeDefined();
		expect(observeTool?.description).toContain("goal_start");
		expect(observeTool?.description).toContain("do NOT poll device_observe");
	});
});
