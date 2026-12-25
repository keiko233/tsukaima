import { z } from "zod";

/**
 * [LITERATURE-FIRST] 4-Mode Surface Control State Machine Contracts (ADR 0018).
 *
 * Grounded in HybridCUA (2026), WeaveBench (arXiv:2606.09426v3),
 * HybridSpec-CUA (arXiv:2612.00870v1), and Game-TARS (arXiv:2510.23691).
 */

export const SURFACE_CONTROL_MODES = [
	"cli_batch",
	"gui_transactional",
	"realtime_canvas",
	"hybrid_exec_then_gui_reload",
] as const;

export const SurfaceControlModeSchema = z.enum(SURFACE_CONTROL_MODES);
export type SurfaceControlMode = z.infer<typeof SurfaceControlModeSchema>;

export const SURFACE_EXEC_DENIAL_CODES = [
	"EXEC_GATED_IN_REALTIME_CANVAS",
	"GUI_BYPASS_COMMAND_BLOCKED",
	"MODE_EXIT_HELD_INPUTS_ACTIVE",
	"MODE_EXIT_COOLDOWN_ACTIVE",
	"MODE_EXIT_EXEC_UNLOCK_REQUIRED",
] as const;

export const SurfaceExecDenialCodeSchema = z.enum(SURFACE_EXEC_DENIAL_CODES);
export type SurfaceExecDenialCode = z.infer<typeof SurfaceExecDenialCodeSchema>;

export const SurfaceModeTransitionRequestSchema = z.object({
	allowExecUnlock: z.boolean().default(false),
	foregroundAppChanged: z.boolean().default(false),
	fromMode: SurfaceControlModeSchema,
	heldInputCount: z.number().int().min(0).default(0),
	msSinceLastTransition: z.number().int().min(0).default(0),
	reason: z.string().trim().min(1).max(256),
	toMode: SurfaceControlModeSchema,
});
export type SurfaceModeTransitionRequest = z.infer<typeof SurfaceModeTransitionRequestSchema>;

export const SurfaceModeTransitionResultSchema = z.discriminatedUnion("allowed", [
	z.object({
		allowed: z.literal(true),
		mode: SurfaceControlModeSchema,
		reason: z.string().trim().min(1).max(256),
	}),
	z.object({
		allowed: z.literal(false),
		code: SurfaceExecDenialCodeSchema,
		mode: SurfaceControlModeSchema,
		reason: z.string().trim().min(1).max(256),
		recoveryHint: z.string().trim().min(1).max(256),
	}),
]);
export type SurfaceModeTransitionResult = z.infer<typeof SurfaceModeTransitionResultSchema>;

export const SurfaceExecGateDecisionSchema = z.discriminatedUnion("allowed", [
	z.object({
		allowed: z.literal(true),
		mode: SurfaceControlModeSchema,
	}),
	z.object({
		allowed: z.literal(false),
		code: SurfaceExecDenialCodeSchema,
		matchedPattern: z.string().max(128).optional(),
		mode: SurfaceControlModeSchema,
		reason: z.string().trim().min(1).max(256),
		recoveryHint: z.string().trim().min(1).max(256),
	}),
]);
export type SurfaceExecGateDecision = z.infer<typeof SurfaceExecGateDecisionSchema>;

export const SURFACE_MODE_EXIT_COOLDOWN_MS = 2_000;

export function isExecHardGatedMode(mode: SurfaceControlMode): boolean {
	return mode === "realtime_canvas";
}
