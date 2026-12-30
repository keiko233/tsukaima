import {
	DeviceBinaryFrameKind,
	deviceVideoChunkMetaSchema,
	encodeFastInputPayload,
	encodeTskbFrame,
	FastInputAction,
	packFastInputFlags,
	unpackImageFlags,
	unpackVideoFlags,
	type DeviceStreamCodec,
	type DeviceVideoChunkMeta,
	type TskbDecodedFrame,
} from "@tsukaima/contracts";

export const DEFAULT_H264_CODEC = "avc1.42E01F";
export const DEFAULT_HEVC_CODEC = "hvc1.1.6.L93.B0";
export const DEFAULT_AV1_CODEC = "av01.0.08M.08";
const MAX_DECODE_QUEUE_SIZE = 3;
const KEYFRAME_REQUEST_COOLDOWN_MS = 500;
const textDecoder = new TextDecoder();

/** Standard Linux `input-event-codes.h` evdev keycodes keyed by DOM `KeyboardEvent.code`. */
const DOM_CODE_TO_LINUX_EVDEV: Readonly<Record<string, number>> = {
	AltLeft: 56,
	AltRight: 100,
	ArrowDown: 108,
	ArrowLeft: 105,
	ArrowRight: 106,
	ArrowUp: 103,
	Backquote: 41,
	Backslash: 43,
	Backspace: 14,
	BracketLeft: 26,
	BracketRight: 27,
	Comma: 51,
	ControlLeft: 29,
	ControlRight: 97,
	Delete: 111,
	Digit0: 11,
	Digit1: 2,
	Digit2: 3,
	Digit3: 4,
	Digit4: 5,
	Digit5: 6,
	Digit6: 7,
	Digit7: 8,
	Digit8: 9,
	Digit9: 10,
	End: 107,
	Enter: 28,
	Equal: 13,
	Escape: 1,
	F1: 59,
	F10: 68,
	F11: 87,
	F12: 88,
	F2: 60,
	F3: 61,
	F4: 62,
	F5: 63,
	F6: 64,
	F7: 65,
	F8: 66,
	F9: 67,
	Home: 102,
	Insert: 110,
	KeyA: 30,
	KeyB: 48,
	KeyC: 46,
	KeyD: 32,
	KeyE: 18,
	KeyF: 33,
	KeyG: 34,
	KeyH: 35,
	KeyI: 23,
	KeyJ: 36,
	KeyK: 37,
	KeyL: 38,
	KeyM: 50,
	KeyN: 49,
	KeyO: 24,
	KeyP: 25,
	KeyQ: 16,
	KeyR: 19,
	KeyS: 31,
	KeyT: 20,
	KeyU: 22,
	KeyV: 47,
	KeyW: 17,
	KeyX: 45,
	KeyY: 21,
	KeyZ: 44,
	MetaLeft: 125,
	MetaRight: 126,
	Minus: 12,
	PageDown: 109,
	PageUp: 104,
	Period: 52,
	Quote: 40,
	Semicolon: 39,
	ShiftLeft: 42,
	ShiftRight: 54,
	Slash: 53,
	Space: 57,
	Tab: 15,
};

export type FastKeyInputAction = typeof FastInputAction.key_down | typeof FastInputAction.key_up;

export interface FastKeyEventLike {
	readonly altKey: boolean;
	readonly code: string;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly repeat?: boolean | undefined;
	readonly shiftKey: boolean;
}

