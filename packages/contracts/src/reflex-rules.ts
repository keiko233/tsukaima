import { z } from "zod";
import { REFLEX_POINTER_ID_MAX, REFLEX_POINTER_ID_MIN } from "./motor-timeline.ts";

/**
 * [LITERATURE-FIRST] Declarative Local Reflex Rule Contracts (ADR 0018).
 *
 * Grounded in AutoPILOT (arXiv:2611.28202v1) and OSGuard v2 (arXiv:2606.15034v2):
 * bounded declarative ROI rules with hysteresis, cooldown, maxFires, and
 * mandatory Global Dim/Overlay Veto to block blind taps onto pixel-only IAP/destructive modals.
 */

export const REFLEX_MAX_MICRO_STEPS = 3;
export const REFLEX_MAX_FIRES_CAP = 20;
export const REFLEX_MAX_TTL_MS = 120_000;
export const REFLEX_DEFAULT_MAX_BACKGROUND_DELTA = 0.25;
export const REFLEX_DEFAULT_MAX_GLOBAL_LUMA_DROP = 0.22;

export const ReflexRoiNormSchema = z
	.object({
		height: z.number().gt(0).max(1),
		width: z.number().gt(0).max(1),
		x: z.number().min(0).lt(1),
		y: z.number().min(0).lt(1),
	})
	.refine((r) => r.x + r.width <= 1.0001 && r.y + r.height <= 1.0001, {
		message: "Reflex ROI must stay within [0, 1] normalized canvas",
	});
export type ReflexRoiNorm = z.infer<typeof ReflexRoiNormSchema>;

export const ReflexTriggerMetricSchema = z.discriminatedUnion("metric", [
	z.object({
		comparator: z.enum(["gt", "gte", "lt", "lte"]),
		metric: z.literal("luma_mean"),
		threshold: z.number().min(0).max(255),
	}),
	z.object({
		maxDistance: z.number().min(0).max(442),
		metric: z.literal("rgb_distance"),
		targetRgb: z.tuple([
			z.number().int().min(0).max(255),
			z.number().int().min(0).max(255),
			z.number().int().min(0).max(255),
		]),
	}),
	z.object({
		comparator: z.enum(["gt", "gte"]),
		metric: z.literal("frame_delta"),
		thresholdRatio: z.number().gt(0).max(1),
	}),
]);
export type ReflexTriggerMetric = z.infer<typeof ReflexTriggerMetricSchema>;

export const ReflexActionStepSchema = z.discriminatedUnion("op", [
	z.object({
		delayAfterMs: z.number().int().min(0).max(1_000).default(0),
		op: z.literal("tap"),
		pointerId: z
			.number()
			.int()
			.min(REFLEX_POINTER_ID_MIN)
			.max(REFLEX_POINTER_ID_MAX)
			.default(REFLEX_POINTER_ID_MIN),
		xNorm: z.number().min(0).max(1),
		yNorm: z.number().min(0).max(1),
	}),
	z.object({
		delayAfterMs: z.number().int().min(0).max(1_000).default(0),
		holdMs: z.number().int().min(16).max(500).default(50),
		key: z.string().trim().min(1).max(32),
		op: z.literal("key_pulse"),
	}),
	z.object({
		op: z.literal("abort_and_wake_planner"),
		reason: z.string().trim().min(1).max(128),
	}),
]);
export type ReflexActionStep = z.infer<typeof ReflexActionStepSchema>;

export const ReflexChunkInteractionSchema = z.enum([
	"overlay_isolated_pointer",
	"preempt_and_abort_chunk",
	"suppress_keys",
]);
export type ReflexChunkInteraction = z.infer<typeof ReflexChunkInteractionSchema>;

export const ReflexRuleSchema = z.object({
	actions: z.array(ReflexActionStepSchema).min(1).max(REFLEX_MAX_MICRO_STEPS),
	allowFinancialOrDestructive: z.literal(false).default(false),
	baselineGlobalLuma: z.number().min(0).max(255).optional(),
	chunkInteraction: ReflexChunkInteractionSchema.default("overlay_isolated_pointer"),
	cooldownMs: z.number().int().min(50).max(30_000).default(400),
	epochId: z.number().int().min(0).default(0),
	hysteresisFrames: z.number().int().min(1).max(10).default(2),
	maxBackgroundDelta: z.number().gt(0).max(1).default(REFLEX_DEFAULT_MAX_BACKGROUND_DELTA),
	maxFires: z.number().int().min(1).max(REFLEX_MAX_FIRES_CAP).default(5),
	maxGlobalLumaDrop: z.number().gt(0).max(1).default(REFLEX_DEFAULT_MAX_GLOBAL_LUMA_DROP),
	priority: z.number().int().min(0).max(100).default(50),
	roi: ReflexRoiNormSchema,
	ruleId: z.string().trim().min(1).max(64),
	suppressKeys: z.array(z.string().trim().min(1).max(32)).max(4).optional(),
	trigger: ReflexTriggerMetricSchema,
	ttlMs: z.number().int().min(500).max(REFLEX_MAX_TTL_MS).default(30_000),
});
export type ReflexRule = z.infer<typeof ReflexRuleSchema>;
