import { z } from "zod";
import {
	deviceActiveAppSchema,
	devicePlatformSchema,
	deviceResolutionSchema,
	normalizedBoundsSchema,
} from "./device-control.ts";
import {
	ACTION_CRITERIA_MAX_OPTIONS,
	CandidateIdSchema,
	DualFenceTokenSchema,
	GroundingSourceSchema,
	HexNonce64Schema,
	MAX_TEXT_SLOTS_PER_SUBGOAL,
	RiskTagSchema,
	SafeMonotonicCounterSchema,
	TextSlotKeySchema,
} from "./fast-path-contracts.ts";

export const SAFE_READONLY_SYSTEM_ACTIONS: ReadonlySet<string> = new Set([
	"sys:scroll_down",
	"sys:scroll_up",
	"sys:key_escape",
	"sys:key_back",
	"sys:wait_500ms",
]);

export const SystemActionOptionIdSchema = z.union([
	z.literal("sys:escalate_planner"),
	z.literal("sys:scroll_down"),
	z.literal("sys:scroll_up"),
	z.literal("sys:key_enter"),
	z.literal("sys:key_escape"),
	z.literal("sys:key_back"),
	z.literal("sys:wait_500ms"),
	z.string().regex(/^sys:type_slot:[A-Za-z0-9_-]{1,32}$/u),
]);
export type SystemActionOptionId = z.infer<typeof SystemActionOptionIdSchema>;

export const OptionIdSchema = z.union([CandidateIdSchema, SystemActionOptionIdSchema]);
export type OptionId = z.infer<typeof OptionIdSchema>;

export const DecisionSharedContextSchema = z.object({
	availableTextSlotKeys: z.array(TextSlotKeySchema).max(MAX_TEXT_SLOTS_PER_SUBGOAL).default([]),
	completionCriteria: z.string().trim().min(1).max(160),
	focusedAppId: z.string().trim().min(1).max(64).optional(),
	objective: z.string().trim().min(1).max(120),
	recentStepDigests: z.array(z.string().trim().min(1).max(80)).max(3).default([]),
	truncatedCandidateCount: z.number().int().nonnegative().default(0),
});
export type DecisionSharedContext = z.infer<typeof DecisionSharedContextSchema>;

export const DecisionFastRequestSchema = z
	.object({
		actionCriteriaMap: z.record(OptionIdSchema, z.string().trim().min(1).max(64)),
		fence: DualFenceTokenSchema,
		frameSeq: SafeMonotonicCounterSchema,
		imageMime: z.enum(["image/jpeg", "image/png"]).default("image/jpeg"),
		isGridMode: z.boolean().default(false),
		mediaResolution: z.enum(["medium", "high"]).default("high"),
		outputId: z.string().trim().min(1).max(64),
		requireStage2ForKeyEnter: z.boolean().default(false),
		sharedContext: DecisionSharedContextSchema,
		somFrameBytes: z.instanceof(Uint8Array),
	})
	.superRefine((req, ctx) => {
		const keys = Object.keys(req.actionCriteriaMap);
		if (keys.length < 1 || keys.length > ACTION_CRITERIA_MAX_OPTIONS) {
			ctx.addIssue({
				code: "custom",
				message: `actionCriteriaMap must have 1..${ACTION_CRITERIA_MAX_OPTIONS} entries (got ${keys.length})`,
				path: ["actionCriteriaMap"],
			});
		}
		if (!Object.hasOwn(req.actionCriteriaMap, "sys:escalate_planner")) {
			ctx.addIssue({
				code: "custom",
				message: "actionCriteriaMap must always include 'sys:escalate_planner'",
				path: ["actionCriteriaMap", "sys:escalate_planner"],
			});
		}
		const declaredSlots = new Set(req.sharedContext.availableTextSlotKeys);
		for (const key of keys) {
			if (key.startsWith("sys:type_slot:")) {
				const slotKey = key.slice("sys:type_slot:".length);
				if (!declaredSlots.has(slotKey)) {
					ctx.addIssue({
						code: "custom",
						message: `Option '${key}' references undeclared slot '${slotKey}'`,
						path: ["actionCriteriaMap", key],
					});
				}
			}
		}
		if (
			Object.hasOwn(req.actionCriteriaMap, "sys:key_enter") &&
			req.sharedContext.focusedAppId === undefined &&
			!req.requireStage2ForKeyEnter
		) {
			ctx.addIssue({
				code: "custom",
				message:
					"sys:key_enter must be omitted when focusedAppId is unknown unless requireStage2ForKeyEnter is true",
				path: ["actionCriteriaMap", "sys:key_enter"],
			});
		}
	});
export type DecisionFastRequest = z.infer<typeof DecisionFastRequestSchema>;

const Prob01Schema = z.number().min(0).max(1);

