import type { PluginLiveServerSocketCloseEvent, PluginLiveServerSocketData } from "@tsukaima/sdk";
import { FrameDeltaGate } from "./frame-delta-gate.ts";
import type { RealtimeSessionModelBroker } from "./realtime-session-core.ts";

export const REALTIME_WS_TICK_INTERVAL_MS = 100;
export const REALTIME_WS_AUDIO_CHUNK_BYTES = 3_200;
export const REALTIME_WS_VIDEO_INTERVAL_TICKS = 10;
export const REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ = 24_000;
export const REALTIME_WS_OUTPUT_FORMAT = "s16le" as const;
export const REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES = 12_000;
export const REALTIME_WS_COMPLETE_DRAIN_MS = 3_000;
export const REALTIME_WS_MAX_RECONNECT_ATTEMPTS = 2;
export const REALTIME_WS_DEFAULT_VIDEO_MIME_TYPE = "image/jpeg";
export const REALTIME_WS_DEFAULT_VIDEO_STREAM_ID = "screen";

export type RealtimeWsDict = Record<string, unknown>;

export interface RealtimeWsBridgeScheduler {
	clearInterval(handle: unknown): void;
	clearTimeout(handle: unknown): void;
	setInterval(callback: () => void, intervalMs: number): unknown;
	setTimeout(callback: () => void, delayMs: number): unknown;
}

export const DEFAULT_REALTIME_WS_BRIDGE_SCHEDULER: RealtimeWsBridgeScheduler = {
	clearInterval(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>);
	},
	clearTimeout(handle) {
		clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
	setInterval(callback, intervalMs) {
		const handle = setInterval(callback, intervalMs);
		handle.unref?.();
		return handle;
	},
	setTimeout(callback, delayMs) {
		const handle = setTimeout(callback, delayMs);
		handle.unref?.();
		return handle;
	},
};

export interface RealtimeWsUsageSink {
	recordEvent(event: unknown): unknown;
}

export interface RealtimeWsFunctionCall {
	readonly arguments: RealtimeWsDict;
	readonly callId: string;
	readonly name: string;
}

export interface RealtimeWsFunctionResult {
	readonly isError: boolean;
	readonly result: RealtimeWsDict;
}

export type RealtimeWsFunctionCallHandler = (
	call: RealtimeWsFunctionCall,
) => RealtimeWsFunctionResult | RealtimeWsDict | Promise<RealtimeWsFunctionResult | RealtimeWsDict>;

export interface RealtimeWsVideoFrame {
	readonly data: Uint8Array | ArrayBuffer | string;
	readonly mimeType?: string | undefined;
	readonly streamId?: string | undefined;
}

export interface RealtimeWsOutputAudioState {
	readonly bufferedBytes: number;
	readonly format: typeof REALTIME_WS_OUTPUT_FORMAT;
	readonly initialized: boolean;
	readonly sampleRateHz: typeof REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ;
}

export interface RealtimeWsOutputAudioChunk {
	readonly bufferedBytes: number;
	readonly byteLength: number;
	readonly data: string;
	readonly droppedBytes: number;
	readonly format: typeof REALTIME_WS_OUTPUT_FORMAT;
	readonly initializedNow: boolean;
	readonly sampleRateHz: typeof REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ;
}

export interface RealtimeWsOutputInterrupted {
	readonly flushedBytes: number;
	readonly modelId: string;
}

export interface RealtimeWsCompleteResult {
	readonly cancelled: boolean;
	readonly completed: boolean;
}

export interface RealtimeWsTurnHandlers {
	readonly onClose?: ((event: PluginLiveServerSocketCloseEvent) => void) | undefined;
	readonly onError?: ((error: Error) => void) | undefined;
	readonly onEvent?: ((event: RealtimeWsDict) => void) | undefined;
	readonly onFunctionCall?: RealtimeWsFunctionCallHandler | undefined;
	readonly onOutputAudio?: ((chunk: RealtimeWsOutputAudioChunk) => void) | undefined;
	readonly onOutputInterrupted?: ((info: RealtimeWsOutputInterrupted) => void) | undefined;
}

