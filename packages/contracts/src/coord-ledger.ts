import { z } from "zod";
import { SafeMonotonicCounterSchema, TransformRotSchema } from "./fast-path-contracts.ts";

/**
 * [LITERATURE-FIRST] 4-Space Coordinate Transform Ledger Contracts (ADR 0018).
 *
 * Grounded in Agent S / UI-TARS production postmortem (Oct 2026) and scrcpy #2190:
 * explicitly separates model-normalized [0,1000], content-rect (excluding letterbox
 * and display cutouts), logical viewport, and physical device pixel spaces.
 */

export const COORD_NORM_MAX = 1_000;
export const COORD_ROUNDTRIP_MAX_ERROR_PX = 1.0;

export const PixelSize2DSchema = z.object({
	height: z.number().int().min(1).max(32_768),
	width: z.number().int().min(1).max(32_768),
});
export type PixelSize2D = z.infer<typeof PixelSize2DSchema>;

export const PixelRectSchema = z.object({
	height: z.number().int().min(1).max(32_768),
	width: z.number().int().min(1).max(32_768),
	x: z.number().int().min(0).max(32_768),
	y: z.number().int().min(0).max(32_768),
});
export type PixelRect = z.infer<typeof PixelRectSchema>;

export const CoordLedgerEpochSchema = z
	.object({
		/** Active drawable content rect inside captureSize (excludes letterbox/pillarbox & notch cutouts). */
		contentRect: PixelRectSchema,
		deviceScaleFactor: z.number().min(0.25).max(8).default(1),
		displayEpoch: SafeMonotonicCounterSchema,
		displayId: z.number().int().min(0).default(0),
		logicalOriginX: z.number().int().min(-32_768).max(32_768).default(0),
		logicalOriginY: z.number().int().min(-32_768).max(32_768).default(0),
		logicalViewportSize: PixelSize2DSchema,
		physicalCaptureSize: PixelSize2DSchema,
		rotation: TransformRotSchema.default(0),
	})
	.refine(
		(e) =>
			e.contentRect.x + e.contentRect.width <= e.physicalCaptureSize.width &&
			e.contentRect.y + e.contentRect.height <= e.physicalCaptureSize.height,
		{
			message: "contentRect must fit within physicalCaptureSize",
			path: ["contentRect"],
		},
	);
export type CoordLedgerEpoch = z.infer<typeof CoordLedgerEpochSchema>;

export const CoordTransformAuditEntrySchema = z.object({
	displayEpoch: SafeMonotonicCounterSchema,
	logicalX: z.number().int(),
	logicalY: z.number().int(),
	modelX: z.number().min(0).max(COORD_NORM_MAX),
	modelY: z.number().min(0).max(COORD_NORM_MAX),
	physicalX: z.number().int(),
	physicalY: z.number().int(),
	roundTripErrorPx: z.number().min(0),
});
export type CoordTransformAuditEntry = z.infer<typeof CoordTransformAuditEntrySchema>;