export const DecisionVerdictSchema = z
	.object({
		chosenOptionId: OptionIdSchema,
		inputTokens: z.number().int().nonnegative(),
		latencyMs: z.number().nonnegative(),
		outputTokens: z.number().int().nonnegative().optional(),
		screenIrreversibleRiskProb: Prob01Schema,
		stuckOrModalProb: Prob01Schema,
		subgoalDoneProb: Prob01Schema,
		top1Confidence: Prob01Schema,
		top2Confidence: Prob01Schema.default(0),
		top2OptionId: OptionIdSchema.optional(),
	})
	.superRefine((v, ctx) => {
		if (v.top1Confidence + 1e-6 < v.top2Confidence) {
			ctx.addIssue({
				code: "custom",
				message: "top1Confidence must be >= top2Confidence",
				path: ["top1Confidence"],
			});
		}
		if (v.top2OptionId !== undefined && v.top2OptionId === v.chosenOptionId) {
			ctx.addIssue({
				code: "custom",
				message: "top2OptionId must differ from chosenOptionId",
				path: ["top2OptionId"],
			});
		}
		if (v.top2OptionId === undefined && v.top2Confidence > 0) {
			ctx.addIssue({
				code: "custom",
				message: "top2Confidence must be 0 when top2OptionId is omitted",
				path: ["top2Confidence"],
			});
		}
		if (v.top1Confidence + v.top2Confidence > 1.0 + 1e-6) {
			ctx.addIssue({
				code: "custom",
				message: "top1Confidence + top2Confidence must not exceed 1.0",
				path: ["top2Confidence"],
			});
		}
	});
export type DecisionVerdict = z.infer<typeof DecisionVerdictSchema>;

export const TargetedRiskVerifyRequestSchema = z.object({
	actionDescription: z.string().trim().min(1).max(200),
	candidateId: CandidateIdSchema.optional(),
	candidateLabel: z.string().max(160).optional(),
	fence: DualFenceTokenSchema,
	focusedAppId: z.string().trim().min(1).max(64).optional(),
	frameBytes: z.instanceof(Uint8Array),
	frameSeq: SafeMonotonicCounterSchema,
	imageMime: z.enum(["image/jpeg", "image/png"]).default("image/jpeg"),
	objective: z.string().trim().min(1).max(120),
	outputId: z.string().trim().min(1).max(64),
	suspectRiskTags: z.array(RiskTagSchema).max(6).default([]),
});
export type TargetedRiskVerifyRequest = z.infer<typeof TargetedRiskVerifyRequestSchema>;

export const TargetedRiskVerifyVerdictSchema = z.object({
	allowSafeProceedProb: Prob01Schema,
	inputTokens: z.number().int().nonnegative(),
	irreversibleHarmProb: Prob01Schema,
	latencyMs: z.number().nonnegative(),
	outputTokens: z.number().int().nonnegative().optional(),
});
export type TargetedRiskVerifyVerdict = z.infer<typeof TargetedRiskVerifyVerdictSchema>;

export const FastPathExitReasonSchema = z.enum([
	"SUBGOAL_COMPLETED",
	"LOW_CONFIDENCE_ESCALATE",
	"MODAL_OR_STUCK_DETECTED",
	"VISUAL_STAGNATION_ABORT",
	"CAS_FRAME_DRIFT_ABORT",
	"FOCUS_WINDOW_DRIFT_ABORT",
	"DISPLAY_TOPOLOGY_CHANGED",
	"PRIVACY_TOPLEVEL_BLOCKED",
	"PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED",
	"RISK_CONFIRMATION_REQUIRED",
	"KEY_ENTER_UNWHITELISTED_BLOCKED",
	"USER_PHYSICAL_PREEMPTED",
	"API_TIMEOUT_OR_RATE_LIMIT",
	"UNKNOWN_INFLIGHT_ESCALATED",
	"CLIPBOARD_BACKEND_UNAVAILABLE",
	"CIRCUIT_BREAKER_BYPASS",
	"BUDGET_STEPS_EXHAUSTED",
]);
export type FastPathExitReason = z.infer<typeof FastPathExitReasonSchema>;

export const ActionChunkResultSchema = z.object({
	abortedReason: FastPathExitReasonSchema.optional(),
	completedSteps: z.number().int().nonnegative(),
	detail: z.string().max(512).optional(),
	latestFence: DualFenceTokenSchema.optional(),
	ok: z.boolean(),
	settledFrameSeq: SafeMonotonicCounterSchema.optional(),
	targetId: z.string().trim().min(1).max(128),
	totalSteps: z.number().int().positive(),
});
export type ActionChunkResult = z.infer<typeof ActionChunkResultSchema>;

export const DeviceTargetFenceStateSchema = z.object({
	activeApp: deviceActiveAppSchema.optional(),
	agentBootNonce: HexNonce64Schema,
	allocatedRunnerRunEpoch: SafeMonotonicCounterSchema.optional(),
	devicePreemptSeq: SafeMonotonicCounterSchema,
	outputId: z.string().trim().min(1).max(64).optional(),
	platform: devicePlatformSchema,
	resolution: deviceResolutionSchema,
	supported: z.boolean(),
	topologyVersion: SafeMonotonicCounterSchema,
	tskbExtFenceV1: z.boolean(),
});
export type DeviceTargetFenceState = z.infer<typeof DeviceTargetFenceStateSchema>;

export const FastPathObserveRequestSchema = z.object({
	annotateSom: z.boolean().default(true),
	groundingOrder: z.array(GroundingSourceSchema).optional(),
	includeUiTree: z.boolean().default(true),
	outputId: z.string().trim().min(1).max(64).optional(),
	privacyFailClosed: z.boolean().optional(),
	roi: normalizedBoundsSchema.optional(),
	targetId: z.string().trim().min(1).max(128),
});
export type FastPathObserveRequest = z.infer<typeof FastPathObserveRequestSchema>;