export interface RealtimeWsBridgeOptions extends RealtimeWsTurnHandlers {
	readonly broker: Pick<RealtimeSessionModelBroker, "openLiveServerWebSocket">;
	readonly enableVideo?: boolean | undefined;
	readonly interactionId: string;
	readonly maxReconnectAttempts?: number | undefined;
	readonly modelId: string;
	readonly now?: (() => number) | undefined;
	readonly providerId?: string | undefined;
	readonly scheduler?: RealtimeWsBridgeScheduler | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly suppressDuplicateVideoFrames?: boolean | undefined;
	readonly usageTracker?: RealtimeWsUsageSink | undefined;
	/** Optional keep-alive video interval when `suppressDuplicateVideoFrames` is enabled. */
	readonly videoHeartbeatMs?: number | undefined;
}

export interface Deferred {
	readonly promise: Promise<void>;
	readonly reject: (reason?: unknown) => void;
	readonly resolve: () => void;
}

const DEFAULT_ERROR_CODE = "TOOL_INVOKE_FAILED";
const DEFAULT_ERROR_REASON = "Function call failed";
const TEXT_DECODER = new TextDecoder();

export function deferred(): Deferred {
	let resolve!: () => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = () => res();
		reject = rej;
	});
	void promise.catch(() => {});
	return { promise, reject, resolve };
}

export function isRecord(value: unknown): value is RealtimeWsDict {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function safeCall(task: () => void): void {
	try {
		task();
	} catch {}
}

export function decodeSocketData(data: PluginLiveServerSocketData): string | undefined {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return TEXT_DECODER.decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) return TEXT_DECODER.decode(data);
	return undefined;
}

export function toBase64(data: Uint8Array | ArrayBuffer | string): string {
	if (typeof data === "string") return data;
	return Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("base64");
}

export function base64ByteLength(data: string): number {
	return Buffer.from(data, "base64").byteLength;
}

