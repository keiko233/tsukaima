import { z } from "zod";
import {
	deviceActionStepSchema,
	deviceActiveAppSchema,
	deviceResolutionSchema,
	deviceUiNodeSchema,
} from "./device-control.ts";
import { deviceStreamCodecSchema } from "./device-control-binary.ts";

export const devicePreviewMimeTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp"]);
export type DevicePreviewMimeType = z.infer<typeof devicePreviewMimeTypeSchema>;

export const devicePreviewFrameMetaSchema = z.object({
	activeApp: deviceActiveAppSchema.optional(),
	autopilotActive: z.boolean(),
	captureBackend: z.string().trim().min(1).max(64).optional(),
	capturedAtMs: z.number().int().nonnegative(),
	frameUnavailableReason: z.string().max(512).optional(),
	height: z.number().int().min(1).max(32_768),
	humanOverrideUntilMs: z.number().int().nonnegative().optional(),
	inputBackend: z.string().trim().min(1).max(64).optional(),
	mimeType: devicePreviewMimeTypeSchema,
	nativeResolution: deviceResolutionSchema,
	seq: z.number().int().nonnegative(),
	somAnnotated: z.boolean(),
	targetId: z.string().trim().min(1).max(128),
	uiNodeCount: z.number().int().nonnegative(),
	uiNodes: z.array(deviceUiNodeSchema).max(250).optional(),
	uiTreeSkippedReason: z.string().max(256).optional(),
	width: z.number().int().min(1).max(32_768),
});
export type DevicePreviewFrameMeta = z.infer<typeof devicePreviewFrameMetaSchema>;

export const devicePreviewFrameRequestSchema = z.object({
	bakeSom: z.boolean().optional(),
	fresh: z.boolean().default(false),
	includeUiTree: z.boolean().optional(),
	maxWidth: z.number().int().min(160).max(2_560).default(640),
	som: z.boolean().default(false),
	targetId: z.string().trim().min(1).max(128),
});
export type DevicePreviewFrameRequest = z.infer<typeof devicePreviewFrameRequestSchema>;

export const devicePreviewFrameResponseSchema = devicePreviewFrameMetaSchema.extend({
	base64Data: z.string().min(1).optional(),
});
export type DevicePreviewFrameResponse = z.infer<typeof devicePreviewFrameResponseSchema>;

export const deviceTakeoverLeaseRequestSchema = z.object({
	active: z.boolean(),
	leaseMs: z.number().int().min(1_000).max(300_000).default(15_000),
	reason: z.string().trim().min(1).max(128).optional(),
	targetId: z.string().trim().min(1).max(128),
});
export type DeviceTakeoverLeaseRequest = z.infer<typeof deviceTakeoverLeaseRequestSchema>;

export const deviceTakeoverLeaseResultSchema = z.object({
	active: z.boolean(),
	humanOverrideUntilMs: z.number().int().nonnegative().optional(),
	ok: z.boolean(),
	targetId: z.string().trim().min(1).max(128),
});
export type DeviceTakeoverLeaseResult = z.infer<typeof deviceTakeoverLeaseResultSchema>;

export const devicePreviewActRequestSchema = z.object({
	bakeSom: z.boolean().optional(),
	maxWidth: z.number().int().min(160).max(2_560).default(1_280),
	refreshAfter: z.boolean().default(true),
	settleMs: z.number().int().min(0).max(3_000).default(120),
	som: z.boolean().default(false),
	steps: z.array(deviceActionStepSchema).min(1).max(16),
	takeoverLeaseMs: z.number().int().min(1_000).max(300_000).default(15_000),
	targetId: z.string().trim().min(1).max(128),
});
export type DevicePreviewActRequest = z.infer<typeof devicePreviewActRequestSchema>;

