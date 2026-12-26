import { z } from "zod";
import { SafeUintSchema } from "./coord-ledger.ts";

export const SURFACE_CONTROL_MODES = [
	"cli_batch",
	"hybrid_work",
	"gui_interactive",
	"realtime_canvas",
] as const;

export const SurfaceControlModeSchema = z.enum(SURFACE_CONTROL_MODES);
export type SurfaceControlMode = z.infer<typeof SurfaceControlModeSchema>;

export const SURFACE_CONTROL_MODE_RANK: Record<SurfaceControlMode, number> = {
	cli_batch: 0,
	hybrid_work: 1,
	gui_interactive: 2,
	realtime_canvas: 3,
};

export function compareSurfaceModes(a: SurfaceControlMode, b: SurfaceControlMode): number {
	return SURFACE_CONTROL_MODE_RANK[a] - SURFACE_CONTROL_MODE_RANK[b];
}

export function maxSurfaceMode(...modes: readonly SurfaceControlMode[]): SurfaceControlMode {
	let best: SurfaceControlMode = "cli_batch";
	for (const mode of modes) {
		if (SURFACE_CONTROL_MODE_RANK[mode] > SURFACE_CONTROL_MODE_RANK[best]) {
			best = mode;
		}
	}
	return best;
}

export function isExecHardGatedMode(mode: SurfaceControlMode): boolean {
	return mode === "realtime_canvas";
}

export const SurfaceModeSourceSchema = z.enum([
	"declared",
	"telemetry",
	"capability_escalation",
	"latched_epoch",
	"epoch_transition",
	"signed_downgrade",
	"unbound_fail_closed",
]);
export type SurfaceModeSource = z.infer<typeof SurfaceModeSourceSchema>;

export const AndroidAppCategorySchema = z.enum([
	"undefined",
	"game",
	"audio",
	"video",
	"image",
	"social",
	"news",
	"maps",
	"productivity",
	"accessibility",
]);
export type AndroidAppCategory = z.infer<typeof AndroidAppCategorySchema>;

export const AudioUsageKindSchema = z.enum(["none", "media", "game", "voice", "mixed"]);
export type AudioUsageKind = z.infer<typeof AudioUsageKindSchema>;

/**
 * Application-agnostic OS and runtime telemetry snapshot.
 * Never carries application names, package lists, or natural-language objective strings.
 */
export const SurfaceTelemetrySnapshotSchema = z.object({
	a11yInteractiveNodeCount: SafeUintSchema,
	androidAppCategory: AndroidAppCategorySchema.default("undefined"),
	audioUsage: AudioUsageKindSchema.default("none"),
	baselineFrameDeltaRatio: z.number().min(0).max(1).default(0),
	deltaA11yNodesAfterInput: SafeUintSchema.default(0),
	foregroundOwnsPty: z.boolean().default(false),
	frameDeltaRatio: z.number().min(0).max(1).default(0),
	hasPointerLock: z.boolean().default(false),
	hasRawGraphicsSurface: z.boolean().default(false),
	inputTriggeredVisualDelta: z.boolean().default(false),
	isFullscreen: z.boolean().default(false),
	isImmersiveSticky: z.boolean().default(false),
	opaqueSurfaceCoverageRatio: z.number().min(0).max(1).default(0),
	osKind: z.enum(["linux", "android", "waydroid_guest"]),
	planeId: z.string().min(1),
	postInputFrameDeltaRatio: z.number().min(0).max(1).default(0),
	surfaceEpoch: z.string().min(1),
	timestampMonoMs: SafeUintSchema,
});
export type SurfaceTelemetrySnapshot = z.infer<typeof SurfaceTelemetrySnapshotSchema>;

export const SignedDowngradeTokenSchema = z
	.object({
		expiresAtMonoMs: SafeUintSchema,
		issuedAtMonoMs: SafeUintSchema.default(0),
		issuedBy: z.enum(["human_operator", "harness_policy"]),
		nonce: z.string().min(16).max(128),
		planeId: z.string().min(1),
		signatureHex: z.string().regex(/^[0-9a-f]{32,128}$/),
		surfaceEpoch: z.string().min(1),
		targetMode: SurfaceControlModeSchema,
	})
	.superRefine((tok, ctx) => {
		if (tok.issuedAtMonoMs > tok.expiresAtMonoMs) {
			ctx.addIssue({
				code: "custom",
				message: "issuedAtMonoMs must not exceed expiresAtMonoMs",
				path: ["issuedAtMonoMs"],
			});
		}
	});
export type SignedDowngradeToken = z.infer<typeof SignedDowngradeTokenSchema>;

export const SurfaceModeStateSchema = z.object({
	effectiveMode: SurfaceControlModeSchema,
	latchedEpochMode: SurfaceControlModeSchema,
	modeSource: SurfaceModeSourceSchema,
	planeId: z.string().min(1),
	surfaceEpoch: z.string().min(1),
	telemetryMode: SurfaceControlModeSchema,
	updatedAtMonoMs: SafeUintSchema,
	vetoedByNegativeSignal: z.boolean().default(false),
});
export type SurfaceModeState = z.infer<typeof SurfaceModeStateSchema>;

export const SurfaceModeTransitionRecordSchema = z.object({
	fromMode: SurfaceControlModeSchema,
	heldInputCount: SafeUintSchema.default(0),
	modeSource: SurfaceModeSourceSchema,
	planeId: z.string().min(1),
	reason: z.string().min(1),
	surfaceEpoch: z.string().min(1),
	toMode: SurfaceControlModeSchema,
});
export type SurfaceModeTransitionRecord = z.infer<typeof SurfaceModeTransitionRecordSchema>;
