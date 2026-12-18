import type { PluginLiveServerSocketCloseEvent, PluginLiveServerSocketData } from "@tsukaima/sdk";
import type { RealtimeSessionModelBroker } from "./realtime-session-core.ts";

export const REALTIME_WS_TICK_INTERVAL_MS = 100;
export const REALTIME_WS_AUDIO_CHUNK_BYTES = 3_200;
export const REALTIME_WS_VIDEO_INTERVAL_TICKS = 10;
export const REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ = 24_000;
export const REALTIME_WS_OUTPUT_FORMAT = "s16le" as const;
export const REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES = 12_000;
export const REALTIME_WS_COMPLETE_DRAIN_MS = 3_000;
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

export interface RealtimeWsBridgeOptions {
	readonly broker: Pick<RealtimeSessionModelBroker, "openLiveServerWebSocket">;
	readonly enableVideo?: boolean | undefined;
	readonly interactionId: string;
	readonly modelId: string;
	readonly onClose?: ((event: PluginLiveServerSocketCloseEvent) => void) | undefined;
	readonly onError?: ((error: Error) => void) | undefined;
	readonly onEvent?: ((event: RealtimeWsDict) => void) | undefined;
	readonly onFunctionCall?: RealtimeWsFunctionCallHandler | undefined;
	readonly onOutputAudio?: ((chunk: RealtimeWsOutputAudioChunk) => void) | undefined;
	readonly onOutputInterrupted?: ((info: RealtimeWsOutputInterrupted) => void) | undefined;
	readonly providerId?: string | undefined;
	readonly scheduler?: RealtimeWsBridgeScheduler | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly usageTracker?: RealtimeWsUsageSink | undefined;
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
