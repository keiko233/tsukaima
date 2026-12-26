import { z } from "zod";
import {
	ContentRectSchema,
	DisplayRotationSchema,
	SafePositiveIntSchema,
	SafeUintSchema,
} from "./coord-ledger.ts";

export const LxcFreezerStateSchema = z.enum(["THAWED", "FREEZING", "FROZEN"]);
export type LxcFreezerState = z.infer<typeof LxcFreezerStateSchema>;

export const WaydroidCapturePairingSchema = z.enum([
	"headless_host_screencopy_plus_guest_touch",
	"desktop_guest_capture_plus_guest_touch",
	"desktop_host_capture_verified_geom_plus_guest_touch",
]);
export type WaydroidCapturePairing = z.infer<typeof WaydroidCapturePairingSchema>;

export const GeometryStampSchema = z.object({
	captureRect: ContentRectSchema,
	displayId: SafeUintSchema.default(0),
	geomHash: z.string().regex(/^[0-9a-f]{16}$/),
	guestHeight: SafePositiveIntSchema,
	guestWidth: SafePositiveIntSchema,
	multiWindowsEnabled: z.boolean().default(false),
	rotation: DisplayRotationSchema.default(0),
	scaleFactor: z.number().min(0.5).max(4).default(1),
});
export type GeometryStamp = z.infer<typeof GeometryStampSchema>;

export const PlaneBindingContractSchema = z.object({
	bindingId: z.string().min(1),
	capturePairing: WaydroidCapturePairingSchema.default("desktop_guest_capture_plus_guest_touch"),
	guestPlaneId: z.string().min(1),
	hostPlaneId: z.string().min(1),
	multiWindowsAllowedInRealtimeCanvas: z.literal(false).default(false),
	suspendDisabledRecommended: z.boolean().default(true),
});
export type PlaneBindingContract = z.infer<typeof PlaneBindingContractSchema>;

const MonotonicNsInputSchema = z
	.union([z.bigint().nonnegative(), z.string().regex(/^\d+$/), SafeUintSchema])
	.transform((val) => BigInt(val));

export const FrameEnvelopeSchema = z.object({
	capturedAtMonoNs: MonotonicNsInputSchema,
	frameSeq: SafeUintSchema,
	planeId: z.string().min(1),
});
export type FrameEnvelope = z.output<typeof FrameEnvelopeSchema>;

export interface FrameEnvelopeWire {
	readonly capturedAtMonoNs: string;
	readonly frameSeq: number;
	readonly planeId: string;
}

/**
 * Converts a `FrameEnvelope` into a `JSON.stringify`-safe wire object by
 * encoding `capturedAtMonoNs` (`bigint`) as a base-10 decimal string.
 */
export function serializeFrameEnvelope(envelope: FrameEnvelope): FrameEnvelopeWire {
	return {
		capturedAtMonoNs: envelope.capturedAtMonoNs.toString(10),
		frameSeq: envelope.frameSeq,
		planeId: envelope.planeId,
	};
}

export function parseFrameEnvelopeJson(rawJson: string): FrameEnvelope {
	return FrameEnvelopeSchema.parse(JSON.parse(rawJson));
}

export const CrossPlaneGateInputSchema = z.object({
	expectedGeomHash: z.string().regex(/^[0-9a-f]{16}$/),
	freezerState: LxcFreezerStateSchema,
	geometry: GeometryStampSchema,
	guestFocusInAllowlist: z.boolean(),
	hostFocusIsGuest: z.boolean(),
	hostModalOccluded: z.boolean(),
	inRealtimeCanvas: z.boolean(),
});
export type CrossPlaneGateInput = z.infer<typeof CrossPlaneGateInputSchema>;

const FNV1A64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV1A64_PRIME = 0x100000001b3n;
const FNV1A64_MASK = 0xffffffffffffffffn;
const UTF8_ENCODER = new TextEncoder();

/**
 * Bit-exact UTF-8 FNV-1a 64-bit lowercase 16-hex hash matching Rust
 * `a11y::toplevel_privacy::fnv1a64_hex`.
 */
export function fnv1a64Hex(input: string): string {
	let hash = FNV1A64_OFFSET_BASIS;
	for (const byte of UTF8_ENCODER.encode(input)) {
		hash ^= BigInt(byte);
		hash = (hash * FNV1A64_PRIME) & FNV1A64_MASK;
	}
	return hash.toString(16).padStart(16, "0");
}

/**
 * Deterministic UTF-8 FNV-1a 64-bit hex hash over GeometryStamp fields
 * (excluding geomHash itself) for stale-geometry detection.
 */
export function computeGeometryHash(stamp: Omit<GeometryStamp, "geomHash">): string {
	if (!Number.isFinite(stamp.scaleFactor) || stamp.scaleFactor <= 0) {
		throw new Error(`Invalid GeometryStamp scaleFactor: ${String(stamp.scaleFactor)}`);
	}
	const normalizedScale = Object.is(stamp.scaleFactor, -0) ? 0 : stamp.scaleFactor;
	const payload = [
		stamp.displayId,
		stamp.guestWidth,
		stamp.guestHeight,
		stamp.rotation,
		stamp.captureRect.join(","),
		normalizedScale.toFixed(4),
		stamp.multiWindowsEnabled ? "1" : "0",
	].join("|");

	return fnv1a64Hex(payload);
}
