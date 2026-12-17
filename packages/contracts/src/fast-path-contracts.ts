import { z } from "zod";
import type { NormalizedBounds } from "./device-control.ts";

export const DEVICE_FENCE_STATE_RPC = "device-control.fenceState" as const;
export const DEVICE_FAST_PATH_OBSERVE_RPC = "device-control.fastPathObserve" as const;
export const DEVICE_DISPATCH_ACTION_CHUNK_RPC = "device-control.dispatchActionChunk" as const;
export const DEVICE_SEND_FAST_INPUT_RPC = "device-control.sendFastInput" as const;

export const ACTION_CRITERIA_MAX_OPTIONS = 255;
export const MAX_CANDIDATE_ELEMENTS = 240;
export const MAX_TEXT_SLOTS_PER_SUBGOAL = 8;
export const CAS_DHASH_MAX_HAMMING_DISTANCE = 10;

export const HexNonce64Schema = z
	.string()
	.regex(/^[0-9a-f]{16}$/u, "64-bit hex nonce must be 16 lowercase hex characters");
export type HexNonce64 = z.infer<typeof HexNonce64Schema>;

export const SafeMonotonicCounterSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type SafeMonotonicCounter = z.infer<typeof SafeMonotonicCounterSchema>;

export const DualFenceTokenSchema = z.object({
	agentBootNonce: HexNonce64Schema,
	devicePreemptSeq: SafeMonotonicCounterSchema,
	runnerRunEpoch: SafeMonotonicCounterSchema,
	topologyVersion: SafeMonotonicCounterSchema,
});
export type DualFenceToken = z.infer<typeof DualFenceTokenSchema>;

export const NormCoord10kSchema = z.number().int().min(0).max(10_000);
export type NormCoord10k = z.infer<typeof NormCoord10kSchema>;

export const NormPoint10kSchema = z.tuple([NormCoord10kSchema, NormCoord10kSchema]);
export type NormPoint10k = z.infer<typeof NormPoint10kSchema>;

export const NormRect10kSchema = z
	.tuple([NormCoord10kSchema, NormCoord10kSchema, NormCoord10kSchema, NormCoord10kSchema])
	.refine(([xMin, yMin, xMax, yMax]) => xMin < xMax && yMin < yMax, {
		message: "NormRect10k requires strictly positive area (xMin < xMax && yMin < yMax)",
	});
export type NormRect10k = z.infer<typeof NormRect10kSchema>;

export function rect10kCenter(rect: NormRect10k): [number, number] {
	return [
		Math.min(10_000, Math.max(0, Math.round((rect[0] + rect[2]) / 2))),
		Math.min(10_000, Math.max(0, Math.round((rect[1] + rect[3]) / 2))),
	];
}

export function normalizedBoundsToRect10k(bounds: NormalizedBounds): NormRect10k {
	const xMin = Math.min(9_999, Math.max(0, Math.round(bounds.x * 10)));
	const yMin = Math.min(9_999, Math.max(0, Math.round(bounds.y * 10)));
	const xMax = Math.min(10_000, Math.max(xMin + 1, Math.round((bounds.x + bounds.width) * 10)));
	const yMax = Math.min(10_000, Math.max(yMin + 1, Math.round((bounds.y + bounds.height) * 10)));
	return [xMin, yMin, xMax, yMax];
}

export function rect10kToNormalizedBounds(rect: NormRect10k): NormalizedBounds {
	const [xMin, yMin, xMax, yMax] = rect;
	const x = Math.min(1_000, Math.max(0, Math.round(xMin) / 10));
	const y = Math.min(1_000, Math.max(0, Math.round(yMin) / 10));
	const width = Math.min(1_000, Math.max(0.1, Math.round(xMax - xMin) / 10));
	const height = Math.min(1_000, Math.max(0.1, Math.round(yMax - yMin) / 10));
	return { height, width, x, y };
}

export const TransformRotSchema = z.union([
	z.literal(0),
	z.literal(90),
	z.literal(180),
	z.literal(270),
]);
export type TransformRot = z.infer<typeof TransformRotSchema>;

const Size2DSchema = z.object({
	height: z.number().int().min(1).max(32_768),
	width: z.number().int().min(1).max(32_768),
});

export const OutputCoordinateFrameSchema = z.object({
	globalDesktopLogicalRect: z
		.tuple([
			z.number().int(),
			z.number().int(),
			z.number().int().min(1).max(65_536),
			z.number().int().min(1).max(65_536),
		])
		.optional(),
	logicalInjectSize: Size2DSchema,
	outputId: z.string().trim().min(1).max(64),
	outputLogicalOrigin: z.tuple([z.number().int(), z.number().int()]).optional(),
	physicalCaptureSize: Size2DSchema,
	scaleMilli: z.number().int().min(250).max(8_000).default(1_000),
	topologyVersion: SafeMonotonicCounterSchema,
	transformRot: TransformRotSchema.default(0),
});
export type OutputCoordinateFrame = z.infer<typeof OutputCoordinateFrameSchema>;

