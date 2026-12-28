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
	AudioPcmQueue,
	DEFAULT_REALTIME_WS_BRIDGE_SCHEDULER,
	decodeSocketData,
	deferred,
	errorResult,
	isRecord,
	normalizeHandlerResult,
	OutputAudioBuffer,
	parseFunctionCall,
	REALTIME_WS_COMPLETE_DRAIN_MS,
	REALTIME_WS_MAX_RECONNECT_ATTEMPTS,
	REALTIME_WS_TICK_INTERVAL_MS,
	REALTIME_WS_VIDEO_INTERVAL_TICKS,
	safeCall,
	VideoFrameTracker,
	type Deferred,
	type RealtimeWsBridgeOptions,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsCompleteResult,
	type RealtimeWsDict,
	type RealtimeWsFunctionCall,
	type RealtimeWsFunctionResult,
	type RealtimeWsOutputAudioState,
	type RealtimeWsTurnHandlers,
	type RealtimeWsUsageSink,
	type RealtimeWsVideoFrame,
} from "./realtime-ws-wire.ts";

export {
	REALTIME_WS_AUDIO_CHUNK_BYTES,
	REALTIME_WS_COMPLETE_DRAIN_MS,
	REALTIME_WS_DEFAULT_VIDEO_MIME_TYPE,
	REALTIME_WS_DEFAULT_VIDEO_STREAM_ID,
	REALTIME_WS_MAX_RECONNECT_ATTEMPTS,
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
	type RealtimeWsTurnHandlers,
	type RealtimeWsUsageSink,
	type RealtimeWsVideoFrame,
} from "./realtime-ws-wire.ts";

/**
 * Server-owned bridge for the `server_ws` transport. Performs `interaction.connect` ->
 * `interaction.connected` gating, muxes client PCM into 100 ms / 3,200-byte chunks, streams
 * 1 FPS video frames (with optional FrameDeltaGate suppression), pairs every `function_call`
 * with `function_result`, supports discrete text turns and same-`interaction.id` reconnection
 * on `interaction.requires_reconnection`, and handles `detach` vs `complete` lifecycles.
 */
export class RealtimeWsBridge {
	readonly #broker: RealtimeWsBridgeOptions["broker"];
	readonly #enableVideo: boolean;
	readonly #interactionId: string;
	readonly #isLive1: boolean;
	readonly #maxReconnectAttempts: number;
	readonly #modelId: string;
	readonly #now: () => number;
	readonly #providerId: string | undefined;
	readonly #scheduler: RealtimeWsBridgeScheduler;
	readonly #signal: AbortSignal | undefined;
	readonly #usageTracker: RealtimeWsUsageSink | undefined;
	readonly #audio = new AudioPcmQueue();
	readonly #video: VideoFrameTracker;
	readonly #pendingResults: RealtimeWsDict[] = [];
	readonly #output: OutputAudioBuffer;
	#handlers: RealtimeWsTurnHandlers;
	#closed = false;
	#completing = false;
	#completePromise: Promise<RealtimeWsCompleteResult> | undefined;
	#completionSeen = false;
	#completionWaiter: Deferred | undefined;
	#connectPromise: Promise<void> | undefined;
	#connectWaiter: Deferred | undefined;
	#connected = false;
	#reconnecting = false;
	#socket: PluginLiveServerWebSocket | undefined;
	#socketGen = 0;
	#tickCount = 0;
	#ticker: unknown;

