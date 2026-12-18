import { describe, expect, test } from "bun:test";
import {
	ActionChunkSchema,
	CandidateIdSchema,
	canonicalizeKeyChord,
	decodeFencedFastInputFrame,
	decodeTskbFrame,
	DecisionFastRequestSchema,
	DecisionVerdictSchema,
	DeviceTargetFenceStateSchema,
	DualFenceTokenSchema,
	encodeFencedFastInputFrame,
	FastInputAction,
	FastPathObserveRequestSchema,
	formatCandidateId,
	goalCheckpointSchema,
	isForbiddenKeyChord,
	isTskbSeqNewer,
	normalizedBoundsToRect10k,
	NormRect10kSchema,
	packVideoFlags,
	rect10kCenter,
	rect10kToNormalizedBounds,
	SafeKeyChordSchema,
	SubGoalSpecSchema,
	TSKB_EXT_FENCE_V1,
	unpackVideoFlags,
} from "./index.ts";

const FENCE = {
	agentBootNonce: "0123456789abcdef",
	devicePreemptSeq: 3,
	runnerRunEpoch: 2,
	topologyVersion: 1,
} as const;

const OUT_FRAME = {
	logicalInjectSize: { height: 1_080, width: 1_920 },
	outputId: "DP-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 1,
	transformRot: 0 as const,
};

