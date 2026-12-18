import { describe, expect, test } from "bun:test";
import type { DeviceGoalPort } from "../src/services/goals/device-goal-adapter.ts";
import {
	createFastPathDeviceGoalPort,
	parsePlannerFastSubGoalSpec,
	type FastPathFenceState,
} from "../src/services/goals/fast-path-port-wiring.ts";
import type { PluginHost } from "../src/services/plugin-host.ts";

const RESOLUTION = { height: 720, width: 1_280 };
const BASE_PORT: DeviceGoalPort = {
	emergencyStop: async () => {},
	hasTarget: () => true,
	observe: async (targetId) => ({
		capturedAtMs: 1,
		resolution: RESOLUTION,
		targetId,
	}),
	stopActionPolicy: async () => undefined,
};
const FENCE_STATE: FastPathFenceState = {
	agentBootNonce: "0123456789abcdef",
	allocatedRunnerRunEpoch: 11,
	devicePreemptSeq: 1,
	outputId: "DP-1",
	platform: "linux",
	resolution: RESOLUTION,
	supported: true,
	topologyVersion: 1,
	tskbExtFenceV1: true,
};
const PLANNER_REPLY = JSON.stringify({
	completionCriteria: "Synthetic action completed",
	estimatedDynamicSteps: 4,
	objective: "Synthetic objective",
});

describe("Fast-Path runner epoch wiring", () => {
	test("maps allocatedRunnerRunEpoch from fence state RPC and prefers it over goalVersion", async () => {
		const host = {
			invokeRpc: async () => FENCE_STATE,
		} as unknown as PluginHost;
		const port = createFastPathDeviceGoalPort(BASE_PORT, () => host);
		const fenceState = await port.getFenceNegotiationState("linux:synthetic-1");
		expect(fenceState.allocatedRunnerRunEpoch).toBe(11);

		const spec = parsePlannerFastSubGoalSpec({
			fenceState,
			goalId: "goal-synthetic-1",
			goalVersion: 3,
			initialObs: undefined,
			modelTurns: 1,
			rawJsonText: PLANNER_REPLY,
		});
		expect(spec.fence.runnerRunEpoch).toBe(11);
	});

	test("falls back to goalVersion when an older fence state omits allocatedRunnerRunEpoch", () => {
		const { allocatedRunnerRunEpoch: _omitted, ...legacyFenceState } = FENCE_STATE;
		const spec = parsePlannerFastSubGoalSpec({
			fenceState: legacyFenceState,
			goalId: "goal-synthetic-2",
			goalVersion: 7,
			initialObs: undefined,
			modelTurns: 1,
			rawJsonText: PLANNER_REPLY,
		});
		expect(spec.fence.runnerRunEpoch).toBe(7);
	});
});
