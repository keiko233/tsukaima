import { z } from "zod";
import {
	deviceActiveAppSchema,
	deviceResolutionSchema,
	deviceUiNodeSchema,
} from "./device-control.ts";
import {
	CandidateElementSchema,
	DualFenceTokenSchema,
	HexNonce64Schema,
	OutputCoordinateFrameSchema,
	SafeMonotonicCounterSchema,
} from "./fast-path-contracts.ts";

export const TSKB_MAGIC = 0x54534b42;
export const TSKB_VERSION = 1;
export const TSKB_HEADER_BYTES = 24;
export const TSKB_MAX_META_BYTES = 256 * 1024;
export const FAST_INPUT_PAYLOAD_BYTES = 16;
export const TSKB_EXT_FENCE_V1 = "tskb_ext_fence_v1" as const;

export const DeviceBinaryFrameKind = {
	VIDEO_CHUNK: 0x01,
	OBSERVE_BINARY: 0x02,
	FAST_INPUT: 0x03,
	PREVIEW_IMAGE: 0x04,
} as const;
export type DeviceBinaryFrameKind =
	(typeof DeviceBinaryFrameKind)[keyof typeof DeviceBinaryFrameKind];

/** Unified 3-bit VideoCodecId table: 0=h264, 1=hevc, 2=av1, 3=jpeg (byte-identical with Rust binary.rs). */
export const DEVICE_STREAM_CODECS = ["h264", "hevc", "av1", "jpeg"] as const;
export const deviceStreamCodecSchema = z.enum(DEVICE_STREAM_CODECS);
export type DeviceStreamCodec = z.infer<typeof deviceStreamCodecSchema>;

export const DEVICE_BINARY_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type DeviceBinaryImageMimeType = (typeof DEVICE_BINARY_IMAGE_MIME_TYPES)[number];

export const FastInputAction = {
	pointer_move: 0,
	pointer_down: 1,
	pointer_up: 2,
	wheel: 3,
	key_down: 4,
	key_up: 5,
} as const;
export type FastInputAction = (typeof FastInputAction)[keyof typeof FastInputAction];

/**
 * Mandatory TSKB 0x03 FastInput fence metadata when `tskb_ext_fence_v1` is negotiated.
 * Distinguishes autonomous agent Fast-Path frames from server-verified WebUI operator takeover frames.
 */
export const fastInputFenceMetaSchema = z.discriminatedUnion("source", [
	z.object({
		fence: DualFenceTokenSchema,
		outputId: z.string().trim().min(1).max(64).optional(),
		source: z.literal("agent_fast_path"),
	}),
	z.object({
		agentBootNonce: HexNonce64Schema,
		source: z.literal("operator_takeover"),
		takeoverEpoch: SafeMonotonicCounterSchema,
	}),
]);
export type FastInputFenceMeta = z.infer<typeof fastInputFenceMetaSchema>;

export const deviceVideoChunkMetaSchema = z.object({
	codec: deviceStreamCodecSchema,
	codecString: z.string().trim().min(1).max(64).optional(),
	height: z.number().int().min(1).max(32_768),
	streamId: z.string().trim().min(1).max(128),
	targetId: z.string().trim().min(1).max(128),
	width: z.number().int().min(1).max(32_768),
});
export type DeviceVideoChunkMeta = z.infer<typeof deviceVideoChunkMetaSchema>;

export const deviceObserveBinaryMetaSchema = z.object({
	activeApp: deviceActiveAppSchema.optional(),
	candidates: z.array(CandidateElementSchema).max(240).optional(),
	captureBackend: z.string().trim().min(1).max(64).optional(),
	capturedAtMs: z.number().int().nonnegative(),
	frameSeq: SafeMonotonicCounterSchema.optional(),
	frameUnavailableReason: z.string().max(512).optional(),
	inputBackend: z.string().trim().min(1).max(64).optional(),
	outputFrame: OutputCoordinateFrameSchema.optional(),
	privacyBlockedReason: z.string().max(128).optional(),
	privacyRedactedRegions: z.number().int().nonnegative().optional(),
	requestId: z.string().trim().min(1).max(128),
	resolution: deviceResolutionSchema,
	somAnnotated: z.boolean().optional(),
	targetId: z.string().trim().min(1).max(128),
	uiNodes: z.array(deviceUiNodeSchema).max(250).optional(),
	uiTreeSkippedReason: z.string().max(256).optional(),
});
export type DeviceObserveBinaryMeta = z.infer<typeof deviceObserveBinaryMetaSchema>;

