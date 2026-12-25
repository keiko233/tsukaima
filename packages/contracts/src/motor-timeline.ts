import { z } from "zod";
import { SafeMonotonicCounterSchema, TransformRotSchema } from "./fast-path-contracts.ts";

/**
 * [LITERATURE-FIRST] 30 Hz Motor Timeline & Continuous Input Contracts (ADR 0018).
 *
 * Grounded in Lumine (arXiv:2511.08892), Real-Time Chunking (arXiv:2506.07339),
 * AutoPILOT (arXiv:2611.28202v1), and scrcpy multi-touch pointer lifecycle (#6669).
 */

export const MOTOR_SLICE_DEFAULT_MS = 33;
export const MOTOR_CHUNK_MAX_DURATION_MS = 2_000;
export const MOTOR_CHUNK_MAX_SLICES = 120;
export const MOTOR_MAX_SIMULTANEOUS_KEYS = 8;
export const MOTOR_MAX_REL_DELTA = 4_096;
export const MOTOR_DEFAULT_HEARTBEAT_TTL_MS = 1_500;
export const MOTOR_HARD_HEARTBEAT_TTL_MS = 2_000;
export const MOTOR_DEFAULT_MAX_HOLD_MS = 10_000;

/** Partitioned Android/touch pointer ID pools preventing reflex-vs-drag collisions. */
export const CHUNK_POINTER_ID_MIN = 100;
export const CHUNK_POINTER_ID_MAX = 115;
export const REFLEX_POINTER_ID_MIN = 200;
export const REFLEX_POINTER_ID_MAX = 215;

export const SocdPolicySchema = z.enum(["last_input_wins", "neutral", "reject"]);
export type SocdPolicy = z.infer<typeof SocdPolicySchema>;

export const MotorChunkMergeModeSchema = z.enum([
	"replace",
	"cut_at_seq",
	"blend_absolute_only",
]);
export type MotorChunkMergeMode = z.infer<typeof MotorChunkMergeModeSchema>;

export const MotorDisplayEpochSchema = z.object({
	contentRect: z.tuple([
		z.number().int().min(0),
		z.number().int().min(0),
		z.number().int().min(1),
		z.number().int().min(1),
	]),
	displayId: z.number().int().min(0).default(0),
	logicalHeight: z.number().int().min(1).max(32_768),
	logicalWidth: z.number().int().min(1).max(32_768),
	rotation: TransformRotSchema.default(0),
	videoHeight: z.number().int().min(1).max(32_768),
	videoWidth: z.number().int().min(1).max(32_768),
});
export type MotorDisplayEpoch = z.infer<typeof MotorDisplayEpochSchema>;

export const MotorRelativeMouseSchema = z.object({
	dx: z.number().int().min(-MOTOR_MAX_REL_DELTA).max(MOTOR_MAX_REL_DELTA),
	dy: z.number().int().min(-MOTOR_MAX_REL_DELTA).max(MOTOR_MAX_REL_DELTA),
	wheelX: z.number().int().min(-120).max(120).optional(),
	wheelY: z.number().int().min(-120).max(120).optional(),
});
export type MotorRelativeMouse = z.infer<typeof MotorRelativeMouseSchema>;

export const MotorTouchPointerSchema = z.object({
	phase: z.enum(["down", "move", "up", "cancel"]),
	pointerId: z.number().int().min(0).max(255),
	pressure: z.number().min(0).max(1).default(1),
	xNorm: z.number().min(0).max(1),
	yNorm: z.number().min(0).max(1),
});
export type MotorTouchPointer = z.infer<typeof MotorTouchPointerSchema>;

export const MotorTimelineSliceSchema = z.object({
	dtOffsetMs: z.number().int().min(0).max(MOTOR_CHUNK_MAX_DURATION_MS),
	keysDown: z
		.array(z.string().trim().min(1).max(32))
		.max(MOTOR_MAX_SIMULTANEOUS_KEYS)
		.default([]),
	mouseButtons: z.number().int().min(0).max(31).default(0),
	mouseRel: MotorRelativeMouseSchema.optional(),
	pointers: z.array(MotorTouchPointerSchema).max(10).optional(),
});
export type MotorTimelineSlice = z.infer<typeof MotorTimelineSliceSchema>;

export const MotorTimelineChunkSchema = z
	.object({
		chunkId: z.string().trim().min(1).max(64),
		epoch: MotorDisplayEpochSchema,
		expectedAppPackage: z.string().trim().min(1).max(256).optional(),
		expectedWindowId: z.string().trim().min(1).max(128).optional(),
		hardTtlMs: z
			.number()
			.int()
			.min(100)
			.max(MOTOR_HARD_HEARTBEAT_TTL_MS)
			.default(MOTOR_DEFAULT_HEARTBEAT_TTL_MS),
		maxAgeMs: z.number().int().min(50).max(10_000).default(800),
		mergeMode: MotorChunkMergeModeSchema.default("cut_at_seq"),
		obsMonoMs: SafeMonotonicCounterSchema,
		seq: SafeMonotonicCounterSchema,
		sliceMs: z.union([z.literal(16), z.literal(33)]).default(MOTOR_SLICE_DEFAULT_MS),
		slices: z.array(MotorTimelineSliceSchema).min(1).max(MOTOR_CHUNK_MAX_SLICES),
		socdPolicy: SocdPolicySchema.default("last_input_wins"),
	})
	.superRefine((chunk, ctx) => {
		const lastSlice = chunk.slices[chunk.slices.length - 1];
		const totalDurationMs =
			lastSlice === undefined ? 0 : lastSlice.dtOffsetMs + chunk.sliceMs;
		if (totalDurationMs > MOTOR_CHUNK_MAX_DURATION_MS) {
			ctx.addIssue({
				code: "custom",
				message: `MotorTimelineChunk duration ${totalDurationMs}ms exceeds ${MOTOR_CHUNK_MAX_DURATION_MS}ms cap`,
				path: ["slices"],
			});
		}
		for (let i = 1; i < chunk.slices.length; i += 1) {
			const prev = chunk.slices[i - 1];
			const curr = chunk.slices[i];
			if (prev !== undefined && curr !== undefined && curr.dtOffsetMs < prev.dtOffsetMs) {
				ctx.addIssue({
					code: "custom",
					message: "MotorTimelineChunk slices must have non-decreasing dtOffsetMs",
					path: ["slices", i, "dtOffsetMs"],
				});
				break;
			}
		}
	});
export type MotorTimelineChunk = z.infer<typeof MotorTimelineChunkSchema>;

export const MotorTimelineAbortReasonSchema = z.enum([
	"ABORTED_STALE_OBSERVATION",
	"ABORTED_EPOCH_MISMATCH",
	"ABORTED_FOCUS_LOST",
	"ABORTED_FORBIDDEN_CHORD",
	"ABORTED_OPPOSING_CHORD",
	"ABORTED_LEASE_EXPIRED",
	"ABORTED_HUMAN_PREEMPT",
	"ABORTED_OUT_OF_ORDER_SEQ",
]);
export type MotorTimelineAbortReason = z.infer<typeof MotorTimelineAbortReasonSchema>;
