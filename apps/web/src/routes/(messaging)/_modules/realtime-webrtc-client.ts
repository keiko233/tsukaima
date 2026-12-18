import type {
	RealtimeSessionTicket,
	RealtimeTokenRefreshOutput,
	RealtimeToolInvokeOutput,
} from "@tsukaima/contracts";

export const REALTIME_WEBRTC_INTERACTION_BASE_URL =
	"https://generativelanguage.googleapis.com/v1beta/interactions";
export const REALTIME_WEBRTC_STUN_URL = "stun:stun.l.google.com:19302";
export const REALTIME_WEBRTC_TOKEN_REFRESH_MARGIN_MS = 180_000;
export const REALTIME_WEBRTC_RECONNECT_BACKOFF_MS = [250, 750, 1_500] as const;
const ICE_GATHER_TIMEOUT_MS = 2_000;
const CONNECT_TIMEOUT_MS = 15_000;
const DRAIN_TIMEOUT_MS = 3_000;
const FUNCTION_CALL_TIMEOUT_MS = 15_000;
const RECONNECT_BUDGET_MS = 15_000;

export type RealtimeFetch = (
	url: string,
	init: { body: string; headers: Record<string, string>; method: "POST" },
) => Promise<Pick<Response, "json" | "ok" | "status">>;

export interface RealtimeFunctionCall {
	readonly arguments: Record<string, unknown>;
	readonly callId: string;
	readonly name: string;
}

export interface RealtimeCompletionResult {
	readonly completed: boolean;
	readonly usage: Record<string, unknown> | undefined;
}

export interface TsukaimaLiveWebRtcClientOptions {
	readonly ticket: RealtimeSessionTicket;
	readonly micTrack: MediaStreamTrack;
	readonly micStream: MediaStream;
	readonly enableVideo?: boolean | undefined;
	readonly initialVideoTrack?: MediaStreamTrack | null | undefined;
	readonly audioElement?: { srcObject: unknown } | null | undefined;
	readonly createPeerConnection: (configuration: RTCConfiguration) => RTCPeerConnection;
	readonly createMediaStream: (tracks?: MediaStreamTrack[]) => MediaStream;
	readonly fetch: RealtimeFetch;
	readonly setTimeout: (handler: () => void, delayMs: number) => number;
	readonly clearTimeout: (handle: number) => void;
	readonly now: () => number;
	readonly onFunctionCall: (call: RealtimeFunctionCall) => Promise<RealtimeToolInvokeOutput>;
	readonly onEvent?: ((event: Record<string, unknown>) => void) | undefined;
	readonly refreshToken?: (() => Promise<RealtimeTokenRefreshOutput>) | undefined;
}

type Dict = Record<string, unknown>;
type Deferred = ReturnType<typeof deferred>;
type FunctionResult = { readonly isError: boolean; readonly result: unknown };

interface Connection {
	readonly connected: Deferred;
	readonly open: Deferred;
	readonly pc: RTCPeerConnection;
	dc: RTCDataChannel | null;
	ready: boolean;
	videoSender: RTCRtpSender | null;
}

function deferred() {
	let resolve!: () => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<void>((res, rej) => ((resolve = () => res()), (reject = rej)));
	void promise.catch(() => {});
	return { promise, reject, resolve };
}