export const devicePreviewBinaryMetaSchema = z.object({
	height: z.number().int().min(1).max(32_768),
	streamId: z.string().trim().min(1).max(128),
	targetId: z.string().trim().min(1).max(128),
	width: z.number().int().min(1).max(32_768),
});
export type DevicePreviewBinaryMeta = z.infer<typeof devicePreviewBinaryMetaSchema>;

export const deviceStreamStartCommandSchema = z.object({
	bitrateKbps: z.number().int().min(128).max(50_000).optional(),
	codec: deviceStreamCodecSchema.default("h264"),
	command: z.literal("stream.start"),
	fps: z.number().min(1).max(60).default(30),
	keyframeIntervalSec: z.number().min(0.5).max(30).optional(),
	maxWidth: z.number().int().min(160).max(3_840).default(1_280),
	streamId: z.string().trim().min(1).max(128),
	streamSlot: z.number().int().min(0).max(255),
	targetId: z.string().trim().min(1).max(128),
});
export type DeviceStreamStartCommand = z.infer<typeof deviceStreamStartCommandSchema>;

export const deviceStreamStopCommandSchema = z.object({
	command: z.literal("stream.stop"),
	streamId: z.string().trim().min(1).max(128),
	targetId: z.string().trim().min(1).max(128).optional(),
});
export type DeviceStreamStopCommand = z.infer<typeof deviceStreamStopCommandSchema>;

export const deviceStreamKeyframeCommandSchema = z.object({
	command: z.literal("stream.keyframe"),
	streamId: z.string().trim().min(1).max(128),
	targetId: z.string().trim().min(1).max(128).optional(),
});
export type DeviceStreamKeyframeCommand = z.infer<typeof deviceStreamKeyframeCommandSchema>;

export interface TskbFrameInput {
	readonly flags?: number | undefined;
	readonly kind: DeviceBinaryFrameKind;
	readonly meta?: Uint8Array | Record<string, unknown> | undefined;
	readonly payload: Uint8Array;
	readonly seq: number;
	readonly timestampUs: number;
}

export interface TskbDecodedFrame {
	readonly flags: number;
	readonly kind: DeviceBinaryFrameKind;
	readonly metaBytes: Uint8Array;
	readonly payload: Uint8Array;
	readonly seq: number;
	readonly timestampUs: number;
	readonly version: number;
}