export const GROUNDING_SOURCES = [
	"atspi",
	"dom",
	"hotspot_template",
	"android_uiautomator",
	"grid_15x10",
	"cv_contour_experimental",
] as const;
export const GroundingSourceSchema = z.enum(GROUNDING_SOURCES);
export type GroundingSource = z.infer<typeof GroundingSourceSchema>;

export const RISK_TAGS = [
	"destructive_verb",
	"financial_commit",
	"external_send",
	"privilege_grant",
	"implicit_submit",
	"blind_surface",
] as const;
export const RiskTagSchema = z.enum(RISK_TAGS);
export type RiskTag = z.infer<typeof RiskTagSchema>;

export const CandidateIdSchema = z
	.string()
	.regex(/^e(?:00[1-9]|0[1-9][0-9]|1[0-9]{2}|2[0-3][0-9]|240)$/u, "CandidateId must be e001..e240");
export type CandidateId = z.infer<typeof CandidateIdSchema>;

export function formatCandidateId(index1Based: number): CandidateId {
	if (!Number.isInteger(index1Based) || index1Based < 1 || index1Based > MAX_CANDIDATE_ELEMENTS) {
		throw new RangeError(`Candidate index ${index1Based} out of 1..${MAX_CANDIDATE_ELEMENTS}`);
	}
	return `e${String(index1Based).padStart(3, "0")}`;
}

export const CandidateElementSchema = z.object({
	bbox10k: NormRect10kSchema,
	id: CandidateIdSchema,
	label: z.string().max(160),
	outputId: z.string().trim().min(1).max(64),
	patchDhash64: HexNonce64Schema,
	role: z.string().trim().min(1).max(64),
	semanticNodeUid: z.string().trim().min(1).max(160).optional(),
	source: GroundingSourceSchema,
	suspectRiskTags: z.array(RiskTagSchema).max(6).default([]),
});
export type CandidateElement = z.infer<typeof CandidateElementSchema>;

export const TextSlotKeySchema = z
	.string()
	.regex(/^[A-Za-z0-9_-]{1,32}$/u, "TextSlotKey must match /^[A-Za-z0-9_-]{1,32}$/");
export type TextSlotKey = z.infer<typeof TextSlotKeySchema>;

export function canonicalizeKeyToken(rawToken: string): string {
	const lowered = rawToken.trim().toLowerCase();
	switch (lowered) {
		case "alt_l":
		case "alt_r":
		case "altgr":
		case "altleft":
		case "altright":
		case "lalt":
		case "leftalt":
		case "ralt":
		case "rightalt":
			return "alt";
		case "bksp":
		case "bs":
			return "backspace";
		case "cmd":
		case "command":
		case "leftmeta":
		case "logo":
		case "lsuper":
		case "meta":
		case "metaleft":
		case "metaright":
		case "rightmeta":
		case "rsuper":
		case "super_l":
		case "super_r":
		case "win":
			return "super";
		case "control":
		case "control_l":
		case "control_r":
		case "controlleft":
		case "controlright":
		case "lctrl":
		case "leftctrl":
		case "rctrl":
		case "rightctrl":
			return "ctrl";
		case "del":
			return "delete";
		case "leftshift":
		case "lshift":
		case "rightshift":
		case "rshift":
		case "shift_l":
		case "shift_r":
		case "shiftleft":
		case "shiftright":
			return "shift";
		case "print":
		case "printscreen":
		case "prtsc":
			return "sysrq";
		case "ret":
		case "return":
			return "enter";
		default:
			return lowered;
	}
}

export function canonicalizeKeyChord(raw: string): string {
	const tokens = [
		...new Set(
			raw
				.split("+")
				.map((part) => canonicalizeKeyToken(part))
				.filter((tok) => tok.length > 0),
		),
	].toSorted();
	return tokens.join("+");
}

export function isForbiddenKeyChord(raw: string): boolean {
	const canonical = canonicalizeKeyChord(raw);
	if (canonical.length === 0) return true;
	const parts = canonical.split("+");
	if (parts.includes("sysrq")) return true;
	if (
		canonical === "alt+ctrl+delete" ||
		canonical === "alt+backspace+ctrl" ||
		canonical === "l+super"
	) {
		return true;
	}
	for (let fn = 1; fn <= 12; fn += 1) {
		if (canonical === `alt+ctrl+f${fn}`) return true;
	}
	return false;
}

export const SafeKeyChordSchema = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.refine((chord) => !isForbiddenKeyChord(chord), {
		message: "Forbidden high-risk system key chord rejected by Fast-Path contract",
	});

