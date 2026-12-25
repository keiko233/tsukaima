/**
 * Computer Use 2.0 contracts: cloud precision grounding, adaptive UI quiescence,
 * incremental A11y diff, post-action verification, and cross-step taint safety.
 *
 * Literature Basis:
 * - Gemini Computer Use (`https://aistudio.google.com/docs/computer-use`): [0, 999] grounding + safety_decision.
 * - DiMo-GUI (arXiv:2507.00008) & ScreenSeekeR (arXiv:2504.07981): 2-stage coarse-to-fine ROI zoom.
 * - BacktrackAgent (arXiv:2505.20660) & StepJack (arXiv:2608.06477): post-action verification & cross-step taint.
 */
import { z } from "zod";
import { normalizedBoundsSchema, normalizedCoordSchema } from "./device-control.ts";

export const uiQuiescenceConfigSchema = z.object({
	enabled: z.boolean().default(true),
	frameDiffThresholdRatio: z.number().min(0.0001).max(0.25).default(0.0025),
	maxWaitMs: z.number().int().min(100).max(10_000).default(2_500),
	pollIntervalMs: z.number().int().min(40).max(500).default(80),
	requiredStableSamples: z.number().int().min(1).max(5).default(2),
});
export type UiQuiescenceConfig = z.infer<typeof uiQuiescenceConfigSchema>;

export const uiTreeDiffSchema = z.object({
	added: z.array(z.string().max(200)).max(40),
	changed: z.array(z.string().max(200)).max(40),
	removed: z.array(z.string().max(200)).max(40),
	truncated: z.boolean().default(false),
	unchangedCount: z.number().int().nonnegative(),
});
export type UiTreeDiff = z.infer<typeof uiTreeDiffSchema>;

export const groundingProviderSchema = z.enum(["gemini_computer_use", "vlm_roi_zoom"]);
export type GroundingProvider = z.infer<typeof groundingProviderSchema>;

export const geminiSafetyDecisionSchema = z.enum(["regular", "require_confirmation", "blocked"]);
export type GeminiSafetyDecision = z.infer<typeof geminiSafetyDecisionSchema>;

export const groundAndActActionSchema = z.enum([
	"click",
	"double_click",
	"right_click",
	"hover",
	"tap",
	"long_press",
]);
export type GroundAndActAction = z.infer<typeof groundAndActActionSchema>;

export const groundAndActCoarseHintSchema = z.union([
	normalizedBoundsSchema,
	z.object({
		x: normalizedCoordSchema,
		y: normalizedCoordSchema,
	}),
]);
export type GroundAndActCoarseHint = z.infer<typeof groundAndActCoarseHintSchema>;

export const groundAndActRequestSchema = z.object({
	action: groundAndActActionSchema.default("click"),
	coarseHint: groundAndActCoarseHintSchema.optional(),
	includeA11yDiff: z.boolean().default(true),
	minConfidence: z.number().min(0.1).max(0.99).default(0.65),
	observeAfter: z.boolean().default(true),
	quiescence: uiQuiescenceConfigSchema.optional(),
	targetDescription: z.string().trim().min(1).max(512),
	targetId: z.string().trim().min(1).max(128),
	yieldOnHumanInput: z.boolean().default(true),
});
export type GroundAndActRequest = z.infer<typeof groundAndActRequestSchema>;

export const groundAndActResultSchema = z.object({
	a11yDiff: uiTreeDiffSchema.optional(),
	confidence: z.number().min(0).max(1).optional(),
	error: z.string().max(256).optional(),
	ok: z.boolean(),
	provider: groundingProviderSchema.optional(),
	quiescenceElapsedMs: z.number().int().nonnegative().optional(),
	resolvedPoint1k: z
		.object({
			x: normalizedCoordSchema,
			y: normalizedCoordSchema,
		})
		.optional(),
	roiUsed: normalizedBoundsSchema.optional(),
	safetyDecision: geminiSafetyDecisionSchema.optional(),
	settled: z.boolean().optional(),
	targetId: z.string().trim().min(1).max(128),
});
export type GroundAndActResult = z.infer<typeof groundAndActResultSchema>;

export const postActionVerdictSchema = z.enum([
	"verified_progress",
	"no_visual_effect",
	"unexpected_transition",
	"occluded",
]);
export type PostActionVerdict = z.infer<typeof postActionVerdictSchema>;

export const postActionVerificationSchema = z.object({
	a11yChanged: z.boolean(),
	globalHammingDistance: z.number().int().min(0).max(64),
	roiDiffRatio: z.number().min(0).max(1),
	roiUsed: normalizedBoundsSchema.optional(),
	verdict: postActionVerdictSchema,
});
export type PostActionVerification = z.infer<typeof postActionVerificationSchema>;

export const untrustedScreenSourceSchema = z.enum([
	"ocr_text",
	"web_view",
	"notification",
	"external_clipboard",
	"a11y_untrusted",
]);
export type UntrustedScreenSource = z.infer<typeof untrustedScreenSourceSchema>;

export const crossStepTaintIntegritySchema = z.enum([
	"trusted_owner",
	"verified_system",
	"untrusted_peer",
	"untrusted_media_ocr_audio",
	"untrusted_external",
]);
export type CrossStepTaintIntegrity = z.infer<typeof crossStepTaintIntegritySchema>;

export const crossStepTaintContextSchema = z.object({
	lastUntrustedAppId: z.string().max(160).optional(),
	minIntegrity: crossStepTaintIntegritySchema,
	stepCountSinceTaint: z.number().int().nonnegative().default(0),
	taintedSources: z.array(untrustedScreenSourceSchema).max(16).default([]),
	untrustedScreenSeen: z.boolean(),
});
export type CrossStepTaintContext = z.infer<typeof crossStepTaintContextSchema>;
