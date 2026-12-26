import { z } from "zod";

export const SafeUintSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const SafePositiveIntSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const DisplayRotationSchema = z.union([
	z.literal(0),
	z.literal(90),
	z.literal(180),
	z.literal(270),
]);
export type DisplayRotation = z.infer<typeof DisplayRotationSchema>;

export interface NormalizedPoint2D {
	readonly x: number;
	readonly y: number;
}

export function clampUnitInterval(value: number): number {
	if (!Number.isFinite(value) || value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

/**
 * Forward rotation from capture normalized unit space [0, 1]^2 into oriented
 * output unit space [0, 1]^2 (matches Rust `coords::rotate_norm_forward`).
 */
export function rotateNormalizedPoint(
	xNorm: number,
	yNorm: number,
	rotation: DisplayRotation,
): NormalizedPoint2D {
	const x = clampUnitInterval(xNorm);
	const y = clampUnitInterval(yNorm);
	switch (rotation) {
		case 0:
			return { x, y };
		case 90:
			return { x: 1 - y, y: x };
		case 180:
			return { x: 1 - x, y: 1 - y };
		case 270:
			return { x: y, y: 1 - x };
	}
}

/**
 * Inverse rotation from oriented output unit space [0, 1]^2 back into
 * capture normalized unit space [0, 1]^2 (matches Rust `coords::rotate_norm_inverse`).
 */
export function unrotateNormalizedPoint(
	xRot: number,
	yRot: number,
	rotation: DisplayRotation,
): NormalizedPoint2D {
	const inverse: DisplayRotation = rotation === 90 ? 270 : rotation === 270 ? 90 : rotation;
	return rotateNormalizedPoint(xRot, yRot, inverse);
}

export const ContentRectSchema = z
	.tuple([SafeUintSchema, SafeUintSchema, SafePositiveIntSchema, SafePositiveIntSchema])
	.describe("[x, y, width, height] in video frame pixels");
export type ContentRect = z.infer<typeof ContentRectSchema>;

/**
 * Four-space coordinate ledger epoch linking normalized [0,1]^2 coordinates,
 * captured video space, compositor logical space, and physical device space.
 */
export const CoordLedgerEpochSchema = z
	.object({
		contentRect: ContentRectSchema,
		deviceHeight: SafePositiveIntSchema.optional(),
		deviceWidth: SafePositiveIntSchema.optional(),
		displayId: SafeUintSchema.default(0),
		logicalHeight: SafePositiveIntSchema,
		logicalWidth: SafePositiveIntSchema,
		rotation: DisplayRotationSchema.default(0),
		scaleFactor: z.number().min(0.5).max(4).default(1),
		videoHeight: SafePositiveIntSchema,
		videoWidth: SafePositiveIntSchema,
	})
	.superRefine((epoch, ctx) => {
		const [rx, ry, rw, rh] = epoch.contentRect;
		if (rx + rw > epoch.videoWidth) {
			ctx.addIssue({
				code: "custom",
				message: "contentRect x + width exceeds videoWidth",
				path: ["contentRect"],
			});
		}
		if (ry + rh > epoch.videoHeight) {
			ctx.addIssue({
				code: "custom",
				message: "contentRect y + height exceeds videoHeight",
				path: ["contentRect"],
			});
		}
	});
export type CoordLedgerEpoch = z.infer<typeof CoordLedgerEpochSchema>;