export interface FastInputPayload {
	readonly code: number;
	readonly deltaX: number;
	readonly deltaY: number;
	readonly modifiers: number;
	readonly xTenths: number;
	readonly yTenths: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toUint8Array(input: Uint8Array | ArrayBufferLike): Uint8Array {
	return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function isValidFrameKind(kind: number): kind is DeviceBinaryFrameKind {
	return (
		kind === DeviceBinaryFrameKind.VIDEO_CHUNK ||
		kind === DeviceBinaryFrameKind.OBSERVE_BINARY ||
		kind === DeviceBinaryFrameKind.FAST_INPUT ||
		kind === DeviceBinaryFrameKind.PREVIEW_IMAGE
	);
}

/** RFC 1982 half-space modulo comparison for 32-bit unsigned TSKB frame sequence numbers. */
export function isTskbSeqNewer(candidateSeq: number, baselineSeq: number): boolean {
	const a = Math.trunc(candidateSeq) >>> 0;
	const b = Math.trunc(baselineSeq) >>> 0;
	return ((a - b) | 0) > 0;
}

export function isTskbFrame(bytes: Uint8Array | ArrayBufferLike): boolean {
	const buf = toUint8Array(bytes);
	if (buf.byteLength < 4) return false;
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	return view.getUint32(0, false) === TSKB_MAGIC;
}

export function packTskbFlags(streamSlot: number, lowFlags: number): number {
	return (((streamSlot & 0xff) << 8) | (lowFlags & 0xff)) >>> 0;
}

export function unpackStreamSlot(flags: number): number {
	return (flags >>> 8) & 0xff;
}

export function packVideoFlags(
	streamSlot: number,
	codec: DeviceStreamCodec,
	keyframe: boolean,
): number {
	const codecBits = codec === "hevc" ? 1 : codec === "av1" ? 2 : codec === "jpeg" ? 3 : 0;
	const lowFlags = ((codecBits & 0x07) << 1) | (keyframe ? 0x01 : 0x00);
	return packTskbFlags(streamSlot, lowFlags);
}

export function unpackVideoFlags(flags: number): {
	readonly codec: DeviceStreamCodec;
	readonly keyframe: boolean;
	readonly streamSlot: number;
} {
	const lowFlags = flags & 0xff;
	const codecBits = (lowFlags >>> 1) & 0x07;
	const codec: DeviceStreamCodec =
		codecBits === 1 ? "hevc" : codecBits === 2 ? "av1" : codecBits === 3 ? "jpeg" : "h264";
	return {
		codec,
		keyframe: (lowFlags & 0x01) !== 0,
		streamSlot: unpackStreamSlot(flags),
	};
}

export function packImageFlags(streamSlot: number, mimeType: DeviceBinaryImageMimeType): number {
	const mimeBits = mimeType === "image/jpeg" ? 1 : mimeType === "image/webp" ? 2 : 0;
	return packTskbFlags(streamSlot, mimeBits & 0x07);
}

export function unpackImageFlags(flags: number): {
	readonly mimeType: DeviceBinaryImageMimeType;
	readonly streamSlot: number;
} {
	const mimeBits = flags & 0x07;
	const mimeType: DeviceBinaryImageMimeType =
		mimeBits === 1 ? "image/jpeg" : mimeBits === 2 ? "image/webp" : "image/png";
	return {
		mimeType,
		streamSlot: unpackStreamSlot(flags),
	};
}

const FAST_INPUT_ACTION_BY_CODE: readonly FastInputAction[] = [
	FastInputAction.pointer_move,
	FastInputAction.pointer_down,
	FastInputAction.pointer_up,
	FastInputAction.wheel,
	FastInputAction.key_down,
	FastInputAction.key_up,
];

export function packFastInputFlags(streamSlot: number, action: FastInputAction): number {
	return packTskbFlags(streamSlot, action & 0x0f);
}

export function unpackFastInputFlags(flags: number): {
	readonly action: FastInputAction;
	readonly streamSlot: number;
} {
	const rawAction = flags & 0x0f;
	const action = FAST_INPUT_ACTION_BY_CODE[rawAction] ?? FastInputAction.pointer_move;
	return {
		action,
		streamSlot: unpackStreamSlot(flags),
	};
}

export function encodeTskbFrame(frame: TskbFrameInput): Uint8Array<ArrayBuffer> {
	const metaBytes =
		frame.meta === undefined
			? new Uint8Array(0)
			: frame.meta instanceof Uint8Array
				? frame.meta
				: textEncoder.encode(JSON.stringify(frame.meta));
	if (metaBytes.byteLength > TSKB_MAX_META_BYTES) {
		throw new RangeError(
			`TSKB metaBytes length ${metaBytes.byteLength} exceeds maximum ${TSKB_MAX_META_BYTES}`,
		);
	}
	const totalBytes = TSKB_HEADER_BYTES + metaBytes.byteLength + frame.payload.byteLength;
	const packet = new Uint8Array(totalBytes);
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	const safeSeq = Math.max(0, Math.trunc(frame.seq)) >>> 0;
	const safeTsUs = BigInt(Math.max(0, Math.trunc(frame.timestampUs)));

	view.setUint32(0, TSKB_MAGIC, false);
	view.setUint8(4, TSKB_VERSION);
	view.setUint8(5, frame.kind);
	view.setUint16(6, (frame.flags ?? 0) & 0xffff, false);
	view.setUint32(8, safeSeq, false);
	view.setBigUint64(12, safeTsUs, false);
	view.setUint32(20, metaBytes.byteLength, false);

	if (metaBytes.byteLength > 0) {
		packet.set(metaBytes, TSKB_HEADER_BYTES);
	}
	if (frame.payload.byteLength > 0) {
		packet.set(frame.payload, TSKB_HEADER_BYTES + metaBytes.byteLength);
	}
	return packet;
}

export function decodeTskbFrame(packet: Uint8Array | ArrayBufferLike): TskbDecodedFrame | null {
	const bytes = toUint8Array(packet);
	if (bytes.byteLength < TSKB_HEADER_BYTES) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(0, false) !== TSKB_MAGIC) return null;
	const version = view.getUint8(4);
	if (version !== TSKB_VERSION) return null;
	const kind = view.getUint8(5);
	if (!isValidFrameKind(kind)) return null;
	const flags = view.getUint16(6, false);
	const seq = view.getUint32(8, false);
	const timestampUs = Number(view.getBigUint64(12, false));
	const metaLen = view.getUint32(20, false);
	if (metaLen > TSKB_MAX_META_BYTES || TSKB_HEADER_BYTES + metaLen > bytes.byteLength) {
		return null;
	}
	const metaEnd = TSKB_HEADER_BYTES + metaLen;
	return {
		flags,
		kind,
		metaBytes: bytes.subarray(TSKB_HEADER_BYTES, metaEnd),
		payload: bytes.subarray(metaEnd),
		seq,
		timestampUs,
		version,
	};
}

function clampInt(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, Math.round(value)));
}

