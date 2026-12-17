import { describe, expect, test } from "bun:test";
import type { DeviceObservationResult, GoalRecord } from "@tsukaima/contracts";
import type { GoalStepContext, GoalStepOutcome } from "../src/services/goals/goal-adapter.ts";
import {
	DeviceGoalAdapter,
	computeObservationFingerprint,
	type DeviceGoalPort,
} from "../src/services/goals/device-goal-adapter.ts";

function makeFrameObservation(frameData: string): DeviceObservationResult {
	return {
		activeApp: { packageName: "com.example.game", title: "Demo Game" },
		capturedAtMs: Date.now(),
		compactTree: "btn#1 Play",
		frame: {
			base64Data: frameData,
			height: 720,
			mimeType: "image/jpeg",
			width: 1280,
		},
		resolution: { height: 720, width: 1280 },
		targetId: "android:demo-device",
	};
}

function makeDevicePort(obs: DeviceObservationResult): DeviceGoalPort {
	return {
		emergencyStop: async () => {},
		hasTarget: () => true,
		observe: async () => obs,
		stopActionPolicy: async () => undefined,
	};
}

function makeGoal(checkpointLastFrameHash: string | undefined): GoalRecord {
	return {
		budget: { maxActions: 60, maxModelTurns: 24 },
		checkpoint: {
			...(checkpointLastFrameHash === undefined ? {} : { lastFrameHash: checkpointLastFrameHash }),
			sideEffectPending: false,
		},
		constraints: [],
		durableConversationId: "goal:demo",
		id: "goal-demo",
		objective: "Clear the tutorial stage",
		stage: "operating",
		stopPolicy: { mode: "complete_when_done" },
		targetId: "android:demo-device",
		usage: {
			actions: 0,
			modelTurns: 0,
			stagnantObservations: 0,
		},
	} as unknown as GoalRecord;
}

async function captureStep(
	obs: DeviceObservationResult,
	goal: GoalRecord,
): Promise<{ readonly outcome: GoalStepOutcome; readonly prompt: string }> {
	const adapter = new DeviceGoalAdapter(() => makeDevicePort(obs));
	let prompt = "";
	const context: GoalStepContext = {
		goal,
		pendingMessages: [],
		runModelTurn: async (nextPrompt) => {
			prompt = nextPrompt;
			return { text: "GOAL_CONTINUE: next step" };
		},
		signal: new AbortController().signal,
	};
	const outcome = await adapter.executeStep(context);
	return { outcome, prompt };
}

describe("Device goal anti-trial-and-error guidance", () => {
	test("includes observeAfter, roi and SoM coordinate guidance on normal framed turns", async () => {
		const { prompt } = await captureStep(makeFrameObservation("frame-normal"), makeGoal(undefined));

		expect(prompt).toContain("device_act({ observeAfter: true })");
		expect(prompt).toContain("device_observe({ roi: { x, y, width, height } })");
		expect(prompt).toContain("[0, 1000] SoM grid lines");
		expect(prompt).toContain("touch swipe");
		expect(prompt).toContain("holdStartMs/holdEndMs");
		expect(prompt).not.toContain("STAGNANT_SCREEN_WARNING");
	});

	test("injects STAGNANT_SCREEN_WARNING when the frame hash is unchanged (stagnantCount=1)", async () => {
		const obs = makeFrameObservation("frame-stagnant");
		const unchangedHash = computeObservationFingerprint(obs);
		const { outcome, prompt } = await captureStep(obs, makeGoal(unchangedHash));

		expect(outcome.kind).toBe("continue");
		expect(prompt).toContain("[STAGNANT_SCREEN_WARNING: stagnantCount=1]");
		expect(prompt).toContain("Screen did not visually change after the last step.");
	});

	test("omits STAGNANT_SCREEN_WARNING when the screen changes (stagnantCount=0)", async () => {
		// A mismatched checkpoint hash means the screen changed, which resets stagnation to zero.
		const { prompt } = await captureStep(
			makeFrameObservation("frame-changed"),
			makeGoal("000000000000000000000000"),
		);

		expect(prompt).not.toContain("STAGNANT_SCREEN_WARNING");
	});
});
