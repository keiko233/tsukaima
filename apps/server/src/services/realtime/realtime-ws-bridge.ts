import type {
	PluginLiveServerSocketCloseEvent,
	PluginLiveServerSocketData,
	PluginLiveServerWebSocket,
} from "@tsukaima/sdk";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_CANCEL_EVENT,
	GEMINI_LIVE_CONNECT_EVENT,
	GEMINI_LIVE_CONNECTED_EVENT,
} from "../ai-provider-live-gemini.ts";
import {
	base64ByteLength,
	DEFAULT_REALTIME_WS_BRIDGE_SCHEDULER,
	decodeSocketData,
	deferred,
	errorResult,
	isRecord,
	normalizeHandlerResult,
	parseFunctionCall,
	readOutputAudioData,
	REALTIME_WS_AUDIO_CHUNK_BYTES,
	REALTIME_WS_COMPLETE_DRAIN_MS,
	REALTIME_WS_DEFAULT_VIDEO_MIME_TYPE,
	REALTIME_WS_DEFAULT_VIDEO_STREAM_ID,
	REALTIME_WS_OUTPUT_FORMAT,
	REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES,
	REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ,
	REALTIME_WS_TICK_INTERVAL_MS,
	REALTIME_WS_VIDEO_INTERVAL_TICKS,
	safeCall,
	toBase64,
	type Deferred,
	type RealtimeWsBridgeOptions,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsCompleteResult,
	type RealtimeWsDict,
	type RealtimeWsFunctionCall,
	type RealtimeWsFunctionResult,
	type RealtimeWsOutputAudioChunk,
	type RealtimeWsOutputAudioState,
	type RealtimeWsUsageSink,
	type RealtimeWsVideoFrame,
} from "./realtime-ws-wire.ts";

export {
	REALTIME_WS_AUDIO_CHUNK_BYTES,
	REALTIME_WS_COMPLETE_DRAIN_MS,
	REALTIME_WS_DEFAULT_VIDEO_MIME_TYPE,
	REALTIME_WS_DEFAULT_VIDEO_STREAM_ID,
	REALTIME_WS_OUTPUT_FORMAT,
	REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES,
	REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ,
	REALTIME_WS_TICK_INTERVAL_MS,
	REALTIME_WS_VIDEO_INTERVAL_TICKS,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsBridgeOptions,
	type RealtimeWsCompleteResult,
	type RealtimeWsDict,
	type RealtimeWsFunctionCall,
	type RealtimeWsFunctionCallHandler,
	type RealtimeWsFunctionResult,
	type RealtimeWsOutputAudioChunk,
	type RealtimeWsOutputAudioState,
	type RealtimeWsOutputInterrupted,
	type RealtimeWsUsageSink,
	type RealtimeWsVideoFrame,
} from "./realtime-ws-wire.ts";

/**
 * Server-owned bridge for the `server_ws` transport. It opens the Gemini Live WebSocket, performs
 * `interaction.connect` -> `interaction.connected` handshake gating, muxes client PCM into
 * unbroken 100 ms / 3,200-byte `input.audio.append` chunks padded with `0x00` silence, sends the
 * latest video frame at 1 FPS, closes every `function_call` with a matching `function_result`,
 * forwards usage to the session usage tracker, and implements `detach` vs `complete` lifecycles.
 */
export class RealtimeWsBridge {
	readonly #broker: RealtimeWsBridgeOptions["broker"];
	readonly #enableVideo: boolean;
	readonly #interactionId: string;
	readonly #isLive1: boolean;
	readonly #modelId: string;
	readonly #onClose: RealtimeWsBridgeOptions["onClose"];
	readonly #onError: RealtimeWsBridgeOptions["onError"];
	readonly #onEvent: RealtimeWsBridgeOptions["onEvent"];
	readonly #onFunctionCall: RealtimeWsBridgeOptions["onFunctionCall"];
	readonly #onOutputAudio: RealtimeWsBridgeOptions["onOutputAudio"];
	readonly #onOutputInterrupted: RealtimeWsBridgeOptions["onOutputInterrupted"];
	readonly #providerId: string | undefined;
	readonly #scheduler: RealtimeWsBridgeScheduler;
	readonly #signal: AbortSignal | undefined;
	readonly #usageTracker: RealtimeWsUsageSink | undefined;
	readonly #audioQueue: Uint8Array[] = [];
	readonly #pendingResults: RealtimeWsDict[] = [];
	readonly #output = { bufferedBytes: 0, initialized: false };
	#audioOffset = 0;
	#audioQueuedBytes = 0;
	#closed = false;
	#completePromise: Promise<RealtimeWsCompleteResult> | undefined;
	#completionSeen = false;
	#completionWaiter: Deferred | undefined;
	#connectPromise: Promise<void> | undefined;
	#connectWaiter: Deferred | undefined;
	#connected = false;
	#socket: PluginLiveServerWebSocket | undefined;
	#tickCount = 0;
	#ticker: unknown;
	#videoFrame:
		| { readonly data: string; readonly mimeType: string; readonly streamId: string }
		| undefined;

