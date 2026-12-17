import { describe, expect, test } from "bun:test";
import type { ActionChunk, DeviceActRequest, DeviceActiveApp } from "@tsukaima/contracts";
import { parseDeviceControlConfig } from "./config.ts";
import {
	computeActiveAppFocusWindowHash,
	fnv1a64Hex,
	matchesFocusWindowHash,
} from "./fast-path-gateway.ts";
import { DeviceGatewayService } from "./ws-gateway.ts";

const ACTIVE_APP: DeviceActiveApp = {
	appId: "foo",
	title: "Synthetic target",
	windowId: "bar",
};
const RESOLUTION = { height: 720, width: 1_280 };
const OUTPUT_FRAME = {
	logicalInjectSize: RESOLUTION,
	outputId: "DP-1",
	physicalCaptureSize: RESOLUTION,
	scaleMilli: 1_000,
	topologyVersion: 1,
	transformRot: 0 as const,
};

describe("fast-path local focus window hash fence", () => {
	test("matches FNV-1a 64-bit hashes and treats absent or wildcard hashes as backward compatible", () => {
		expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
		expect(fnv1a64Hex("foobar")).toBe("85944171f73967e8");
		expect(computeActiveAppFocusWindowHash(ACTIVE_APP)).toBe("0e51ed53c6fefcbe");
		expect(computeActiveAppFocusWindowHash(undefined)).toBe(fnv1a64Hex("none"));

		expect(matchesFocusWindowHash("0e51ed53c6fefcbe", ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("0E51ED53C6FEFCBE", ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("0000000000000000", ACTIVE_APP)).toBe(false);
		expect(matchesFocusWindowHash(undefined, ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("", ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("*", ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("bar", ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("FOO", ACTIVE_APP)).toBe(true);
		expect(matchesFocusWindowHash("none", undefined)).toBe(true);
	});

	test("aborts local Android action chunks with FOCUS_WINDOW_DRIFT_ABORT on focus mismatch", async () => {
		const acts: DeviceActRequest[] = [];
		const gateway = new DeviceGatewayService(
			{ debug() {}, error() {}, info() {}, trace() {}, warn() {} },
			parseDeviceControlConfig({ enabled: true }),
			undefined,
		);
		try {
			gateway.mountLocalNode({
				handler: async (command) => {
					if (command.command === "act") {
						acts.push(command.request);
						return {
							completedSteps: command.request.steps.length,
							ok: true,
							targetId: command.request.targetId,
							totalSteps: command.request.steps.length,
						};
					}
					return { ok: true };
				},
				nodeId: "builtin:synthetic",
				nodeName: "Synthetic builtin",
				targets: [
					{
						activeApp: ACTIVE_APP,
						capabilities: ["frame.capture", "touch", "keyboard", "system"],
						label: "Synthetic Android",
						platform: "android",
						resolution: RESOLUTION,
						targetId: "android:synthetic-1",
					},
				],
				version: "0.65.0",
			});

			const fenceState = await gateway.fenceState("android:synthetic-1");
			const makeChunk = (expectedFocusWindowHash: string): ActionChunk => ({
				abortOnStagnation: true,
				expectedFocusWindowHash,
				fence: {
					agentBootNonce: fenceState.agentBootNonce,
					devicePreemptSeq: fenceState.devicePreemptSeq,
					runnerRunEpoch: 1,
					topologyVersion: fenceState.topologyVersion,
				},
				outputFrame: OUTPUT_FRAME,
				referenceFrameSeq: 1,
				resolvedCandidates: [],
				resolvedTextSlots: {},
				steps: [
					{
						button: "left",
						op: "click",
						outputId: "DP-1",
						point10k: [5_000, 5_000],
						requireCasLock: true,
					},
				],
			});

			const matched = await gateway.dispatchActionChunk(
				"android:synthetic-1",
				makeChunk(computeActiveAppFocusWindowHash(ACTIVE_APP)),
			);
			expect(matched.ok).toBe(true);
			expect(acts).toHaveLength(1);

			const mismatched = await gateway.dispatchActionChunk(
				"android:synthetic-1",
				makeChunk("0000000000000000"),
			);
			expect(mismatched.ok).toBe(false);
			expect(mismatched.abortedReason).toBe("FOCUS_WINDOW_DRIFT_ABORT");
			expect(mismatched.completedSteps).toBe(0);
			expect(acts).toHaveLength(1);

			const wildcard = await gateway.dispatchActionChunk("android:synthetic-1", makeChunk("*"));
			expect(wildcard.ok).toBe(true);
			expect(acts).toHaveLength(2);
		} finally {
			await gateway.stop();
		}
	});
});