export const deviceConsoleClientMessageSchema = z.discriminatedUnion("type", [
	z.object({
		bakeSom: z.boolean().optional(),
		fps: z.number().min(0.25).max(60).default(2),
		maxWidth: z.number().int().min(160).max(2_560).default(1_280),
		preferStream: z.enum(["auto", "h264", "hevc", "jpeg", "polling"]).optional(),
		som: z.boolean().default(false),
		targetId: z.string().trim().min(1).max(128),
		type: z.literal("console.subscribe"),
	}),
	z.object({
		bakeSom: z.boolean().optional(),
		fresh: z.boolean().default(true),
		includeUiTree: z.boolean().optional(),
		som: z.boolean().optional(),
		type: z.literal("console.refresh"),
	}),
	z.object({
		active: z.boolean(),
		leaseMs: z.number().int().min(1_000).max(300_000).default(15_000),
		type: z.literal("console.takeover"),
	}),
	z.object({
		requestId: z.string().trim().min(1).max(128).optional(),
		settleMs: z.number().int().min(0).max(3_000).default(120),
		steps: z.array(deviceActionStepSchema).min(1).max(16),
		type: z.literal("console.act"),
	}),
	z.object({
		type: z.literal("console.request_keyframe"),
	}),
]);
export type DeviceConsoleClientMessage = z.infer<typeof deviceConsoleClientMessageSchema>;

export const deviceConsoleServerMessageSchema = z.discriminatedUnion("type", [
	z.object({
		meta: devicePreviewFrameMetaSchema,
		type: z.literal("console.meta"),
	}),
	z.object({
		capturedAtMs: z.number().int().nonnegative(),
		targetId: z.string().trim().min(1).max(128),
		type: z.literal("console.tree"),
		uiNodes: z.array(deviceUiNodeSchema).max(250),
		uiTreeSkippedReason: z.string().max(256).optional(),
	}),
	z.object({
		completedSteps: z.number().int().nonnegative().optional(),
		error: z.string().max(512).optional(),
		humanOverrideUntilMs: z.number().int().nonnegative().optional(),
		ok: z.boolean(),
		requestId: z.string().trim().min(1).max(128).optional(),
		type: z.literal("console.ack"),
	}),
	z.object({
		code: z.string().trim().min(1).max(128),
		message: z.string().max(512),
		type: z.literal("console.error"),
	}),
	z.object({
		active: z.boolean(),
		codec: deviceStreamCodecSchema.optional(),
		fps: z.number().min(1).max(60).optional(),
		mode: z.enum(["webcodecs", "jpeg-stream", "polling"]),
		streamId: z.string().trim().min(1).max(128).optional(),
		streamSlot: z.number().int().min(0).max(255).optional(),
		targetId: z.string().trim().min(1).max(128),
		type: z.literal("console.stream"),
	}),
]);
export type DeviceConsoleServerMessage = z.infer<typeof deviceConsoleServerMessageSchema>;

const CONSOLE_HEADER_MAX_BYTES = 128 * 1024;

export function encodeDeviceConsoleBinaryFrame(
	meta: DevicePreviewFrameMeta,
	imageBytes: Uint8Array,
): Uint8Array {
	const headerBytes = new TextEncoder().encode(JSON.stringify(meta));
	const packet = new Uint8Array(4 + headerBytes.byteLength + imageBytes.byteLength);
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	view.setUint32(0, headerBytes.byteLength, false);
	packet.set(headerBytes, 4);
	packet.set(imageBytes, 4 + headerBytes.byteLength);
	return packet;
}

export function decodeDeviceConsoleBinaryFrame(packet: Uint8Array | ArrayBuffer): {
	readonly imageBytes: Uint8Array;
	readonly meta: DevicePreviewFrameMeta;
} | null {
	const bytes = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
	if (bytes.byteLength < 6) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const headerLen = view.getUint32(0, false);
	if (headerLen < 2 || headerLen > CONSOLE_HEADER_MAX_BYTES || 4 + headerLen > bytes.byteLength) {
		return null;
	}
	try {
		const jsonText = new TextDecoder().decode(bytes.subarray(4, 4 + headerLen));
		const parsed = devicePreviewFrameMetaSchema.safeParse(JSON.parse(jsonText));
		if (!parsed.success) return null;
		return {
			imageBytes: bytes.subarray(4 + headerLen),
			meta: parsed.data,
		};
	} catch {
		return null;
	}
}
