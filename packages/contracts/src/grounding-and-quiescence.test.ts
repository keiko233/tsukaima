import { describe, expect, test } from "bun:test";
import {
	SubGoalSpecSchema,
	crossStepTaintContextSchema,
	groundAndActRequestSchema,
	groundAndActResultSchema,
	postActionVerificationSchema,
	uiQuiescenceConfigSchema,
	uiTreeDiffSchema,
} from "./index.ts";

describe("Computer Use 2.0 grounding, quiescence, and safety contracts", () => {
	test("uiQuiescenceConfigSchema applies literature-grounded defaults", () => {
		const parsed = uiQuiescenceConfigSchema.parse({});
		expect(parsed).toEqual({
			enabled: true,
			frameDiffThresholdRatio: 0.0025,
			maxWaitMs: 2_500,
			pollIntervalMs: 80,
			requiredStableSamples: 2,
		});
	});

	test("groundAndActRequestSchema accepts point and bounds coarseHint", () => {
		const pointReq = groundAndActRequestSchema.parse({
			coarseHint: { x: 820, y: 120 },
			targetDescription: "Top-right settings gear icon",
			targetId: "linux:desktop",
		});
		expect(pointReq.action).toBe("click");
		expect(pointReq.minConfidence).toBe(0.65);

		const boundsReq = groundAndActRequestSchema.parse({
			action: "double_click",
			coarseHint: { height: 200, width: 300, x: 100, y: 150 },
			targetDescription: "Project folder icon",
			targetId: "linux:desktop",
		});
		expect(boundsReq.action).toBe("double_click");
	});

	test("groundAndActResultSchema captures Gemini safety_decision and A11y diff", () => {
		const diff = uiTreeDiffSchema.parse({
			added: ["#12 button 'Confirm'"],
			changed: [],
			removed: [],
			unchangedCount: 42,
		});
		const result = groundAndActResultSchema.parse({
			a11yDiff: diff,
			confidence: 0.91,
			ok: false,
			provider: "gemini_computer_use",
			safetyDecision: "require_confirmation",
			targetId: "linux:desktop",
		});
		expect(result.safetyDecision).toBe("require_confirmation");
		expect(result.a11yDiff?.added).toHaveLength(1);
	});

	test("postActionVerificationSchema and crossStepTaintContextSchema validate cleanly", () => {
		const verification = postActionVerificationSchema.parse({
			a11yChanged: true,
			globalHammingDistance: 7,
			roiDiffRatio: 0.14,
			verdict: "verified_progress",
		});
		expect(verification.verdict).toBe("verified_progress");

		const taint = crossStepTaintContextSchema.parse({
			lastUntrustedAppId: "chromium",
			minIntegrity: "untrusted_media_ocr_audio",
			taintedSources: ["web_view", "ocr_text"],
			untrustedScreenSeen: true,
		});
		expect(taint.untrustedScreenSeen).toBe(true);
	});

	test("SubGoalSpecSchema default groundingOrder omits grid_15x10", () => {
		const parsed = SubGoalSpecSchema.parse({
			completionCriteria: "Settings open",
			estimatedDynamicSteps: 4,
			fence: {
				agentBootNonce: "0123456789abcdef",
				devicePreemptSeq: 0,
				runnerRunEpoch: 1,
				topologyVersion: 1,
			},
			goalRunId: "goal-1",
			objective: "Open settings",
			outputId: "out-1",
			subGoalId: "sub-1",
			textSlots: {},
		});
		expect(parsed.groundingOrder).not.toContain("grid_15x10");
	});
});
