import { z } from "zod";
import { SafeKeyChordSchema, TextSlotKeySchema } from "./fast-path-contracts.ts";

export const FAST_ACTUATOR_OPS = [
	"tap",
	"double_tap",
	"right_click",
	"scroll",
	"key",
	"type_slot",
	"wait",
	"done",
	"stuck",
	"escalate",
] as const;

export const FastActuatorOpSchema = z.enum(FAST_ACTUATOR_OPS);
export type FastActuatorOp = z.infer<typeof FastActuatorOpSchema>;

export const FAST_ACTUATOR_DEFAULT_WAIT_MS = 350;

/**
 * Strict compact micro-JSON verdict emitted by the zero-thinking direct-coordinate
 * Fast-Actuator lane (FlashCUA / QwenDive / MiniSkydive) on 0-candidate surfaces.
 * Coordinates use `[0, 1000]` normalized viewport space.
 */
export const FastActuatorVerdictSchema = z
	.object({
		chord: SafeKeyChordSchema.optional(),
		conf: z.number().min(0).max(1),
		dx: z.number().min(-1_000).max(1_000).optional(),
		dy: z.number().min(-1_000).max(1_000).optional(),
		ms: z.number().int().min(50).max(2_000).optional(),
		op: FastActuatorOpSchema,
		risk: z.number().min(0).max(1).default(0),
		slot: TextSlotKeySchema.optional(),
		x: z.number().min(0).max(1_000).optional(),
		y: z.number().min(0).max(1_000).optional(),
	})
	.strict()
	.superRefine((verdict, ctx) => {
		if (verdict.op === "tap" || verdict.op === "double_tap" || verdict.op === "right_click") {
			if (verdict.x === undefined) {
				ctx.addIssue({
					code: "custom",
					message: `x coordinate is required for op="${verdict.op}"`,
					path: ["x"],
				});
			}
			if (verdict.y === undefined) {
				ctx.addIssue({
					code: "custom",
					message: `y coordinate is required for op="${verdict.op}"`,
					path: ["y"],
				});
			}
		}
		if (verdict.op === "scroll") {
			const dx = verdict.dx ?? 0;
			const dy = verdict.dy ?? 0;
			if (dx === 0 && dy === 0) {
				ctx.addIssue({
					code: "custom",
					message: 'scroll verdict requires non-zero "dx" or "dy"',
					path: ["dy"],
				});
			}
		}
		if (verdict.op === "key" && verdict.chord === undefined) {
			ctx.addIssue({
				code: "custom",
				message: 'chord is required for op="key"',
				path: ["chord"],
			});
		}
		if (verdict.op === "type_slot" && verdict.slot === undefined) {
			ctx.addIssue({
				code: "custom",
				message: 'slot is required for op="type_slot"',
				path: ["slot"],
			});
		}
	});

export type FastActuatorVerdict = z.infer<typeof FastActuatorVerdictSchema>;