	constructor(options: RealtimeWsBridgeOptions) {
		this.#broker = options.broker;
		this.#enableVideo = options.enableVideo !== false;
		this.#interactionId = options.interactionId;
		this.#isLive1 = options.modelId === GEMINI_LIVE_1_MODEL;
		this.#maxReconnectAttempts = Math.max(
			0,
			Math.trunc(options.maxReconnectAttempts ?? REALTIME_WS_MAX_RECONNECT_ATTEMPTS),
		);
		this.#modelId = options.modelId;
		this.#now = options.now ?? Date.now;
		this.#output = new OutputAudioBuffer(!this.#isLive1);
		this.#providerId = options.providerId;
		this.#scheduler = options.scheduler ?? DEFAULT_REALTIME_WS_BRIDGE_SCHEDULER;
		this.#signal = options.signal;
		this.#usageTracker = options.usageTracker;
		this.#video = new VideoFrameTracker(
			options.suppressDuplicateVideoFrames === true,
			options.videoHeartbeatMs ?? 0,
		);
		this.#handlers = {
			onClose: options.onClose,
			onError: options.onError,
			onEvent: options.onEvent,
			onFunctionCall: options.onFunctionCall,
			onOutputAudio: options.onOutputAudio,
			onOutputInterrupted: options.onOutputInterrupted,
		};
	}

	get connected(): boolean {
		return this.#connected;
	}
	get closed(): boolean {
		return this.#closed;
	}
	get reconnecting(): boolean {
		return this.#reconnecting;
	}
	get interactionId(): string {
		return this.#interactionId;
	}
	get modelId(): string {
		return this.#modelId;
	}
	get providerId(): string | undefined {
		return this.#providerId;
	}
	get queuedAudioBytes(): number {
		return this.#audio.queuedBytes;
	}
	get outputAudioState(): RealtimeWsOutputAudioState {
		return this.#output.state;
	}

	/** Replaces per-turn event callbacks when reusing a warm pooled bridge across Goal steps. */
	setTurnHandlers(handlers: RealtimeWsTurnHandlers): void {
		this.#handlers = handlers;
	}

	/** Sends a discrete text turn over an active session (used by warm `gemini-live-1` reuse). */
	sendTextInput(text: string): boolean {
		if (this.#closed || !this.#connected || text.length === 0) return false;
		return this.#sendJson({ event_type: "input", content: [{ type: "text", text }] });
	}

	/** Opens the provider socket, sends `interaction.connect`, and resolves on `interaction.connected`. */
	connect(): Promise<void> {
		if (this.#connected && !this.#closed) return Promise.resolve();
		this.#connectPromise ??= this.#openAndConnect();
		return this.#connectPromise;
	}

	/** Queues client PCM (raw bytes or base64) for the next 100 ms muxer tick. */
	pushClientAudio(data: Uint8Array | ArrayBuffer | string): void {
		if (!this.#closed) this.#audio.push(data);
	}

	/** Replaces the latest video frame; the bridge sends it on each 1 FPS tick. */
	pushVideoFrame(frame: RealtimeWsVideoFrame): void {
		if (!this.#closed) this.#video.set(frame);
	}

	/** Immediately sends any pending new/dirty video frame before a discrete text turn. */
	flushVideoFrameNow(): boolean {
		if (!this.#enableVideo || !this.#connected || this.#closed) return false;
		const frame = this.#video.nextFrameToSend(this.#now());
		if (frame === undefined) return false;
		return this.#sendJson({
			event_type: "input.video.append",
			data: frame.data,
			mime_type: frame.mimeType,
			stream_id: frame.streamId,
		});
	}

	clearVideoFrame(): void {
		this.#video.clear();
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

	async #openAndConnect(): Promise<void> {
		if (this.#closed) throw new Error("REALTIME_WS_CLOSED");
		const gen = ++this.#socketGen;
		const waiter = deferred();
		this.#connectWaiter = waiter;
		let socket: PluginLiveServerWebSocket;
		try {
			socket = await this.#broker.openLiveServerWebSocket({
				interactionId: this.#interactionId,
				onClose: (event) => this.#handleSocketClose(event, gen),
				onError: (error) => this.#handleSocketError(error, gen),
				onMessage: (data) => this.#handleSocketData(data, gen),
				...(this.#providerId === undefined ? {} : { providerId: this.#providerId }),
				...(this.#signal === undefined ? {} : { signal: this.#signal }),
			});
		} catch (error) {
			if (this.#connectWaiter === waiter) this.#connectWaiter = undefined;
			throw error;
		}
		if (this.#closed || gen !== this.#socketGen) {
			safeCall(() => socket.close(1000, "closed"));
			throw new Error("REALTIME_WS_CLOSED");
		}
		this.#socket = socket;
		this.#sendJson({ event_type: GEMINI_LIVE_CONNECT_EVENT, id: this.#interactionId });
		await waiter.promise;
	}

	async #performReconnect(): Promise<void> {
		if (this.#reconnecting || this.#closed || this.#completing || this.#completionSeen) return;
		this.#reconnecting = true;
		this.#connected = false;
		this.#stopTicker();
		this.#video.markReconnect();
		const oldSocket = this.#socket;
		this.#socket = undefined;
		this.#socketGen += 1;
		if (oldSocket !== undefined) safeCall(() => oldSocket.close(1000, "reconnecting"));

		for (let attempt = 0; attempt < this.#maxReconnectAttempts; attempt += 1) {
			if (this.#closed || this.#completing || this.#completionSeen || this.#signal?.aborted) {
				this.#reconnecting = false;
				return;
			}
			try {
				await this.#openAndConnect();
				this.#reconnecting = false;
				return;
			} catch {
				this.#discardSocket("reconnect_retry");
			}
		}
		this.#reconnecting = false;
		if (this.#closed || this.#completing || this.#completionSeen) return;
		this.#closeLocal(1006, "reconnect_failed");
		safeCall(() => this.#handlers.onClose?.({ code: 1006, reason: "reconnect_failed" }));
	}

	async #performComplete(): Promise<RealtimeWsCompleteResult> {
		this.#completing = true;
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

	#handleSocketData(data: PluginLiveServerSocketData, gen: number): void {
		if (gen !== this.#socketGen) return;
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
			const chunk = this.#output.append(event);
			safeCall(() => this.#handlers.onOutputAudio?.(chunk));
		} else if (type === "output.interrupted") {
			if (!this.#isLive1) return;
			const flushedBytes = this.#output.flush();
			safeCall(() =>
				this.#handlers.onOutputInterrupted?.({ flushedBytes, modelId: this.#modelId }),
			);
		} else if (type === "interaction.requires_reconnection") {
			safeCall(() => this.#handlers.onEvent?.(event));
			void this.#performReconnect();
			return;
		}
		safeCall(() => this.#handlers.onEvent?.(event));
	}

	async #invokeFunctionCall(call: RealtimeWsFunctionCall): Promise<void> {
		let outcome: RealtimeWsFunctionResult;
		const handler = this.#handlers.onFunctionCall;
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

	#handleSocketError(error: Error, gen: number): void {
		if (gen !== this.#socketGen) return;
		if (!this.#connected) {
			const waiter = this.#connectWaiter;
			this.#connectWaiter = undefined;
			waiter?.reject(error);
			if (this.#reconnecting) return;
		}
		safeCall(() => this.#handlers.onError?.(error));
	}

	#handleSocketClose(event: PluginLiveServerSocketCloseEvent, gen: number): void {
		if (gen !== this.#socketGen || this.#closed) return;
		if (this.#reconnecting) {
			const waiter = this.#connectWaiter;
			this.#connectWaiter = undefined;
			waiter?.reject(new Error("REALTIME_WS_CLOSED"));
			return;
		}
		this.#closeLocal(event.code, "closed", false);
		safeCall(() => this.#handlers.onClose?.(event));
	}

	#closeLocal(code: number, reason: string, closeSocket = true): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#connected = false;
		this.#reconnecting = false;
		this.#stopTicker();
		const connectWaiter = this.#connectWaiter;
		this.#connectWaiter = undefined;
		connectWaiter?.reject(
			new Error(reason === "closed" ? "REALTIME_WS_CLOSED" : `REALTIME_WS_${reason.toUpperCase()}`),
		);
		const completionWaiter = this.#completionWaiter;
		this.#completionWaiter = undefined;
		completionWaiter?.resolve();
		this.#pendingResults.length = 0;
		const socket = this.#socket;
		this.#socket = undefined;
		if (closeSocket && socket !== undefined) safeCall(() => socket.close(code, reason));
	}

	#startTicker(): void {
		if (this.#ticker !== undefined || !this.#connected || this.#closed) return;
		this.#tickCount = 0;
		this.#ticker = this.#scheduler.setInterval(() => this.#onTick(), REALTIME_WS_TICK_INTERVAL_MS);
	}

	#stopTicker(): void {
		if (this.#ticker === undefined) return;
		this.#scheduler.clearInterval(this.#ticker);
		this.#ticker = undefined;
	}

	#onTick(): void {
		if (!this.#connected || this.#closed) return;
		this.#tickCount += 1;
		this.#sendJson({
			event_type: "input.audio.append",
			data: Buffer.from(this.#audio.drainChunk()).toString("base64"),
		});
		if (this.#enableVideo && this.#tickCount % REALTIME_WS_VIDEO_INTERVAL_TICKS === 0) {
			const frame = this.#video.nextFrameToSend(this.#now());
			if (frame !== undefined) {
				this.#sendJson({
					event_type: "input.video.append",
					data: frame.data,
					mime_type: frame.mimeType,
					stream_id: frame.streamId,
				});
			}
		}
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

	#discardSocket(reason: string): void {
		const stale = this.#socket;
		this.#socket = undefined;
		if (stale !== undefined) safeCall(() => stale.close(1000, reason));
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
