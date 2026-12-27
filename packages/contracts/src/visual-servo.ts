/**
 * Computer Use 4.0 contracts: closed-loop visual-servoed split-drag for dynamic
 * camera perspective tilt, pan, zoom, and elevated-tile parallax.
 *
 * Literature Basis:
 * - Chaumette & Hutchinson, "Visual Servo Control, Part I: Basic Approaches" (IEEE RAM, 2006):
 *   closed-loop image-based visual servoing corrects effector targets from live feedback.
 * - DeTone et al., "Deep Image Homography Estimation" (arXiv:1606.03798):
 *   8-DOF planar homography parameterization for perspective viewport displacement.
 * - VideoGameBench (arXiv:2505.18134): dynamic interactive canvases invalidate static
 *   pre-action coordinates once a drag gesture triggers camera or overlay shifts.
 */
import { z } from "zod";
import { normalizedCoordSchema } from "./device-control.ts";

export const normalizedPoint1kSchema = z.object({
	x: normalizedCoordSchema,
	y: normalizedCoordSchema,
});
export type NormalizedPoint1k = z.infer<typeof normalizedPoint1kSchema>;

export const visualServoHudBandsSchema = z.object({
	bottomRatio: z.number().min(0).max(0.45).default(0.22),
	topRatio: z.number().min(0).max(0.4).default(0.1),
});
export type VisualServoHudBands = z.infer<typeof visualServoHudBandsSchema>;

export const visualServoPostDropFlickSchema = z
	.object({
		durationMs: z.number().int().min(40).max(1_500).default(140),
		dx: z.number().min(-600).max(600),
		dy: z.number().min(-600).max(600),
		settleMs: z.number().int().min(0).max(1_500).default(110),
	})
	.refine(
		(v) => Math.hypot(v.dx, v.dy) >= 15,
		"postDropFlick displacement magnitude must be >= 15 in [0, 1000] space",
	);
export type VisualServoPostDropFlick = z.infer<typeof visualServoPostDropFlickSchema>;

export const visualServoTiltQuiescenceSchema = z.object({
	frameDiffThresholdRatio: z.number().min(0.0005).max(0.2).default(0.008),
	maxWaitMs: z.number().int().min(80).max(3_000).default(480),
	minDelayMs: z.number().int().min(0).max(1_000).default(65),
	pollIntervalMs: z.number().int().min(30).max(400).default(70),
	requiredStableSamples: z.number().int().min(1).max(4).default(2),
});
export type VisualServoTiltQuiescence = z.infer<typeof visualServoTiltQuiescenceSchema>;

export const visualServoDragRequestSchema = z.object({
	engageMoveDelta: z
		.object({
			dx: z.number().min(-300).max(300),
			dy: z.number().min(-300).max(300),
		})
		.optional(),
	excludeHudBands: visualServoHudBandsSchema.optional(),
	holdBeforeReleaseMs: z.number().int().min(0).max(2_000).default(90),
	inputKind: z.enum(["touch", "pointer"]).optional(),
	minConfidence: z.number().min(0.2).max(0.98).default(0.52),
	moveDurationMs: z.number().int().min(20).max(2_000).default(110),
	observeAfter: z.boolean().default(true),
	postDropFlick: visualServoPostDropFlickSchema.optional(),
	searchRadius1k: z.number().int().min(15).max(220).default(70),
	start: normalizedPoint1kSchema,
	targetBeforeTilt: normalizedPoint1kSchema,
	targetId: z.string().trim().min(1).max(128),
	tiltQuiescence: visualServoTiltQuiescenceSchema.optional(),
	yieldOnHumanInput: z.boolean().default(true),
});
export type VisualServoDragRequest = z.infer<typeof visualServoDragRequestSchema>;

export const visualServoDragResultSchema = z.object({
	confidence: z.number().min(0).max(1).optional(),
	correctedTarget1k: normalizedPoint1kSchema.optional(),
	error: z.string().max(256).optional(),
	homographyPredicted1k: normalizedPoint1kSchema.optional(),
	inlierCount: z.number().int().nonnegative().optional(),
	ok: z.boolean(),
	postDropFlickApplied: z.boolean().optional(),
	releasedSafelyAtStart: z.boolean().optional(),
	servoComputeMs: z.number().nonnegative().optional(),
	shiftVector1k: z
		.object({
			dx: z.number(),
			dy: z.number(),
		})
		.optional(),
	targetBeforeTilt: normalizedPoint1kSchema,
	targetId: z.string().trim().min(1).max(128),
	tiltElapsedMs: z.number().int().nonnegative().optional(),
	tiltSettled: z.boolean().optional(),
	znccScore: z.number().min(-1).max(1).optional(),
});
export type VisualServoDragResult = z.infer<typeof visualServoDragResultSchema>;