export interface VideoFrameLike {
	readonly codedHeight?: number;
	readonly codedWidth?: number;
	readonly displayHeight?: number;
	readonly displayWidth?: number;
	close(): void;
}
export interface ImageBitmapLike {
	readonly height: number;
	readonly width: number;
	close(): void;
}
export interface Canvas2DContextLike {
	// `unknown` keeps this interface DOM-lib-free (the root tsconfig has no `DOM` lib) while
	// letting a real `CanvasRenderingContext2D` stay structurally assignable; the player only
	// ever passes `VideoFrameLike`/`ImageBitmapLike` values here.
	drawImage(image: unknown, dx: number, dy: number): void;
}
export interface CanvasLike {
	height: number;
	width: number;
	getContext(contextId: "2d"): Canvas2DContextLike | null;
}
export interface VideoDecoderConfigLike {
	readonly codec: string;
	readonly hardwareAcceleration?: "no-preference" | "prefer-hardware" | "prefer-software";
	readonly optimizeForLatency?: boolean;
}
export interface EncodedVideoChunkInitLike {
	readonly data: Uint8Array;
	readonly timestamp: number;
	readonly type: "delta" | "key";
}
export type EncodedVideoChunkLike = object;
export interface VideoDecoderInitLike {
	readonly error: (error: unknown) => void;
	readonly output: (frame: VideoFrameLike) => void;
}
export interface VideoDecoderLike {
	readonly decodeQueueSize: number;
	readonly state: "closed" | "configured" | "unconfigured";
	close(): void;
	configure(config: VideoDecoderConfigLike): void;
	decode(chunk: EncodedVideoChunkLike): void;
	reset(): void;
}
interface WebCodecsGlobalScope {
	readonly document?: { readonly activeElement?: unknown };
	readonly EncodedVideoChunk?: new (init: EncodedVideoChunkInitLike) => EncodedVideoChunkLike;
	readonly VideoDecoder?: new (init: VideoDecoderInitLike) => VideoDecoderLike;
	readonly createImageBitmap?: (blob: Blob) => Promise<ImageBitmapLike>;
	readonly window?: { readonly isSecureContext?: boolean };
}
export interface WebCodecsStreamPlayerOptions {
	readonly createBitmap?: ((blob: Blob) => Promise<ImageBitmapLike>) | undefined;
	readonly createDecoder?: ((init: VideoDecoderInitLike) => VideoDecoderLike) | undefined;
	readonly createEncodedChunk?:
		| ((init: EncodedVideoChunkInitLike) => EncodedVideoChunkLike)
		| undefined;
	readonly now?: (() => number) | undefined;
	readonly onError?: ((error: Error) => void) | undefined;
	readonly onRequestKeyframe?: (() => void) | undefined;
}
export interface FastInputPacketParams {
	readonly action: FastInputAction;
	readonly code?: number | undefined;
	readonly deltaX?: number | undefined;
	readonly deltaY?: number | undefined;
	readonly modifiers?: number | undefined;
	readonly seq: number;
	readonly streamSlot: number;
	readonly timestampUs?: number | undefined;
	readonly xNorm: number;
	readonly yNorm: number;
}
export type FastInputDispatch = Omit<FastInputPacketParams, "seq" | "streamSlot" | "timestampUs">;

const getGlobals = (): WebCodecsGlobalScope => globalThis as unknown as WebCodecsGlobalScope;
const toHexByte = (v: number): string => (v & 0xff).toString(16).toUpperCase().padStart(2, "0");
const toError = (v: unknown): Error => (v instanceof Error ? v : new Error(String(v)));