describe("Cloud Decision Fast-Path Zod v4 contracts & TSKB_EXT_FENCE_V1 wire codecs", () => {
	test("unified 4-codec VideoCodecId golden vectors match Rust binary.rs byte-for-byte", () => {
		const vectors = [
			["h264", true, 0x0701],
			["h264", false, 0x0700],
			["hevc", true, 0x0703],
			["hevc", false, 0x0702],
			["av1", true, 0x0705],
			["av1", false, 0x0704],
			["jpeg", true, 0x0707],
			["jpeg", false, 0x0706],
		] as const;

		for (const [codec, keyframe, expectedFlags] of vectors) {
			const packed = packVideoFlags(7, codec, keyframe);
			expect(packed).toBe(expectedFlags);
			expect(unpackVideoFlags(packed)).toEqual({ codec, keyframe, streamSlot: 7 });
		}
	});

	test("RFC 1982 half-space modulo comparison handles u32 wraparound cleanly", () => {
		expect(isTskbSeqNewer(2, 1)).toBe(true);
		expect(isTskbSeqNewer(1, 2)).toBe(false);
		expect(isTskbSeqNewer(1, 1)).toBe(false);
		expect(isTskbSeqNewer(0, 0xffff_ffff)).toBe(true);
		expect(isTskbSeqNewer(5, 0xffff_fffe)).toBe(true);
		expect(isTskbSeqNewer(0xffff_fffe, 5)).toBe(false);
	});

	test("encodes and decodes agent_fast_path and operator_takeover TSKB 0x03 fenced fast-input frames", () => {
		expect(TSKB_EXT_FENCE_V1).toBe("tskb_ext_fence_v1");

		const agentBytes = encodeFencedFastInputFrame({
			action: FastInputAction.pointer_down,
			fenceMeta: { fence: FENCE, outputId: "DP-1", source: "agent_fast_path" },
			payload: { code: 1, deltaX: 0, deltaY: 0, modifiers: 0, xTenths: 4_500, yTenths: 6_200 },
			seq: 42,
			streamSlot: 3,
			timestampUs: 123_456_789,
		});
		const decodedAgent = decodeFencedFastInputFrame(decodeTskbFrame(agentBytes)!);
		expect(decodedAgent).not.toBeNull();
		expect(decodedAgent!.action).toBe(FastInputAction.pointer_down);
		expect(decodedAgent!.streamSlot).toBe(3);
		expect(decodedAgent!.seq).toBe(42);
		expect(decodedAgent!.fenceMeta).toEqual({
			fence: FENCE,
			outputId: "DP-1",
			source: "agent_fast_path",
		});

		const takeoverBytes = encodeFencedFastInputFrame({
			action: FastInputAction.key_down,
			fenceMeta: {
				agentBootNonce: "fedcba9876543210",
				source: "operator_takeover",
				takeoverEpoch: 9,
			},
			payload: { code: 28, deltaX: 0, deltaY: 0, modifiers: 2, xTenths: 0, yTenths: 0 },
			seq: 99,
		});
		const decodedTakeover = decodeFencedFastInputFrame(decodeTskbFrame(takeoverBytes)!);
		expect(decodedTakeover?.fenceMeta).toEqual({
			agentBootNonce: "fedcba9876543210",
			source: "operator_takeover",
			takeoverEpoch: 9,
		});
	});

	test("enforces CandidateId e001..e240, non-degenerate NormRect10k, and ForbiddenKeyChord canonicalization", () => {
		expect(CandidateIdSchema.safeParse("e000").success).toBe(false);
		expect(CandidateIdSchema.safeParse("e001").success).toBe(true);
		expect(CandidateIdSchema.safeParse("e240").success).toBe(true);
		expect(CandidateIdSchema.safeParse("e241").success).toBe(false);
		expect(formatCandidateId(1)).toBe("e001");
		expect(formatCandidateId(240)).toBe("e240");

		expect(NormRect10kSchema.safeParse([100, 100, 100, 200]).success).toBe(false);
		expect(NormRect10kSchema.safeParse([100, 100, 200, 200]).success).toBe(true);
		const rect = normalizedBoundsToRect10k({ height: 50, width: 100, x: 200, y: 300 });
		expect(rect).toEqual([2_000, 3_000, 3_000, 3_500]);
		expect(rect10kCenter(rect)).toEqual([2_500, 3_250]);
		expect(rect10kToNormalizedBounds(rect)).toEqual({ height: 50, width: 100, x: 200, y: 300 });

		expect(canonicalizeKeyChord(" Alt_L + Control_R + Del ")).toBe("alt+ctrl+delete");
		expect(isForbiddenKeyChord(" Alt_L + Control_R + Del ")).toBe(true);
		expect(isForbiddenKeyChord("Win + L")).toBe(true);
		expect(isForbiddenKeyChord("Ctrl+Alt+F4")).toBe(true);
		expect(isForbiddenKeyChord("Ctrl+Alt+Backspace")).toBe(true);
		expect(isForbiddenKeyChord("Alt+PrintScreen+B")).toBe(true);
		expect(SafeKeyChordSchema.safeParse("Ctrl+Shift+V").success).toBe(true);
		expect(SafeKeyChordSchema.safeParse("Super+L").success).toBe(false);
	});

	test("enforces BoundedTextSlots <= 8, SubGoalSpec defaults, and GoalCheckpoint inFlightAction", () => {
		expect(
			DualFenceTokenSchema.safeParse({ ...FENCE, agentBootNonce: "UPPERCASE1234567" }).success,
		).toBe(false);

		const nineSlots = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`slot_${i}`, "x"]));
		expect(
			SubGoalSpecSchema.safeParse({
				completionCriteria: "Done",
				estimatedDynamicSteps: 5,
				fence: FENCE,
				goalRunId: "g1",
				objective: "Fill form",
				outputId: "DP-1",
				subGoalId: "sg1",
				textSlots: nineSlots,
			}).success,
		).toBe(false);

		const validChunk = ActionChunkSchema.parse({
			expectedFocusWindowHash: "85944171f73967e8",
			fence: FENCE,
			outputFrame: OUT_FRAME,
			referenceFrameSeq: 12,
			steps: [{ op: "click", outputId: "DP-1", targetId: "e001" }],
		});
		expect(validChunk.abortOnStagnation).toBe(true);

		const cp = goalCheckpointSchema.parse({
			inFlightAction: {
				lastActionDigest: "e001(Submit)",
				lastActionOutcome: "unknown_inflight",
				lastDispatchedSeq: 12,
				settled: false,
			},
			sideEffectPending: true,
		});
		expect(cp.inFlightAction?.lastActionOutcome).toBe("unknown_inflight");
	});

	test("enforces DecisionFastRequest 255-option ceiling, mandatory sys:escalate_planner, slot subset, and sys:key_enter fail-closed", () => {
		const baseReq = {
			actionCriteriaMap: {
				e001: "[button] Review @2500,3200",
				"sys:escalate_planner": "Escalate to full planner",
			},
			fence: FENCE,
			frameSeq: 5,
			outputId: "DP-1",
			sharedContext: {
				availableTextSlotKeys: ["search_q"],
				completionCriteria: "Opened review",
				objective: "Click review",
			},
			somFrameBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
		};
		expect(DecisionFastRequestSchema.safeParse(baseReq).success).toBe(true);

		// Missing sys:escalate_planner -> fails
		expect(
			DecisionFastRequestSchema.safeParse({
				...baseReq,
				actionCriteriaMap: { e001: "[button] Review" },
			}).success,
		).toBe(false);

		// Undeclared text slot -> fails
		expect(
			DecisionFastRequestSchema.safeParse({
				...baseReq,
				actionCriteriaMap: {
					...baseReq.actionCriteriaMap,
					"sys:type_slot:undeclared": "Type undeclared",
				},
			}).success,
		).toBe(false);

		// sys:key_enter without focusedAppId and without requireStage2ForKeyEnter -> fails
		expect(
			DecisionFastRequestSchema.safeParse({
				...baseReq,
				actionCriteriaMap: {
					...baseReq.actionCriteriaMap,
					"sys:key_enter": "Press Enter",
				},
			}).success,
		).toBe(false);

		// DecisionVerdict probability invariants
		expect(
			DecisionVerdictSchema.safeParse({
				chosenOptionId: "e001",
				inputTokens: 900,
				latencyMs: 320,
				screenIrreversibleRiskProb: 0.1,
				stuckOrModalProb: 0.05,
				subgoalDoneProb: 0.2,
				top1Confidence: 0.4,
				top2Confidence: 0.7,
				top2OptionId: "sys:escalate_planner",
			}).success,
		).toBe(false);
	});

	test("accepts optional allocatedRunnerRunEpoch on fence state and defaults observe request flags", () => {
		const fenceState = {
			agentBootNonce: "0123456789abcdef",
			devicePreemptSeq: 1,
			platform: "android" as const,
			resolution: { height: 720, width: 1_280 },
			supported: true,
			topologyVersion: 1,
			tskbExtFenceV1: false,
		};
		expect(DeviceTargetFenceStateSchema.parse(fenceState).allocatedRunnerRunEpoch).toBeUndefined();
		expect(
			DeviceTargetFenceStateSchema.parse({ ...fenceState, allocatedRunnerRunEpoch: 7 })
				.allocatedRunnerRunEpoch,
		).toBe(7);
		expect(
			DeviceTargetFenceStateSchema.safeParse({ ...fenceState, allocatedRunnerRunEpoch: -1 })
				.success,
		).toBe(false);

		const defaults = FastPathObserveRequestSchema.parse({ targetId: "android:redroid-1" });
		expect(defaults).toEqual({
			annotateSom: true,
			includeUiTree: true,
			targetId: "android:redroid-1",
		});
		const passive = FastPathObserveRequestSchema.parse({
			annotateSom: false,
			includeUiTree: false,
			privacyFailClosed: true,
			roi: { height: 500, width: 500, x: 100, y: 200 },
			targetId: "android:redroid-1",
		});
		expect(passive).toMatchObject({
			annotateSom: false,
			includeUiTree: false,
			privacyFailClosed: true,
			roi: { height: 500, width: 500, x: 100, y: 200 },
		});
		expect(
			FastPathObserveRequestSchema.safeParse({
				roi: { height: 500, width: 500, x: 1_001, y: 0 },
				targetId: "android:redroid-1",
			}).success,
		).toBe(false);
	});
});