function parseArguments(value: unknown): RealtimeWsDict {
	try {
		const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function parseFunctionCall(event: RealtimeWsDict): RealtimeWsFunctionCall {
	return {
		arguments: parseArguments(event.arguments),
		callId: typeof event.call_id === "string" ? event.call_id : "",
		name: typeof event.name === "string" ? event.name : "",
	};
}

function toRecord(value: unknown): RealtimeWsDict {
	if (isRecord(value)) return value;
	return value === undefined ? {} : { value };
}

export function normalizeHandlerResult(value: unknown): RealtimeWsFunctionResult {
	if (isRecord(value) && typeof value.isError === "boolean" && "result" in value) {
		return { isError: value.isError, result: toRecord(value.result) };
	}
	return { isError: false, result: toRecord(value) };
}

export function errorResult(error: unknown): RealtimeWsDict {
	const record = isRecord(error) ? error : {};
	let reason = typeof error === "string" ? error : DEFAULT_ERROR_REASON;
	if (typeof record.reason === "string") reason = record.reason;
	else if (typeof record.message === "string") reason = record.message;
	const code = typeof record.code === "string" ? record.code : DEFAULT_ERROR_CODE;
	return { aborted: true, code, reason };
}

export function readOutputAudioData(event: RealtimeWsDict): string | undefined {
	if (typeof event.data === "string") return event.data;
	if (isRecord(event.audio) && typeof event.audio.data === "string") return event.audio.data;
	return undefined;
}

export class AudioPcmQueue {
	readonly #chunks: Uint8Array[] = [];
	#offset = 0;
	#queuedBytes = 0;

	get queuedBytes(): number {
		return this.#queuedBytes;
	}

	push(data: Uint8Array | ArrayBuffer | string): void {
		const bytes =
			typeof data === "string"
				? Uint8Array.from(Buffer.from(data, "base64"))
				: Uint8Array.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
		if (bytes.byteLength === 0) return;
		this.#chunks.push(bytes);
		this.#queuedBytes += bytes.byteLength;
	}

	drainChunk(): Uint8Array {
		const chunk = new Uint8Array(REALTIME_WS_AUDIO_CHUNK_BYTES);
		let filled = 0;
		while (filled < chunk.byteLength && this.#chunks.length > 0) {
			const head = this.#chunks[0]!;
			const available = head.byteLength - this.#offset;
			const take = Math.min(available, chunk.byteLength - filled);
			chunk.set(head.subarray(this.#offset, this.#offset + take), filled);
			filled += take;
			this.#offset += take;
			this.#queuedBytes -= take;
			if (this.#offset >= head.byteLength) {
				this.#chunks.shift();
				this.#offset = 0;
			}
		}
		return chunk;
	}
}

export class VideoFrameTracker {
	readonly #gate: FrameDeltaGate | undefined;
	readonly #suppressDuplicates: boolean;
	#frame:
		| {
				readonly bytes: Uint8Array | undefined;
				readonly data: string;
				readonly mimeType: string;
				readonly streamId: string;
		  }
		| undefined;
	#frameSeq = 0;
	#lastSent:
		| { readonly data: string; readonly mimeType: string; readonly streamId: string }
		| undefined;
	#reconnectDirty = false;

	constructor(suppressDuplicates: boolean, videoHeartbeatMs = 0) {
		this.#suppressDuplicates = suppressDuplicates;
		this.#gate = suppressDuplicates
			? new FrameDeltaGate({ heartbeatMs: videoHeartbeatMs, minIntervalMs: 0 })
			: undefined;
	}

	set(frame: RealtimeWsVideoFrame): void {
		const data = toBase64(frame.data);
		if (data.length === 0) return;
		const mimeType = frame.mimeType?.trim() || REALTIME_WS_DEFAULT_VIDEO_MIME_TYPE;
		const streamId = frame.streamId?.trim() || REALTIME_WS_DEFAULT_VIDEO_STREAM_ID;
		const bytes = this.#suppressDuplicates ? Buffer.from(data, "base64") : undefined;
		this.#frame = { bytes, data, mimeType, streamId };
	}

	clear(): void {
		this.#frame = undefined;
		this.#lastSent = undefined;
		this.#reconnectDirty = false;
		this.#gate?.reset("privacy_restore");
	}

	markReconnect(): void {
		this.#lastSent = undefined;
		this.#reconnectDirty = true;
		this.#gate?.reset("reconnect");
	}

	nextFrameToSend(
		nowMs = Date.now(),
	): { readonly data: string; readonly mimeType: string; readonly streamId: string } | undefined {
		const frame = this.#frame;
		if (frame === undefined) return undefined;
		if (!this.#suppressDuplicates) {
			this.#reconnectDirty = false;
			return { data: frame.data, mimeType: frame.mimeType, streamId: frame.streamId };
		}
		const sameAsLast =
			!this.#reconnectDirty &&
			this.#lastSent !== undefined &&
			this.#lastSent.data === frame.data &&
			this.#lastSent.mimeType === frame.mimeType &&
			this.#lastSent.streamId === frame.streamId;
		this.#frameSeq += 1;
		const decision = this.#gate!.evaluate({
			actionTriggered: !sameAsLast && this.#lastSent !== undefined,
			activeAppId: frame.streamId,
			capturedAtMs: nowMs,
			focusWindowHash: frame.mimeType,
			frameSeq: this.#frameSeq,
			imageBytes: frame.bytes ?? Buffer.alloc(0),
		});
		if (!decision.shouldPush) return undefined;
		this.#reconnectDirty = false;
		this.#lastSent = { data: frame.data, mimeType: frame.mimeType, streamId: frame.streamId };
		return this.#lastSent;
	}
}

export class OutputAudioBuffer {
	readonly #capBuffer: boolean;
	#bufferedBytes = 0;
	#initialized = false;

	constructor(capBuffer: boolean) {
		this.#capBuffer = capBuffer;
	}

	get state(): RealtimeWsOutputAudioState {
		return Object.freeze({
			bufferedBytes: this.#bufferedBytes,
			format: REALTIME_WS_OUTPUT_FORMAT,
			initialized: this.#initialized,
			sampleRateHz: REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ,
		});
	}

	append(event: RealtimeWsDict): RealtimeWsOutputAudioChunk {
		const data = readOutputAudioData(event);
		const byteLength = data === undefined ? 0 : base64ByteLength(data);
		const initializedNow = !this.#initialized;
		this.#initialized = true;
		let droppedBytes = 0;
		let nextBuffered = this.#bufferedBytes + byteLength;
		if (this.#capBuffer && nextBuffered > REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES) {
			droppedBytes = nextBuffered - REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES;
			nextBuffered = REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES;
		}
		this.#bufferedBytes = nextBuffered;
		return {
			bufferedBytes: nextBuffered,
			byteLength,
			data: data ?? "",
			droppedBytes,
			format: REALTIME_WS_OUTPUT_FORMAT,
			initializedNow,
			sampleRateHz: REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ,
		};
	}

	flush(): number {
		const flushedBytes = this.#bufferedBytes;
		this.#bufferedBytes = 0;
		return flushedBytes;
	}
}