function isEditableElement(el: unknown): boolean {
	if (typeof el !== "object" || el === null) return false;
	const candidate = el as { readonly isContentEditable?: unknown; readonly tagName?: unknown };
	if (candidate.isContentEditable === true) return true;
	const tag = typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function isWebCodecsStreamAvailable(): boolean {
	const g = getGlobals();
	return (
		typeof g.VideoDecoder !== "undefined" &&
		typeof g.EncodedVideoChunk !== "undefined" &&
		(typeof g.window === "undefined" ? false : Boolean(g.window.isSecureContext))
	);
}

/** Scans Annex-B H.264 start codes for an SPS NALU (nalType === 7) -> `avc1.XXYYZZ`. */
export function parseAnnexBH264CodecString(data: Uint8Array): string | undefined {
	const len = data.byteLength;
	for (let i = 0; i <= len - 4; i += 1) {
		if (data[i] !== 0 || data[i + 1] !== 0) continue;
		const nalStart =
			data[i + 2] === 1 ? i + 3 : data[i + 2] === 0 && data[i + 3] === 1 ? i + 4 : -1;
		if (nalStart < 0) continue;
		if (nalStart + 3 < len) {
			const header = data[nalStart];
			if (header !== undefined && (header & 0x1f) === 7) {
				const p = data[nalStart + 1];
				const c = data[nalStart + 2];
				const l = data[nalStart + 3];
				if (p !== undefined && c !== undefined && l !== undefined) {
					return `avc1.${toHexByte(p)}${toHexByte(c)}${toHexByte(l)}`;
				}
			}
		}
		i = nalStart - 1;
	}
	return undefined;
}

export function computeFastInputModifiers(event: {
	readonly altKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly shiftKey: boolean;
}): number {
	return (
		(event.shiftKey ? 0x01 : 0) |
		(event.ctrlKey ? 0x02 : 0) |
		(event.altKey ? 0x04 : 0) |
		(event.metaKey ? 0x08 : 0)
	);
}

export function domCodeToLinuxEvdevKeycode(code: string): number | undefined {
	return Object.hasOwn(DOM_CODE_TO_LINUX_EVDEV, code) ? DOM_CODE_TO_LINUX_EVDEV[code] : undefined;
}

export function buildFastInputPacket(input: FastInputPacketParams): Uint8Array<ArrayBuffer> {
	const payload = encodeFastInputPayload({
		code: input.code ?? 0,
		deltaX: input.deltaX ?? 0,
		deltaY: input.deltaY ?? 0,
		modifiers: input.modifiers ?? 0,
		xTenths: Math.round(input.xNorm * 10),
		yTenths: Math.round(input.yNorm * 10),
	});
	return encodeTskbFrame({
		flags: packFastInputFlags(input.streamSlot, input.action),
		kind: DeviceBinaryFrameKind.FAST_INPUT,
		payload,
		seq: input.seq,
		timestampUs: input.timestampUs ?? Date.now() * 1_000,
	});
}

export function buildFastKeyInputPacket(
	event: FastKeyEventLike,
	streamSlot: number,
	seq: number,
	action: FastKeyInputAction,
	timestampUs?: number,
): Uint8Array | null {
	const keycode = domCodeToLinuxEvdevKeycode(event.code);
	if (keycode === undefined) return null;
	return buildFastInputPacket({
		action,
		code: keycode,
		modifiers: computeFastInputModifiers(event),
		seq,
		streamSlot,
		timestampUs,
		xNorm: 0,
		yNorm: 0,
	});
}

export function forwardViewportKeyEvent(
	event: FastKeyEventLike & {
		readonly preventDefault: () => void;
		readonly target?: unknown;
	},
	action: FastKeyInputAction,
	dispatch: (input: FastInputDispatch) => boolean,
): boolean {
	if (event.code === "Escape") return false;
	if (isEditableElement(event.target) || isEditableElement(getGlobals().document?.activeElement)) {
		return false;
	}
	const keycode = domCodeToLinuxEvdevKeycode(event.code);
	if (keycode === undefined) return false;
	if (action === FastInputAction.key_down && event.repeat) {
		event.preventDefault();
		return true;
	}
	if (
		!dispatch({
			action,
			code: keycode,
			modifiers: computeFastInputModifiers(event),
			xNorm: 0,
			yNorm: 0,
		})
	) {
		return false;
	}
	event.preventDefault();
	return true;
}

function parseVideoChunkMeta(metaBytes: Uint8Array): DeviceVideoChunkMeta | undefined {
	if (metaBytes.byteLength === 0) return undefined;
	try {
		const parsed = deviceVideoChunkMetaSchema.safeParse(JSON.parse(textDecoder.decode(metaBytes)));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

export function resolveCodecString(
	codec: DeviceStreamCodec,
	payload: Uint8Array,
	meta: DeviceVideoChunkMeta | undefined,
): string {
	if (meta?.codecString) return meta.codecString;
	if (codec === "h264") return parseAnnexBH264CodecString(payload) ?? DEFAULT_H264_CODEC;
	if (codec === "av1") return DEFAULT_AV1_CODEC;
	return DEFAULT_HEVC_CODEC;
}

export class WebCodecsStreamPlayer {
	private canvas: CanvasLike | null = null;
	private configuredCodec: string | undefined;
	private configuredHeight: number | undefined;
	private configuredWidth: number | undefined;
	private ctx: Canvas2DContextLike | null = null;
	private decoder: VideoDecoderLike | null = null;
	private disposed = false;
	private hasKeyframe = false;
	private lastKeyframeRequestMs = Number.NEGATIVE_INFINITY;
	private latestPreviewSeq = 0;
	private readonly options: WebCodecsStreamPlayerOptions;

	public constructor(options: WebCodecsStreamPlayerOptions = {}) {
		this.options = options;
	}

	public attachCanvas(canvas: CanvasLike | null): void {
		this.canvas = canvas;
		this.ctx = canvas === null ? null : canvas.getContext("2d");
	}

	public handleVideoChunk(decoded: TskbDecodedFrame): void {
		if (this.disposed) return;
		const { codec, keyframe } = unpackVideoFlags(decoded.flags);
		if (codec === "jpeg") {
			void this.renderImageBytes(decoded.payload, "image/jpeg");
			return;
		}
		if (!this.hasKeyframe && !keyframe) return;
		if (
			!keyframe &&
			this.decoder !== null &&
			this.decoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE
		) {
			this.hasKeyframe = false;
			this.requestKeyframeThrottled();
			return;
		}
		const meta = parseVideoChunkMeta(decoded.metaBytes);
		if (keyframe) {
			const codecString = resolveCodecString(codec, decoded.payload, meta);
			const dimChanged =
				meta !== undefined &&
				(meta.width !== this.configuredWidth || meta.height !== this.configuredHeight);
			const needsCfg =
				this.decoder === null ||
				this.decoder.state !== "configured" ||
				codecString !== this.configuredCodec ||
				dimChanged;
			if (needsCfg && !this.configureDecoder(codecString, meta)) return;
			this.hasKeyframe = true;
		}
		if (this.decoder === null || this.decoder.state !== "configured") return;
		try {
			const chunk = this.createEncodedChunk({
				data: decoded.payload,
				timestamp: decoded.timestampUs,
				type: keyframe ? "key" : "delta",
			});
			this.decoder.decode(chunk);
		} catch (error) {
			this.hasKeyframe = false;
			this.requestKeyframeThrottled();
			this.options.onError?.(toError(error));
		}
	}

	public async handlePreviewImage(decoded: TskbDecodedFrame): Promise<void> {
		if (!this.disposed) {
			await this.renderImageBytes(decoded.payload, unpackImageFlags(decoded.flags).mimeType);
		}
	}

	public reset(): void {
		this.clearDecoderConfig();
		if (this.decoder !== null && this.decoder.state !== "closed") {
			try {
				this.decoder.reset();
			} catch {
				this.closeDecoder();
			}
		}
	}

	public dispose(): void {
		this.disposed = true;
		this.clearDecoderConfig();
		this.closeDecoder();
		this.canvas = null;
		this.ctx = null;
	}

	private clearDecoderConfig(): void {
		this.hasKeyframe = false;
		this.configuredCodec = undefined;
		this.configuredHeight = undefined;
		this.configuredWidth = undefined;
	}

	private configureDecoder(codec: string, meta: DeviceVideoChunkMeta | undefined): boolean {
		const decoder = this.ensureDecoder();
		if (decoder === null) return false;
		try {
			decoder.configure({
				codec,
				hardwareAcceleration: "prefer-hardware",
				optimizeForLatency: true,
			});
			this.configuredCodec = codec;
			this.configuredWidth = meta?.width;
			this.configuredHeight = meta?.height;
			return true;
		} catch (error) {
			this.options.onError?.(toError(error));
			return false;
		}
	}

	private ensureDecoder(): VideoDecoderLike | null {
		if (this.decoder !== null && this.decoder.state !== "closed") return this.decoder;
		const init: VideoDecoderInitLike = {
			error: (err) => {
				this.hasKeyframe = false;
				this.requestKeyframeThrottled();
				this.options.onError?.(toError(err));
			},
			output: (frame) => this.renderVideoFrame(frame),
		};
		if (this.options.createDecoder !== undefined) {
			return (this.decoder = this.options.createDecoder(init));
		}
		const DecoderCtor = getGlobals().VideoDecoder;
		return typeof DecoderCtor === "undefined" ? null : (this.decoder = new DecoderCtor(init));
	}

	private createEncodedChunk(init: EncodedVideoChunkInitLike): EncodedVideoChunkLike {
		if (this.options.createEncodedChunk !== undefined) return this.options.createEncodedChunk(init);
		const ChunkCtor = getGlobals().EncodedVideoChunk;
		if (typeof ChunkCtor === "undefined") throw new Error("EncodedVideoChunk is unavailable");
		return new ChunkCtor(init);
	}

	private drawToCanvas(image: VideoFrameLike | ImageBitmapLike, w: number, h: number): void {
		if (this.disposed || this.canvas === null || this.ctx === null) return;
		if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
			this.canvas.width = w;
			this.canvas.height = h;
		}
		this.ctx.drawImage(image, 0, 0);
	}

	private renderVideoFrame(frame: VideoFrameLike): void {
		try {
			const w = frame.displayWidth ?? frame.codedWidth ?? this.canvas?.width ?? 0;
			const h = frame.displayHeight ?? frame.codedHeight ?? this.canvas?.height ?? 0;
			this.drawToCanvas(frame, w, h);
		} finally {
			frame.close();
		}
	}

	private async renderImageBytes(payload: Uint8Array, mimeType: string): Promise<void> {
		if (this.disposed || payload.byteLength === 0) return;
		const createBitmap = this.options.createBitmap ?? getGlobals().createImageBitmap;
		if (typeof createBitmap !== "function") return;
		const seq = ++this.latestPreviewSeq;
		let bitmap: ImageBitmapLike | null = null;
		try {
			bitmap = await createBitmap(new Blob([new Uint8Array(payload)], { type: mimeType }));
			if (seq >= this.latestPreviewSeq) this.drawToCanvas(bitmap, bitmap.width, bitmap.height);
		} catch (error) {
			this.options.onError?.(toError(error));
		} finally {
			bitmap?.close();
		}
	}

	private requestKeyframeThrottled(): void {
		const now = this.options.now ? this.options.now() : Date.now();
		if (now - this.lastKeyframeRequestMs < KEYFRAME_REQUEST_COOLDOWN_MS) return;
		this.lastKeyframeRequestMs = now;
		this.options.onRequestKeyframe?.();
	}

	private closeDecoder(): void {
		const decoder = this.decoder;
		this.decoder = null;
		if (decoder !== null && decoder.state !== "closed") {
			try {
				decoder.close();
			} catch {}
		}
	}
}