	constructor(options: RealtimeWsBridgeOptions) {
		this.#broker = options.broker;
		this.#enableVideo = options.enableVideo !== false;
		this.#interactionId = options.interactionId;
		this.#isLive1 = options.modelId === GEMINI_LIVE_1_MODEL;
		this.#modelId = options.modelId;
		this.#onClose = options.onClose;
		this.#onError = options.onError;
		this.#onEvent = options.onEvent;
		this.#onFunctionCall = options.onFunctionCall;
		this.#onOutputAudio = options.onOutputAudio;
		this.#onOutputInterrupted = options.onOutputInterrupted;
		this.#providerId = options.providerId;
		this.#scheduler = options.scheduler ?? DEFAULT_REALTIME_WS_BRIDGE_SCHEDULER;
		this.#signal = options.signal;
		this.#usageTracker = options.usageTracker;
	}

	get connected(): boolean {
		return this.#connected;
	}

	get closed(): boolean {
		return this.#closed;
	}

	get queuedAudioBytes(): number {
		return this.#audioQueuedBytes;
	}

	get outputAudioState(): RealtimeWsOutputAudioState {
		return Object.freeze({
			bufferedBytes: this.#output.bufferedBytes,
			format: REALTIME_WS_OUTPUT_FORMAT,
			initialized: this.#output.initialized,
			sampleRateHz: REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ,
		});
	}

