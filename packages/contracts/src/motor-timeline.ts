import { z } from "zod";
import { CoordLedgerEpochSchema, SafePositiveIntSchema, SafeUintSchema } from "./coord-ledger.ts";

export const CHUNK_POINTER_ID_MIN = 100;
export const CHUNK_POINTER_ID_MAX = 115;
export const ROUTABLE_REFLEX_POINTER_ID_MIN = 200;
export const ROUTABLE_REFLEX_POINTER_ID_MAX = 215;
export const MOTOR_CHUNK_MAX_DURATION_MS = 2_000;
export const MOTOR_CHUNK_MAX_KEYS_DOWN = 8;

export function isRoutablePointerId(pointerId: number): boolean {
	if (!Number.isInteger(pointerId)) return false;
	return (
		(pointerId >= CHUNK_POINTER_ID_MIN && pointerId <= CHUNK_POINTER_ID_MAX) ||
		(pointerId >= ROUTABLE_REFLEX_POINTER_ID_MIN && pointerId <= ROUTABLE_REFLEX_POINTER_ID_MAX)
	);
}

export const SocdPolicySchema = z.enum(["last_input_wins", "neutral", "first_input_wins"]);
export type SocdPolicy = z.infer<typeof SocdPolicySchema>;

export const MotorChunkMergeModeSchema = z.enum(["cut_at_seq"]);
export type MotorChunkMergeMode = z.infer<typeof MotorChunkMergeModeSchema>;

export const PointerPhaseSchema = z.enum(["down", "move", "up", "cancel"]);
export type PointerPhase = z.infer<typeof PointerPhaseSchema>;

export const MotorPointerActionSchema = z.object({
	phase: PointerPhaseSchema,
	pointerId: z.number().int().min(CHUNK_POINTER_ID_MIN).max(CHUNK_POINTER_ID_MAX),
	pressure: z.number().min(0).max(1).default(1),
	xNorm: z.number().min(0).max(1),
	yNorm: z.number().min(0).max(1),
});
export type MotorPointerAction = z.infer<typeof MotorPointerActionSchema>;

/**
 * Transport-layer pointer envelope accepting both partitioned pools:
 * motor timeline pointers (`100..115`) and reflex taps (`200..215`).
 */
export const RoutablePointerActionSchema = z.object({
	phase: PointerPhaseSchema,
	pointerId: z
		.number()
		.int()
		.refine(isRoutablePointerId, "pointerId must belong to motor (100..115) or reflex (200..215)"),
	pressure: z.number().min(0).max(1).default(1),
	xNorm: z.number().min(0).max(1),
	yNorm: z.number().min(0).max(1),
});
export type RoutablePointerAction = z.infer<typeof RoutablePointerActionSchema>;

export const RelativeMouseDeltaSchema = z.object({
	dx: z.number().int().min(-4_096).max(4_096),
	dy: z.number().int().min(-4_096).max(4_096),
	wheel: z.number().int().min(-120).max(120).default(0),
});
export type RelativeMouseDelta = z.infer<typeof RelativeMouseDeltaSchema>;

export const MotorTimelineSliceSchema = z.object({
	dtOffsetMs: z.number().int().nonnegative().max(MOTOR_CHUNK_MAX_DURATION_MS),
	keysDown: z.array(z.string().min(1).max(32)).max(MOTOR_CHUNK_MAX_KEYS_DOWN).default([]),
	mouseButtons: z.number().int().min(0).max(31).default(0),
	mouseRel: RelativeMouseDeltaSchema.optional(),
	pointers: z.array(MotorPointerActionSchema).max(10).default([]),
});
export type MotorTimelineSlice = z.infer<typeof MotorTimelineSliceSchema>;

export const MotorTimelineChunkSchema = z
	.object({
		chunkId: z.string().min(1),
		epoch: CoordLedgerEpochSchema,
		mergeMode: MotorChunkMergeModeSchema.default("cut_at_seq"),
		obsMonoMs: SafeUintSchema,
		planeId: z.string().min(1),
		seq: SafePositiveIntSchema,
		sliceMs: z.number().int().min(16).max(100).default(33),
		slices: z.array(MotorTimelineSliceSchema).min(1).max(120),
		socdPolicy: SocdPolicySchema.default("last_input_wins"),
		surfaceEpoch: z.string().min(1),
	})
	.superRefine((chunk, ctx) => {
		let prevOffset = -1;
		for (let i = 0; i < chunk.slices.length; i += 1) {
			const slice = chunk.slices[i]!;
			if (slice.dtOffsetMs < prevOffset) {
				ctx.addIssue({
					code: "custom",
					message: `Slice ${i} dtOffsetMs (${slice.dtOffsetMs}) must be monotonically non-decreasing`,
					path: ["slices", i, "dtOffsetMs"],
				});
			}
			prevOffset = slice.dtOffsetMs;
		}
		const totalDuration = prevOffset + chunk.sliceMs;
		if (totalDuration > MOTOR_CHUNK_MAX_DURATION_MS) {
			ctx.addIssue({
				code: "custom",
				message: `Motor chunk total duration (${totalDuration}ms) exceeds ${MOTOR_CHUNK_MAX_DURATION_MS}ms cap`,
				path: ["slices"],
			});
		}
	});
export type MotorTimelineChunk = z.infer<typeof MotorTimelineChunkSchema>;