function isRecord(value: unknown): value is Dict {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeCall(task: () => void): void {
	try {
		task();
	} catch {}
}

function decodeMessage(data: unknown): string | undefined {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
	if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
	return undefined;
}

function parseArguments(value: unknown): Dict {
	try {
		const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function normalizeResult(value: unknown): FunctionResult {
	if (isRecord(value) && typeof value.isError === "boolean" && "result" in value) {
		return { isError: value.isError, result: value.result };
	}
	return { isError: false, result: value };
}

function parseEvent(text: string): Dict | undefined {
	try {
		const payload: unknown = JSON.parse(text);
		return isRecord(payload) ? payload : undefined;
	} catch {
		return undefined;
	}
}

function errorResult(error: unknown): FunctionResult {
	const record = isRecord(error) ? error : {};
	let reason = typeof error === "string" ? error : "Function call failed";
	if (typeof record.reason === "string") reason = record.reason;
	else if (typeof record.message === "string") reason = record.message;
	const code = typeof record.code === "string" ? record.code : "TOOL_INVOKE_FAILED";
	return { isError: true, result: { aborted: true, code, reason } };
}

export class TsukaimaLiveWebRtcClient {
	readonly #options: TsukaimaLiveWebRtcClientOptions;
	#auth: { expiresAt: number; token: string };
	#videoTrack: MediaStreamTrack | null;
	#connection: Connection | null = null;
	#connectPromise: Promise<void> | undefined;
	#reconnectPromise: Promise<void> | undefined;
	#reconnectSleep: { handle: number; resolve: () => void } | undefined;
	#completePromise: Promise<RealtimeCompletionResult> | undefined;
	#completionWaiter: Deferred | undefined;
	#refreshTimer: number | undefined;
	#pendingResults: Dict[] = [];
	#flags = { completionSeen: false, completing: false, terminal: false };
	#speech = { atCall: 0, bargeIn: false, epoch: 0, inFlight: 0 };
	#usage: { final?: Dict; latest?: Dict } = {};

	constructor(options: TsukaimaLiveWebRtcClientOptions) {
		const token = options.ticket.authToken;
		if (!token) throw new Error("REALTIME_AUTH_TOKEN_REQUIRED");
		this.#options = options;
		this.#auth = { expiresAt: Date.parse(options.ticket.authTokenExpiresAt), token };
		this.#videoTrack = options.initialVideoTrack ?? null;
	}

	get clientSpeechEpochAtCall(): number {
		return this.#speech.atCall;
	}
	get clientSpeechEpochNow(): number {
		return this.#speech.epoch;
	}
	get clientBargeInDetected(): boolean {
		return this.#speech.bargeIn;
	}

	connect(): Promise<void> {
		if (this.#connection?.ready) return Promise.resolve();
		if (this.#reconnectPromise) return this.#reconnectPromise;
		if (this.#flags.terminal || this.#flags.completing) return Promise.reject(new Error("CLOSED"));
		this.#connectPromise ??= this.#openConnection().finally(() => {
			this.#connectPromise = undefined;
		});
		return this.#connectPromise;
	}

	async setVideoTrack(track: MediaStreamTrack | null): Promise<void> {
		this.#videoTrack = track;
		const sender = this.#connection?.videoSender;
		if (sender) await sender.replaceTrack(track);
	}
	noteClientSpeech(): void {
		this.#speech.epoch += 1;
		if (this.#speech.inFlight > 0) this.#speech.bargeIn = true;
	}
	detach(): Promise<void> {
		if (this.#flags.terminal || this.#flags.completing) return Promise.resolve();
		this.#reconnectPromise ??= this.#reconnect().finally(() => {
			this.#reconnectPromise = undefined;
		});
		return this.#reconnectPromise;
	}
	complete(): Promise<RealtimeCompletionResult> {
		this.#completePromise ??= this.#performComplete();
		return this.#completePromise;
	}

	async #openConnection(): Promise<void> {
		const options = this.#options;
		const { audioElement, createMediaStream, micStream, micTrack } = options;
		await this.#ensureFreshToken();
		const pc = options.createPeerConnection({ iceServers: [{ urls: REALTIME_WEBRTC_STUN_URL }] });
		const connection: Connection = {
			connected: deferred(),
			open: deferred(),
			pc,
			dc: null,
			ready: false,
			videoSender: null,
		};
		this.#connection = connection;
		try {
			pc.addEventListener("track", (event) => {
				if (this.#connection !== connection || event.track.kind !== "audio") return;
				const stream = event.streams[0] ?? createMediaStream([event.track]);
				if (audioElement) audioElement.srcObject = stream;
			});
			pc.addTransceiver(micTrack, { direction: "sendrecv", streams: [micStream] });
			if (options.enableVideo ?? options.ticket.targetId !== null) {
				connection.videoSender = pc.addTransceiver("video", { direction: "sendonly" }).sender;
				if (this.#videoTrack) await connection.videoSender.replaceTrack(this.#videoTrack);
			}
			const dc = pc.createDataChannel("events");
			connection.dc = dc;
			this.#attachDataChannel(dc, connection);
			const offer = await pc.createOffer();
			await pc.setLocalDescription(offer);
			await this.#waitForIceGathering(pc);
			this.#assertActive(connection);
			const offerSdp = pc.localDescription?.sdp;
			if (!offerSdp) throw new Error("REALTIME_SDP_OFFER_MISSING");
			const endpoint = `${REALTIME_WEBRTC_INTERACTION_BASE_URL}/${encodeURIComponent(options.ticket.interactionId)}:webrtc?auth_token=${encodeURIComponent(this.#auth.token)}`;
			const response = await options.fetch(endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ offer_sdp: offerSdp }),
			});
			if (!response.ok) throw new Error(`REALTIME_WEBRTC_HTTP_${response.status}`);
			const payload: unknown = await response.json();
			const answer = isRecord(payload) ? payload.answer_sdp : undefined;
			if (typeof answer !== "string") throw new Error("REALTIME_WEBRTC_ANSWER_MISSING");
			this.#assertActive(connection);
			await pc.setRemoteDescription({ type: "answer", sdp: answer });
			this.#assertActive(connection);
			await this.#withTimeout(
				Promise.all([connection.open.promise, connection.connected.promise]),
				CONNECT_TIMEOUT_MS,
				"REALTIME_CONNECT_TIMEOUT",
			);
			this.#assertActive(connection);
			connection.ready = true;
			this.#scheduleTokenRefresh();
		} catch (error) {
			await this.#close(connection, false);
			throw error;
		}
	}

	async #performComplete(): Promise<RealtimeCompletionResult> {
		this.#flags.completing = true;
		this.#cancelReconnectSleep();
		const waiter = deferred();
		this.#completionWaiter = waiter;
		let completed = this.#flags.completionSeen;
		const dc = this.#connection?.dc;
		if (!completed && this.#sendJson(dc, { event_type: "interaction.complete" })) {
			await this.#withTimeout(waiter.promise, DRAIN_TIMEOUT_MS, "complete").catch(() => {});
			completed = this.#flags.completionSeen;
		}
		this.#flags.terminal = true;
		this.#completionWaiter = undefined;
		if (this.#refreshTimer !== undefined) this.#options.clearTimeout(this.#refreshTimer);
		this.#refreshTimer = undefined;
		if (this.#connection) await this.#close(this.#connection, false);
		return { completed, usage: this.#usage.final ?? this.#usage.latest };
	}

	async #reconnect(): Promise<void> {
		if (this.#flags.terminal || this.#flags.completing) return;
		if (this.#connection) await this.#close(this.#connection, true);
		const deadline = this.#options.now() + RECONNECT_BUDGET_MS;
		let attempt = 0;
		let lastError: unknown;
		while (!this.#flags.terminal && !this.#flags.completing) {
			const backoff = REALTIME_WEBRTC_RECONNECT_BACKOFF_MS[Math.min(attempt, 2)] ?? 0;
			const remaining = deadline - this.#options.now();
			if (remaining <= 0 || backoff >= remaining) break;
			await this.#sleep(backoff);
			if (this.#flags.terminal || this.#flags.completing) return;
			const budget = deadline - this.#options.now();
			try {
				await this.#withTimeout(this.#openConnection(), budget, "RECONNECT_TIMEOUT");
				return;
			} catch (error) {
				lastError = error;
				attempt += 1;
				if (this.#connection && !this.#connection.ready) await this.#close(this.#connection, false);
			}
		}
		throw lastError instanceof Error ? lastError : new Error("REALTIME_RECONNECT_TIMEOUT");
	}

	async #close(connection: Connection, sendDisconnect: boolean): Promise<void> {
		if (this.#connection === connection) this.#connection = null;
		const closed = new Error("REALTIME_CONNECTION_CLOSED");
		connection.open.reject(closed);
		connection.connected.reject(closed);
		const { dc, pc } = connection;
		if (sendDisconnect) this.#sendJson(dc, { event_type: "interaction.disconnect" });
		if (dc) {
			safeCall(() => dc.close());
		}
		safeCall(() => pc.close());
	}

	#attachDataChannel(dc: RTCDataChannel, connection: Connection): void {
		const open = (): void => {
			if (this.#connection !== connection) return;
			connection.open.resolve();
			this.#flushPendingResults();
		};
		const fail = (): void => {
			if (this.#connection !== connection) return;
			const error = new Error("REALTIME_DATA_CHANNEL_CLOSED");
			connection.open.reject(error);
			connection.connected.reject(error);
		};
		dc.binaryType = "arraybuffer";
		dc.addEventListener("open", open);
		dc.addEventListener("message", (event) => {
			if (this.#connection !== connection) return;
			const text = decodeMessage(event.data);
			if (!text) return;
			const payload = parseEvent(text);
			if (payload) this.#handleEvent(payload, connection);
		});
		dc.addEventListener("error", fail);
		dc.addEventListener("close", fail);
		if (dc.readyState === "open") open();
	}

	#handleEvent(event: Dict, connection: Connection): void {
		if (this.#connection !== connection) return;
		const type = typeof event.event_type === "string" ? event.event_type : event.type;
		const usage = isRecord(event.usage)
			? event.usage
			: isRecord(event.interaction) && isRecord(event.interaction.usage)
				? event.interaction.usage
				: undefined;
		if (isRecord(usage)) {
			this.#usage.latest = usage;
			if (type === "interaction.completed") this.#usage.final = usage;
		}
		if (type === "interaction.connected" && !this.#flags.completing && !this.#flags.terminal) {
			connection.connected.resolve();
		} else if (type === "interaction.completed") {
			this.#flags.completionSeen = true;
			this.#completionWaiter?.resolve();
		} else if (type === "function_call") {
			const call: RealtimeFunctionCall = {
				arguments: parseArguments(event.arguments),
				callId: typeof event.call_id === "string" ? event.call_id : "",
				name: typeof event.name === "string" ? event.name : "",
			};
			if (this.#speech.inFlight === 0) this.#speech.bargeIn = false;
			this.#speech.inFlight += 1;
			this.#speech.atCall = this.#speech.epoch;
			void this.#invokeFunctionCall(call).finally(() => {
				this.#speech.inFlight = Math.max(0, this.#speech.inFlight - 1);
			});
		} else if (type === "output.interrupted") {
			this.noteClientSpeech();
		}
		safeCall(() => this.#options.onEvent?.(event));
		if (type === "interaction.requires_reconnection") void this.detach().catch(() => {});
	}

	async #invokeFunctionCall(call: RealtimeFunctionCall): Promise<void> {
		const handler = Promise.resolve()
			.then(() => this.#options.onFunctionCall(call))
			.then(normalizeResult, errorResult);
		const timedOut = errorResult({ code: "TOOL_INVOKE_TIMEOUT", reason: "Tool call timed out" });
		let timer: number | undefined;
		const timeout = new Promise<FunctionResult>((resolve) => {
			timer = this.#options.setTimeout(() => resolve(timedOut), FUNCTION_CALL_TIMEOUT_MS);
		});
		const result = await Promise.race([handler, timeout]);
		if (timer !== undefined) this.#options.clearTimeout(timer);
		this.#sendOrQueue({
			event_type: "function_result",
			call_id: call.callId,
			name: call.name,
			is_error: result.isError,
			result: result.result,
		});
	}

	#sendOrQueue(event: Dict): void {
		const sent = this.#sendJson(this.#connection?.dc, event);
		if (!sent && !this.#flags.terminal) this.#pendingResults.push(event);
	}
	#flushPendingResults(): void {
		const dc = this.#connection?.dc;
		if (!dc || dc.readyState !== "open") return;
		while (this.#pendingResults.length > 0) {
			const event = this.#pendingResults.shift()!;
			if (this.#sendJson(dc, event)) continue;
			this.#pendingResults.unshift(event);
			return;
		}
	}

	#sendJson(dc: RTCDataChannel | null | undefined, event: Dict): boolean {
		if (dc?.readyState !== "open") return false;
		try {
			dc.send(JSON.stringify(event));
			return true;
		} catch {
			return false;
		}
	}

	async #waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			let candidates = 0;
			let timer: number | undefined;
			const finish = (error?: Error): void => {
				if (timer !== undefined) this.#options.clearTimeout(timer);
				if (error) reject(error);
				else resolve();
			};
			pc.addEventListener("icecandidate", (event) => (candidates += event.candidate ? 1 : 0));
			pc.addEventListener(
				"icegatheringstatechange",
				() => pc.iceGatheringState === "complete" && finish(),
			);
			timer = this.#options.setTimeout(() => {
				const gathered =
					candidates > 0 || (pc.localDescription?.sdp ?? "").includes("a=candidate:");
				finish(gathered ? undefined : new Error("REALTIME_ICE_GATHERING_FAILED"));
			}, ICE_GATHER_TIMEOUT_MS);
			if (pc.iceGatheringState === "complete") finish();
		});
	}

	async #ensureFreshToken(): Promise<void> {
		const remaining = this.#auth.expiresAt - this.#options.now();
		if (remaining > REALTIME_WEBRTC_TOKEN_REFRESH_MARGIN_MS) return;
		if (!(await this.#refreshAuthToken())) throw new Error("REALTIME_AUTH_TOKEN_EXPIRED");
	}

	async #refreshAuthToken(): Promise<boolean> {
		const refreshToken = this.#options.refreshToken;
		if (!refreshToken) return false;
		const refreshed = await refreshToken();
		this.#auth.token = refreshed.authToken;
		this.#auth.expiresAt = Date.parse(refreshed.authTokenExpiresAt);
		return true;
	}

	#scheduleTokenRefresh(): void {
		if (this.#refreshTimer !== undefined) this.#options.clearTimeout(this.#refreshTimer);
		this.#refreshTimer = undefined;
		if (this.#flags.terminal || !this.#options.refreshToken) return;
		const delay =
			this.#auth.expiresAt - this.#options.now() - REALTIME_WEBRTC_TOKEN_REFRESH_MARGIN_MS;
		if (!Number.isFinite(delay) || delay <= 0) return;
		this.#refreshTimer = this.#options.setTimeout(() => {
			this.#refreshTimer = undefined;
			void this.#refreshAuthToken()
				.then(() => this.#scheduleTokenRefresh())
				.catch(() => {});
		}, delay);
	}

	#assertActive(connection: Connection): void {
		if (this.#connection !== connection || this.#flags.completing || this.#flags.terminal) {
			throw new Error("REALTIME_CONNECTION_ABORTED");
		}
	}
	#withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
		let timer: number | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = this.#options.setTimeout(() => reject(new Error(code)), Math.max(0, timeoutMs));
		});
		return Promise.race([promise, timeout]).finally(() => {
			if (timer !== undefined) this.#options.clearTimeout(timer);
		});
	}
	#sleep(delayMs: number): Promise<void> {
		return new Promise((resolve) => {
			const handle = this.#options.setTimeout(() => {
				this.#reconnectSleep = undefined;
				resolve();
			}, delayMs);
			this.#reconnectSleep = { handle, resolve };
		});
	}
	#cancelReconnectSleep(): void {
		const sleep = this.#reconnectSleep;
		if (!sleep) return;
		this.#reconnectSleep = undefined;
		this.#options.clearTimeout(sleep.handle);
		sleep.resolve();
	}
}