	/** Opens the provider socket, sends `interaction.connect`, and resolves on `interaction.connected`. */
	connect(): Promise<void> {
		if (this.#connected && !this.#closed) return Promise.resolve();
		this.#connectPromise ??= this.#performConnect();
		return this.#connectPromise;
	}

	/** Queues client PCM (raw bytes or base64) for the next 100 ms muxer tick. */
	pushClientAudio(data: Uint8Array | ArrayBuffer | string): void {
		if (this.#closed) return;
		const bytes =
			typeof data === "string"
				? Uint8Array.from(Buffer.from(data, "base64"))
				: Uint8Array.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
		if (bytes.byteLength === 0) return;
		this.#audioQueue.push(bytes);
		this.#audioQueuedBytes += bytes.byteLength;
	}

	/** Replaces the latest video frame; the bridge sends it on each 1 FPS tick. */
	pushVideoFrame(frame: RealtimeWsVideoFrame): void {
		if (this.#closed) return;
		const data = toBase64(frame.data);
		if (data.length === 0) return;
		this.#videoFrame = {
			data,
			mimeType: frame.mimeType?.trim() || REALTIME_WS_DEFAULT_VIDEO_MIME_TYPE,
			streamId: frame.streamId?.trim() || REALTIME_WS_DEFAULT_VIDEO_STREAM_ID,
		};
	}

	clearVideoFrame(): void {
		this.#videoFrame = undefined;
	}

	/** Sends `interaction.disconnect` and closes the socket without waiting for completion. */
	async detach(): Promise<void> {
		if (this.#closed) return;
		if (this.#connected) this.#sendJson({ event_type: "interaction.disconnect" });
		this.#closeLocal(1000, "detached");
	}

	/**
	 * Sends `interaction.complete`, drains `interaction.completed` for up to 3,000 ms, then falls
	 * back to `interaction.cancel` when the server does not confirm completion in time.
	 */
	complete(): Promise<RealtimeWsCompleteResult> {
		this.#completePromise ??= this.#performComplete();
		return this.#completePromise;
	}

	async #performConnect(): Promise<void> {
		if (this.#closed) throw new Error("REALTIME_WS_CLOSED");
		const waiter = deferred();
		this.#connectWaiter = waiter;
		let socket: PluginLiveServerWebSocket;
		try {
			socket = await this.#broker.openLiveServerWebSocket({
				interactionId: this.#interactionId,
				onClose: (event) => this.#handleSocketClose(event),
				onError: (error) => this.#handleSocketError(error),
				onMessage: (data) => this.#handleSocketData(data),
				...(this.#providerId === undefined ? {} : { providerId: this.#providerId }),
				...(this.#signal === undefined ? {} : { signal: this.#signal }),
			});
		} catch (error) {
			this.#connectWaiter = undefined;
			throw error;
		}
		if (this.#closed) {
			safeCall(() => socket.close(1000, "closed"));
			throw new Error("REALTIME_WS_CLOSED");
		}
		this.#socket = socket;
		this.#sendJson({ event_type: GEMINI_LIVE_CONNECT_EVENT, id: this.#interactionId });
		await waiter.promise;
	}

	async #performComplete(): Promise<RealtimeWsCompleteResult> {
		this.#stopTicker();
		if (this.#completionSeen) {
			this.#closeLocal(1000, "completed");
			return { cancelled: false, completed: true };
		}
		if (this.#closed || this.#socket === undefined || !this.#connected) {
			this.#closeLocal(1000, "completed");
			return { cancelled: false, completed: false };
		}
		const waiter = deferred();
		this.#completionWaiter = waiter;
		if (!this.#sendJson({ event_type: "interaction.complete" })) {
			this.#completionWaiter = undefined;
			this.#closeLocal(1000, "completed");
			return { cancelled: false, completed: this.#completionSeen };
		}
		let timer: unknown;
		const timedOut = await Promise.race([
			waiter.promise.then(() => false),
			new Promise<boolean>((resolve) => {
				timer = this.#scheduler.setTimeout(() => resolve(true), REALTIME_WS_COMPLETE_DRAIN_MS);
			}),
		]).finally(() => {
			if (timer !== undefined) this.#scheduler.clearTimeout(timer);
		});
		this.#completionWaiter = undefined;
		if (this.#completionSeen) {
			this.#closeLocal(1000, "completed");
			return { cancelled: false, completed: true };
		}
		if (timedOut && !this.#closed) {
			this.#sendJson({ event_type: GEMINI_LIVE_CANCEL_EVENT });
			this.#closeLocal(1000, "cancelled");
			return { cancelled: true, completed: false };
		}
		this.#closeLocal(1000, "closed");
		return { cancelled: false, completed: false };
	}

	#handleSocketData(data: PluginLiveServerSocketData): void {
		const text = decodeSocketData(data);
		if (text === undefined) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return;
		}
		if (isRecord(parsed)) this.#handleIncomingEvent(parsed);
	}

	#handleIncomingEvent(event: RealtimeWsDict): void {
		const type =
			typeof event.event_type === "string"
				? event.event_type
				: typeof event.type === "string"
					? event.type
					: undefined;
		safeCall(() => this.#usageTracker?.recordEvent(event));
		if (type === GEMINI_LIVE_CONNECTED_EVENT) {
			if (!this.#connected && !this.#closed) {
				this.#connected = true;
				const waiter = this.#connectWaiter;
				this.#connectWaiter = undefined;
				waiter?.resolve();
				this.#flushPendingResults();
				this.#startTicker();
			}
		} else if (type === "interaction.completed") {
			this.#completionSeen = true;
			this.#stopTicker();
			this.#completionWaiter?.resolve();
		} else if (type === "function_call") {
			void this.#invokeFunctionCall(parseFunctionCall(event));
		} else if (type === "output.audio.append") {
			this.#handleOutputAudio(event);
		} else if (type === "output.interrupted") {
			this.#handleOutputInterrupted();
		}
		safeCall(() => this.#onEvent?.(event));
	}

	#handleOutputAudio(event: RealtimeWsDict): void {
		const data = readOutputAudioData(event);
		const byteLength = data === undefined ? 0 : base64ByteLength(data);
		const initializedNow = !this.#output.initialized;
		this.#output.initialized = true;
		let droppedBytes = 0;
		let nextBuffered = this.#output.bufferedBytes + byteLength;
		if (!this.#isLive1 && nextBuffered > REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES) {
			droppedBytes = nextBuffered - REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES;
			nextBuffered = REALTIME_WS_OUTPUT_MAX_BUFFER_BYTES;
		}
		this.#output.bufferedBytes = nextBuffered;
		const chunk: RealtimeWsOutputAudioChunk = {
			bufferedBytes: nextBuffered,
			byteLength,
			data: data ?? "",
			droppedBytes,
			format: REALTIME_WS_OUTPUT_FORMAT,
			initializedNow,
			sampleRateHz: REALTIME_WS_OUTPUT_SAMPLE_RATE_HZ,
		};
		safeCall(() => this.#onOutputAudio?.(chunk));
	}

	#handleOutputInterrupted(): void {
		if (!this.#isLive1) return;
		const flushedBytes = this.#output.bufferedBytes;
		this.#output.bufferedBytes = 0;
		safeCall(() => this.#onOutputInterrupted?.({ flushedBytes, modelId: this.#modelId }));
	}

	async #invokeFunctionCall(call: RealtimeWsFunctionCall): Promise<void> {
		let outcome: RealtimeWsFunctionResult;
		const handler = this.#onFunctionCall;
		if (handler === undefined) {
			outcome = {
				isError: true,
				result: {
					aborted: true,
					code: "TOOL_INVOKE_FAILED",
					reason: "Realtime function call handler is not configured",
				},
			};
		} else {
			try {
				outcome = normalizeHandlerResult(await handler(call));
			} catch (error) {
				outcome = { isError: true, result: errorResult(error) };
			}
		}
		const message: RealtimeWsDict = {
			event_type: "function_result",
			call_id: call.callId,
			name: call.name,
			is_error: outcome.isError,
			result: outcome.result,
		};
		if (this.#sendJson(message)) return;
		if (!this.#closed) this.#pendingResults.push(message);
	}

	#handleSocketError(error: Error): void {
		if (!this.#connected) {
			const waiter = this.#connectWaiter;
			this.#connectWaiter = undefined;
			waiter?.reject(error);
		}
		safeCall(() => this.#onError?.(error));
	}

	#handleSocketClose(event: PluginLiveServerSocketCloseEvent): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#connected = false;
		this.#stopTicker();
		const connectWaiter = this.#connectWaiter;
		this.#connectWaiter = undefined;
		connectWaiter?.reject(new Error("REALTIME_WS_CLOSED"));
		const completionWaiter = this.#completionWaiter;
		this.#completionWaiter = undefined;
		completionWaiter?.resolve();
		this.#socket = undefined;
		this.#pendingResults.length = 0;
		safeCall(() => this.#onClose?.(event));
	}

	#closeLocal(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#connected = false;
		this.#stopTicker();
		const connectWaiter = this.#connectWaiter;
		this.#connectWaiter = undefined;
		connectWaiter?.reject(new Error(`REALTIME_WS_${reason.toUpperCase()}`));
		const completionWaiter = this.#completionWaiter;
		this.#completionWaiter = undefined;
		completionWaiter?.resolve();
		this.#pendingResults.length = 0;
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket !== undefined) safeCall(() => socket.close(code, reason));
	}

	#startTicker(): void {
		if (this.#ticker !== undefined || !this.#connected || this.#closed) return;
		this.#tickCount = 0;
		this.#ticker = this.#scheduler.setInterval(() => {
			this.#onTick();
		}, REALTIME_WS_TICK_INTERVAL_MS);
	}

	#stopTicker(): void {
		if (this.#ticker === undefined) return;
		this.#scheduler.clearInterval(this.#ticker);
		this.#ticker = undefined;
	}

	#onTick(): void {
		if (!this.#connected || this.#closed) return;
		this.#tickCount += 1;
		const pcm = this.#drainAudioChunk();
		this.#sendJson({
			event_type: "input.audio.append",
			data: Buffer.from(pcm).toString("base64"),
		});
		if (
			this.#enableVideo &&
			this.#videoFrame !== undefined &&
			this.#tickCount % REALTIME_WS_VIDEO_INTERVAL_TICKS === 0
		) {
			this.#sendJson({
				event_type: "input.video.append",
				data: this.#videoFrame.data,
				mime_type: this.#videoFrame.mimeType,
				stream_id: this.#videoFrame.streamId,
			});
		}
	}

	#drainAudioChunk(): Uint8Array {
		const chunk = new Uint8Array(REALTIME_WS_AUDIO_CHUNK_BYTES);
		let filled = 0;
		while (filled < chunk.byteLength && this.#audioQueue.length > 0) {
			const head = this.#audioQueue[0]!;
			const available = head.byteLength - this.#audioOffset;
			const take = Math.min(available, chunk.byteLength - filled);
			chunk.set(head.subarray(this.#audioOffset, this.#audioOffset + take), filled);
			filled += take;
			this.#audioOffset += take;
			this.#audioQueuedBytes -= take;
			if (this.#audioOffset >= head.byteLength) {
				this.#audioQueue.shift();
				this.#audioOffset = 0;
			}
		}
		return chunk;
	}

	#sendJson(event: RealtimeWsDict): boolean {
		const socket = this.#socket;
		if (socket === undefined || this.#closed) return false;
		try {
			socket.send(JSON.stringify(event));
			return true;
		} catch {
			return false;
		}
	}

	#flushPendingResults(): void {
		while (this.#pendingResults.length > 0) {
			const next = this.#pendingResults.shift()!;
			if (this.#sendJson(next)) continue;
			this.#pendingResults.unshift(next);
			return;
		}
	}
}