export const ActionStepSchema = z.discriminatedUnion("op", [
	z
		.object({
			button: z.enum(["left", "right", "middle", "double"]).default("left"),
			op: z.literal("click"),
			outputId: z.string().trim().min(1).max(64),
			point10k: NormPoint10kSchema.optional(),
			requireCasLock: z.boolean().default(true),
			targetId: CandidateIdSchema.optional(),
		})
		.refine((step) => step.targetId !== undefined || step.point10k !== undefined, {
			message: "click step requires targetId or point10k",
		}),
	z.object({
		clearFirst: z.boolean().default(false),
		method: z.enum(["auto", "clipboard", "keystroke"]).default("auto"),
		op: z.literal("type_slot"),
		outputId: z.string().trim().min(1).max(64),
		pasteChord: z.enum(["auto", "ctrl+v", "ctrl+shift+v"]).default("auto"),
		textSlotKey: TextSlotKeySchema,
	}),
	z.object({
		chord: SafeKeyChordSchema,
		op: z.literal("key"),
		outputId: z.string().trim().min(1).max(64),
	}),
	z.object({
		anchor10k: NormPoint10kSchema,
		dx10k: z.number().int().min(-10_000).max(10_000).default(0),
		dy10k: z.number().int().min(-10_000).max(10_000),
		op: z.literal("scroll"),
		outputId: z.string().trim().min(1).max(64),
	}),
	z.object({
		maxWaitMs: z.number().int().min(20).max(5_000).default(550),
		op: z.literal("wait_settled"),
		outputId: z.string().trim().min(1).max(64),
		quietDiffRatio: z.number().min(0.0001).max(0.25).default(0.0025),
		region10k: NormRect10kSchema.optional(),
	}),
]);
export type ActionStep = z.infer<typeof ActionStepSchema>;

const BoundedTextSlotsSchema = z
	.record(TextSlotKeySchema, z.string().max(2_048))
	.default({})
	.refine((slots) => Object.keys(slots).length <= MAX_TEXT_SLOTS_PER_SUBGOAL, {
		message: `textSlots exceeds hard cap of ${MAX_TEXT_SLOTS_PER_SUBGOAL}`,
	});

export const ActionChunkSchema = z.object({
	abortOnStagnation: z.boolean().default(true),
	expectedFocusWindowHash: z.string().trim().min(1).max(64),
	fence: DualFenceTokenSchema,
	outputFrame: OutputCoordinateFrameSchema,
	referenceFrameSeq: SafeMonotonicCounterSchema,
	resolvedCandidates: z.array(CandidateElementSchema).max(MAX_CANDIDATE_ELEMENTS).default([]),
	resolvedTextSlots: BoundedTextSlotsSchema,
	steps: z.array(ActionStepSchema).min(1).max(16),
});
export type ActionChunk = z.infer<typeof ActionChunkSchema>;

export const FastPathPolicySchema = z.object({
	allowImplicitSubmit: z.boolean().default(false),
	denseConfidenceThreshold: z.number().min(0.5).max(0.99).default(0.78),
	doneConfidenceThreshold: z.number().min(0.5).max(0.99).default(0.85),
	emaEscalationRateBreak: z.number().min(0.1).max(0.9).default(0.35),
	emaLatencyToMainLlmRatioBreak: z.number().min(0.1).max(1.0).default(0.4),
	fastApiTimeoutMs: z.number().int().min(250).max(10_000).default(1_500),
	keyEnterWhitelistApps: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
	maxFastStepsPerGoal: z.number().int().min(1).max(200).default(40),
	maxFastStepsPerSubGoal: z.number().int().min(1).max(32).default(12),
	minEstimatedDynamicStepsForFastPath: z.number().int().min(1).max(20).default(4),
	privacyFailClosed: z.boolean().default(true),
	screenRiskNoulThreshold: z.number().min(0.2).max(0.95).default(0.6),
	sparseConfidenceThreshold: z.number().min(0.4).max(0.99).default(0.68),
	stuckModalThreshold: z.number().min(0.4).max(0.99).default(0.75),
	targetedRiskBlockThreshold: z.number().min(0.1).max(0.9).default(0.3),
});
export type FastPathPolicy = z.infer<typeof FastPathPolicySchema>;

export const SubGoalSpecSchema = z.object({
	completionCriteria: z.string().trim().min(1).max(160),
	estimatedDynamicSteps: z.number().int().min(1).max(50),
	fence: DualFenceTokenSchema,
	goalRunId: z.string().trim().min(1).max(64),
	groundingOrder: z
		.array(GroundingSourceSchema)
		.nonempty()
		.default(["hotspot_template", "atspi", "dom", "android_uiautomator", "grid_15x10"]),
	objective: z.string().trim().min(1).max(120),
	outputId: z.string().trim().min(1).max(64),
	policy: FastPathPolicySchema.default(() => FastPathPolicySchema.parse({})),
	preApprovedRiskTags: z.array(RiskTagSchema).max(6).default([]),
	preflightChunk: ActionChunkSchema.optional(),
	subGoalId: z.string().trim().min(1).max(64),
	textSlots: BoundedTextSlotsSchema,
});
export type SubGoalSpec = z.infer<typeof SubGoalSpecSchema>;

export const InFlightActionCheckpointSchema = z.object({
	lastActionDigest: z.string().trim().min(1).max(160),
	lastActionOutcome: z.enum(["confirmed_settled", "aborted_pre_inject", "unknown_inflight"]),
	lastDispatchedSeq: SafeMonotonicCounterSchema,
	settled: z.boolean(),
});
export type InFlightActionCheckpoint = z.infer<typeof InFlightActionCheckpointSchema>;
