import { z } from "zod";
import {
	ROUTABLE_REFLEX_POINTER_ID_MAX,
	ROUTABLE_REFLEX_POINTER_ID_MIN,
	type RoutablePointerAction,
} from "./motor-timeline.ts";

export const REFLEX_POINTER_ID_MIN = ROUTABLE_REFLEX_POINTER_ID_MIN;
export const REFLEX_POINTER_ID_MAX = ROUTABLE_REFLEX_POINTER_ID_MAX;

export const NormalizedRoiSchema = z
	.object({
		height: z.number().gt(0).max(1),
		width: z.number().gt(0).max(1),
		x: z.number().min(0).max(1),
		y: z.number().min(0).max(1),
	})
	.superRefine((roi, ctx) => {
		if (roi.x + roi.width > 1 + 1e-6) {
			ctx.addIssue({
				code: "custom",
				message: "ROI x + width must not exceed 1.0",
				path: ["width"],
			});
		}
		if (roi.y + roi.height > 1 + 1e-6) {
			ctx.addIssue({
				code: "custom",
				message: "ROI y + height must not exceed 1.0",
				path: ["height"],
			});
		}
	});
export type NormalizedRoi = z.infer<typeof NormalizedRoiSchema>;

export const ReflexTriggerSchema = z.object({
	comparator: z.enum(["gte", "lte", "gt", "lt"]),
	metric: z.enum(["luma_mean", "chroma_saturation", "edge_energy", "roi_delta"]),
	threshold: z.number().finite(),
});
export type ReflexTrigger = z.infer<typeof ReflexTriggerSchema>;

export const ReflexTapActionSchema = z.object({
	op: z.literal("tap"),
	pointerId: z.number().int().min(REFLEX_POINTER_ID_MIN).max(REFLEX_POINTER_ID_MAX),
	xNorm: z.number().min(0).max(1),
	yNorm: z.number().min(0).max(1),
});
export type ReflexTapAction = z.infer<typeof ReflexTapActionSchema>;

export const ReflexActionSchema = z.discriminatedUnion("op", [
	ReflexTapActionSchema,
	z.object({
		durationMs: z.number().int().min(16).max(500).default(50),
		key: z.string().min(1).max(32),
		op: z.literal("key_pulse"),
	}),
]);
export type ReflexAction = z.infer<typeof ReflexActionSchema>;

/**
 * Converts a validated `ReflexTapAction` (`pointerId` in `200..215`) into a
 * discrete `[down, up]` `RoutablePointerAction` pair consumable by `AndroidTouchRouter`.
 */
export function reflexTapToPointerActions(
	action: ReflexTapAction,
): readonly [RoutablePointerAction, RoutablePointerAction] {
	return [
		{
			phase: "down",
			pointerId: action.pointerId,
			pressure: 1,
			xNorm: action.xNorm,
			yNorm: action.yNorm,
		},
		{
			phase: "up",
			pointerId: action.pointerId,
			pressure: 0,
			xNorm: action.xNorm,
			yNorm: action.yNorm,
		},
	];
}

export const GlobalDimOverlayVetoConfigSchema = z.object({
	clockSkewToleranceMs: z.number().int().min(0).max(250).default(25),
	enabled: z.boolean().default(true),
	maxBorderLumaDropRatio: z.number().min(0.05).max(0.95).default(0.35),
	sceneAbortDeltaThreshold: z.number().min(0.1).max(1).default(0.5),
	sceneAbortFrames: z.number().int().min(1).max(10).default(3),
});
export type GlobalDimOverlayVetoConfig = z.infer<typeof GlobalDimOverlayVetoConfigSchema>;

export const ReflexRuleSchema = z.object({
	actions: z.array(ReflexActionSchema).min(1).max(4),
	allowFinancialOrDestructive: z.literal(false).default(false),
	cooldownMs: z.number().int().min(33).max(10_000).default(250),
	hysteresisFrames: z.number().int().min(1).max(10).default(2),
	maxFrameAgeMs: z.number().int().min(33).max(1_000).default(250),
	planeId: z.string().min(1),
	roi: NormalizedRoiSchema,
	ruleId: z.string().min(1),
	surfaceEpoch: z.string().min(1),
	trigger: ReflexTriggerSchema,
});
export type ReflexRule = z.infer<typeof ReflexRuleSchema>;