export function encodeFastInputPayload(input: FastInputPayload): Uint8Array {
	const packet = new Uint8Array(FAST_INPUT_PAYLOAD_BYTES);
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	view.setUint16(0, clampInt(input.xTenths, 0, 10_000), false);
	view.setUint16(2, clampInt(input.yTenths, 0, 10_000), false);
	view.setUint16(4, clampInt(input.code, 0, 0xffff), false);
	view.setUint16(6, clampInt(input.modifiers, 0, 0xffff), false);
	view.setInt32(8, clampInt(input.deltaX, -2_147_483_648, 2_147_483_647), false);
	view.setInt32(12, clampInt(input.deltaY, -2_147_483_648, 2_147_483_647), false);
	return packet;
}

export function decodeFastInputPayload(
	bytes: Uint8Array | ArrayBufferLike,
): FastInputPayload | null {
	const buf = toUint8Array(bytes);
	if (buf.byteLength !== FAST_INPUT_PAYLOAD_BYTES) return null;
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const xTenths = view.getUint16(0, false);
	const yTenths = view.getUint16(2, false);
	if (xTenths > 10_000 || yTenths > 10_000) return null;
	return {
		code: view.getUint16(4, false),
		deltaX: view.getInt32(8, false),
		deltaY: view.getInt32(12, false),
		modifiers: view.getUint16(6, false),
		xTenths,
		yTenths,
	};
}

export function encodeFencedFastInputFrame(input: {
	readonly action: FastInputAction;
	readonly fenceMeta: FastInputFenceMeta;
	readonly payload: FastInputPayload;
	readonly seq: number;
	readonly streamSlot?: number;
	readonly timestampUs?: number;
}): Uint8Array {
	const validatedMeta = fastInputFenceMetaSchema.parse(input.fenceMeta);
	return encodeTskbFrame({
		flags: packFastInputFlags(input.streamSlot ?? 0, input.action),
		kind: DeviceBinaryFrameKind.FAST_INPUT,
		meta: validatedMeta,
		payload: encodeFastInputPayload(input.payload),
		seq: input.seq,
		timestampUs: input.timestampUs ?? Date.now() * 1_000,
	});
}

export function decodeFencedFastInputFrame(decoded: TskbDecodedFrame): {
	readonly action: FastInputAction;
	readonly fenceMeta: FastInputFenceMeta;
	readonly payload: FastInputPayload;
	readonly seq: number;
	readonly streamSlot: number;
	readonly timestampUs: number;
} | null {
	if (decoded.kind !== DeviceBinaryFrameKind.FAST_INPUT || decoded.metaBytes.byteLength === 0) {
		return null;
	}
	const payload = decodeFastInputPayload(decoded.payload);
	if (payload === null) return null;
	try {
		const rawJson: unknown = JSON.parse(textDecoder.decode(decoded.metaBytes));
		const fenceMeta = fastInputFenceMetaSchema.parse(rawJson);
		const { action, streamSlot } = unpackFastInputFlags(decoded.flags);
		return {
			action,
			fenceMeta,
			payload,
			seq: decoded.seq,
			streamSlot,
			timestampUs: decoded.timestampUs,
		};
	} catch {
		return null;
	}
}
