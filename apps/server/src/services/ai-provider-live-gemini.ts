import type {
	PluginLiveCancelInteractionRequest,
	PluginLiveCreateInteractionRequest,
	PluginLiveMintEphemeralTokenRequest,
	PluginLiveOpenServerWebSocketRequest,
	PluginLiveRevokeEphemeralTokenRequest,
	PluginLiveServerSocketData,
	PluginLiveServerWebSocket,
	PluginLiveSessionProvider,
} from "@tsukaima/sdk";

export const GEMINI_LIVE_BASE_URL = "https://generativelanguage.googleapis.com";
export const GEMINI_LIVE_WS_URL =
	"wss://generativelanguage.googleapis.com/v1beta/interactions/live";
export const GEMINI_LIVE_CONNECT_EVENT = "interaction.connect";
export const GEMINI_LIVE_CONNECTED_EVENT = "interaction.connected";
export const GEMINI_LIVE_CANCEL_EVENT = "interaction.cancel";
export const GEMINI_LIVE_1_MODEL = "gemini-live-1";
export const GEMINI_LIVE_DUPLEX_MODEL = "gemini-live-duplex-1";
export const GEMINI_LIVE_FALLBACK_MODEL = GEMINI_LIVE_1_MODEL;

const DEFAULT_VOICE = "Fola";
const DEFAULT_LANGUAGE = "en-US";
const DEFAULT_MAX_DURATION_SECONDS = 900;
const MAX_TOKEN_LIFETIME_MS = 20 * 60 * 60 * 1_000;
const EXPIRY_MARGIN_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 1_500;
const API_KEY_HEADER_PATTERN = /(x-goog-api-key\s*[:=]\s*)[^\s"',;}]+/giu;
const AUTH_TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/iu;
const ENGLISH_LANGUAGE_PATTERN = /^en(?:[-_]|$)/u;

export type GeminiLiveErrorCode =
	| "LIVE_ABORTED"
	| "LIVE_AUTH_FAILED"
	| "LIVE_INVALID_REQUEST"
	| "LIVE_INVALID_RESPONSE"
	| "LIVE_NETWORK_ERROR"
	| "LIVE_NOT_CONFIGURED"
	| "LIVE_NOT_FOUND"
	| "LIVE_QUOTA_EXHAUSTED"
	| "LIVE_UPSTREAM_ERROR"
	| "LIVE_WEBSOCKET_ERROR";

export class GeminiLiveInteractionError extends Error {
	constructor(
		readonly code: GeminiLiveErrorCode,
		message: string,
		readonly status: number | undefined = undefined,
		readonly fallbackModelId: string | undefined = undefined,
		readonly hint: string | undefined = undefined,
	) {
		super(message);
		this.name = "GeminiLiveInteractionError";
	}
}

export type GeminiLiveFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface GeminiLiveWebSocketLike {
	addEventListener(type: string, listener: (event: unknown) => void): void;
	close(code?: number | undefined, reason?: string | undefined): void;
	send(data: PluginLiveServerSocketData): void;
}

export type GeminiLiveWebSocketFactory = (
	url: string,
	headers: Readonly<Record<string, string>>,
) => GeminiLiveWebSocketLike;

export interface GeminiLiveInteractionsClientOptions {
	readonly apiKey: string;
	readonly baseUrl?: string | undefined;
	readonly fetch?: GeminiLiveFetch | undefined;
	readonly now?: (() => number) | undefined;
	readonly providerId?: string | undefined;
	readonly webSocketFactory?: GeminiLiveWebSocketFactory | undefined;
}

function fail(
	code: GeminiLiveErrorCode,
	message: string,
	status?: number | undefined,
	fallback?: string | undefined,
	hint?: string | undefined,
): GeminiLiveInteractionError {
	return new GeminiLiveInteractionError(code, message, status, fallback, hint);
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasSecret(value: string, secret: string): boolean {
	return secret.length > 0 && value.includes(secret);
}
function isAborted(signal?: AbortSignal): boolean {
	return signal?.aborted === true;
}
function redact(value: string, secret: string): string {
	const masked = secret.length > 0 ? value.replaceAll(secret, "[REDACTED]") : value;
	return masked.replace(API_KEY_HEADER_PATTERN, "$1[REDACTED]");
}
function sanitize(error: unknown, secret: string, code: GeminiLiveErrorCode, context: string) {
	const clean = (value: string | undefined) =>
		value === undefined ? undefined : redact(value, secret);
	if (error instanceof GeminiLiveInteractionError) {
		return fail(
			error.code,
			redact(error.message, secret),
			error.status,
			clean(error.fallbackModelId),
			clean(error.hint),
		);
	}
	const detail = error instanceof Error ? redact(error.message, secret).trim() : "";
	return fail(code, redact(detail ? `${context}: ${detail}` : context, secret));
}
function mapHttpError(status: number): GeminiLiveInteractionError {
	if (status === 429) {
		const fallback = GEMINI_LIVE_FALLBACK_MODEL;
		return fail(
			"LIVE_QUOTA_EXHAUSTED",
			`Quota exhausted; fallback to ${fallback}.`,
			status,
			fallback,
			`Fallback to ${fallback}.`,
		);
	}
	if (status === 401 || status === 403) return fail("LIVE_AUTH_FAILED", "Auth failed.", status);
	if (status === 404) return fail("LIVE_NOT_FOUND", "Live interaction not found.", status);
	return status === 400 || status === 422
		? fail("LIVE_INVALID_REQUEST", "Invalid request.", status)
		: fail("LIVE_UPSTREAM_ERROR", `Upstream error (${status}).`, status);
}
function apiRoot(baseUrl: string | undefined): string {
	const root = (baseUrl?.trim() || GEMINI_LIVE_BASE_URL).replace(/\/+$/u, "");
	return root.endsWith("/v1beta") ? root : `${root}/v1beta`;
}
function wsUrl(root: string): string {
	return `${root}/interactions/live`.replace(/^http/u, "ws");
}
const defaultWebSocketFactory: GeminiLiveWebSocketFactory = (url, headers) =>
	new WebSocket(url, { headers: { ...headers } }) as unknown as GeminiLiveWebSocketLike;
function closeQuietly(socket: GeminiLiveWebSocketLike, code: number, reason: string): void {
	try {
		socket.close(code, reason);
	} catch {}
}
function normalizeSocketData(data: unknown): PluginLiveServerSocketData {
	if (typeof data === "string" || data instanceof ArrayBuffer) return data;
	return ArrayBuffer.isView(data)
		? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
		: String(data);
}
function readInteractionId(payload: unknown): string | undefined {
	if (!isRecord(payload)) return undefined;
	const nested = isRecord(payload.interaction) ? payload.interaction : undefined;
	const raw = typeof payload.id === "string" ? payload.id : nested?.id;
	return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}
export function resolveGeminiLiveModelId(
	input: Pick<
		PluginLiveCreateInteractionRequest,
		"actionReliabilityMode" | "languageCode" | "modelId"
	>,
): string {
	const pinned = input.modelId?.trim();
	if (pinned !== undefined && pinned.length > 0 && pinned.toLowerCase() !== "auto") return pinned;
	if (input.actionReliabilityMode === "deterministic_agent") return GEMINI_LIVE_1_MODEL;
	if (input.actionReliabilityMode === "duplex_collab") return GEMINI_LIVE_DUPLEX_MODEL;
	const language = input.languageCode?.trim().toLowerCase() ?? "";
	return language.length > 0 && !ENGLISH_LANGUAGE_PATTERN.test(language)
		? GEMINI_LIVE_1_MODEL
		: GEMINI_LIVE_DUPLEX_MODEL;
}
export function buildGeminiLiveCreateInteractionWire(request: PluginLiveCreateInteractionRequest) {
	const modelId = resolveGeminiLiveModelId(request);
	const isLive1 = modelId === GEMINI_LIVE_1_MODEL;
	const tools = (request.tools ?? []).map(({ name, description, parameters }) => ({
		type: "function",
		name,
		description,
		parameters,
	}));
	const input = (request.inputSteps ?? []).map((step) => ({
		type: step.type,
		content: step.content.map((part) => ({ type: "text", text: part.text })),
	}));
	const thinkingLevel = isLive1
		? (request.thinkingLevel ?? (tools.length > 0 ? "low" : undefined))
		: request.thinkingLevel === "low" || request.thinkingLevel === "high"
			? request.thinkingLevel
			: "medium";
	const generationConfig = {
		...(thinkingLevel === undefined ? {} : { thinking_level: thinkingLevel }),
		speech_config: [
			{
				voice: request.voiceName?.trim() || DEFAULT_VOICE,
				language: request.languageCode?.trim() || DEFAULT_LANGUAGE,
			},
		],
		...(request.transport === "server_ws"
			? {
					audio_config: {
						input_stream: "audio/pcm;rate=16000",
						...(isLive1 ? { vad_mode: "auto" } : {}),
					},
				}
			: {}),
		...(isLive1 && request.enableVideo === true
			? { proactivity_config: { proactive_video: true } }
			: {}),
	};
	return {
		body: {
			store: false,
			model: modelId,
			system_instruction: request.systemInstruction,
			input_mode: "silent",
			input,
			tools,
			generation_config: generationConfig,
		},
		modelId,
	};
}

export class GeminiLiveInteractionsClient implements PluginLiveSessionProvider {
	readonly #apiKey: string;
	readonly #apiRoot: string;
	readonly #fetch: GeminiLiveFetch;
	readonly #now: () => number;
	readonly #providerId: string;
	readonly #webSocketFactory: GeminiLiveWebSocketFactory;
	readonly #webSocketUrl: string;
	readonly createInteraction = this.createLiveInteraction.bind(this);
	readonly mintEphemeralToken = this.mintLiveEphemeralToken.bind(this);
	readonly revokeEphemeralToken = this.revokeLiveEphemeralToken.bind(this);
	readonly cancelInteraction = this.cancelLiveInteraction.bind(this);

	constructor(options: GeminiLiveInteractionsClientOptions) {
		this.#apiKey = options.apiKey.trim();
		this.#apiRoot = apiRoot(options.baseUrl);
		if (hasSecret(this.#apiRoot, this.#apiKey)) {
			throw fail("LIVE_INVALID_REQUEST", "Gemini Live base URL contains credentials.");
		}
		this.#fetch = options.fetch ?? globalThis.fetch;
		this.#now = options.now ?? Date.now;
		this.#providerId = redact(options.providerId?.trim() || "gemini", this.#apiKey);
		this.#webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
		this.#webSocketUrl = wsUrl(this.#apiRoot);
	}

	async createLiveInteraction(request: PluginLiveCreateInteractionRequest) {
		this.#requireKey();
		const { body, modelId } = buildGeminiLiveCreateInteractionWire(request);
		if (hasSecret(modelId, this.#apiKey))
			throw fail("LIVE_INVALID_REQUEST", "Invalid live model id.");
		const response = await this.#send("POST", "/interactions", request.signal, body);
		const rawId = readInteractionId(await this.#json(response));
		if (rawId === undefined || hasSecret(rawId, this.#apiKey)) {
			throw fail("LIVE_INVALID_RESPONSE", "Invalid live interaction response.");
		}
		const isLive1 = modelId === GEMINI_LIVE_1_MODEL;
		const webrtcEndpointUrl =
			request.transport === "webrtc"
				? `${this.#apiRoot}/interactions/${encodeURIComponent(rawId)}:webrtc`
				: undefined;
		return {
			capabilities: {
				emitsOutputInterrupted: isLive1,
				supportsDiscreteTextInput: isLive1,
				supportsFullDuplex: !isLive1,
			},
			interactionId: rawId,
			modelId,
			providerId: this.#providerId,
			...(webrtcEndpointUrl === undefined ? {} : { webrtcEndpointUrl }),
		};
	}

	async mintLiveEphemeralToken(request: PluginLiveMintEphemeralTokenRequest) {
		this.#requireKey();
		const encoded = this.#interactionPath(request.interactionId);
		const requested = request.maxDurationSeconds;
		const seconds =
			requested !== undefined && Number.isFinite(requested)
				? Math.max(0, requested)
				: DEFAULT_MAX_DURATION_SECONDS;
		const lifetimeMs = Math.min(MAX_TOKEN_LIFETIME_MS, seconds * 1_000 + EXPIRY_MARGIN_MS);
		const expireTime = new Date(this.#now() + lifetimeMs).toISOString();
		const response = await this.#send(
			"POST",
			`/interactions/${encoded}/auth_tokens`,
			request.signal,
			{
				expire_time: expireTime,
			},
		);
		const record = await this.#json(response);
		if (!isRecord(record)) throw fail("LIVE_INVALID_RESPONSE", "Invalid live auth token response.");
		const token = [record.auth_token, record.token, record.name]
			.map((value) => (typeof value === "string" ? value.trim() : ""))
			.find((value) => value.length > 0);
		if (token === undefined || hasSecret(token, this.#apiKey)) {
			throw fail("LIVE_INVALID_RESPONSE", "Invalid live auth token response.");
		}
		const rawExpiry = record.expires_at ?? record.expire_time;
		const expiresAt =
			typeof rawExpiry === "string" && rawExpiry.trim().length > 0 ? rawExpiry.trim() : expireTime;
		if (hasSecret(expiresAt, this.#apiKey)) throw fail("LIVE_INVALID_RESPONSE", "Invalid token.");
		return { authToken: token, expiresAt };
	}

	async revokeLiveEphemeralToken(request: PluginLiveRevokeEphemeralTokenRequest) {
		this.#requireKey();
		const hex = request.authToken.trim().replace(/^auth_tokens\//u, "");
		if (!AUTH_TOKEN_HEX_PATTERN.test(hex) || hasSecret(hex, this.#apiKey)) {
			return { revoked: false };
		}
		const encoded = this.#interactionPath(request.interactionId);
		try {
			await this.#send("DELETE", `/interactions/${encoded}/auth_tokens/${hex}`, request.signal);
			return { revoked: true };
		} catch (error) {
			if (error instanceof GeminiLiveInteractionError && error.code === "LIVE_NOT_FOUND") {
				return { revoked: false };
			}
			throw error;
		}
	}

	async cancelLiveInteraction(request: PluginLiveCancelInteractionRequest) {
		this.#requireKey();
		const interactionId = request.interactionId.trim();
		const encoded = this.#interactionPath(interactionId);
		try {
			await this.#send("POST", `/interactions/${encoded}/cancel`, request.signal);
			return { cancelled: true, fallbackUsed: false };
		} catch (error) {
			const terminal =
				error instanceof GeminiLiveInteractionError &&
				(error.code === "LIVE_QUOTA_EXHAUSTED" ||
					error.code === "LIVE_AUTH_FAILED" ||
					error.code === "LIVE_ABORTED");
			if (terminal) throw error;
		}
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (request.signal?.aborted === true) throw fail("LIVE_ABORTED", "Live request aborted.");
			if (await this.#attemptCleanupWebSocket(interactionId, request.signal)) {
				return { cancelled: true, fallbackUsed: true };
			}
		}
		if (request.signal?.aborted === true) throw fail("LIVE_ABORTED", "Live request aborted.");
		return { cancelled: false, fallbackUsed: true };
	}

	async openLiveServerWebSocket(request: PluginLiveOpenServerWebSocketRequest) {
		this.#requireKey();
		this.#interactionPath(request.interactionId);
		if (request.signal?.aborted === true) throw fail("LIVE_ABORTED", "Live request aborted.");
		let socket: GeminiLiveWebSocketLike;
		try {
			socket = this.#webSocketFactory(this.#webSocketUrl, { "x-goog-api-key": this.#apiKey });
		} catch (error) {
			throw sanitize(error, this.#apiKey, "LIVE_WEBSOCKET_ERROR", "WebSocket open failed");
		}
		return await new Promise<PluginLiveServerWebSocket>((resolve, reject) => {
			let opened = false;
			let settled = false;
			const rejectOnce = (error: GeminiLiveInteractionError) => {
				if (settled) return;
				settled = true;
				reject(error);
			};
			const abort = () => {
				closeQuietly(socket, 1000, "aborted");
				rejectOnce(fail("LIVE_ABORTED", "Live request aborted."));
			};
			request.signal?.addEventListener("abort", abort, { once: true });
			socket.addEventListener("open", () => {
				if (settled) return;
				opened = true;
				settled = true;
				resolve({
					close: (code, reason) =>
						this.#guardSocket(() => socket.close(code, reason), "WebSocket close failed"),
					send: (data) => this.#guardSocket(() => socket.send(data), "WebSocket send failed"),
				});
			});
			socket.addEventListener("message", (event) => {
				if (!opened) return;
				const data = normalizeSocketData((event as { readonly data?: unknown } | undefined)?.data);
				request.onMessage(typeof data === "string" ? redact(data, this.#apiKey) : data);
			});
			socket.addEventListener("close", (event) => {
				const record = event as { readonly code?: number; readonly reason?: string } | undefined;
				if (!settled) return rejectOnce(fail("LIVE_WEBSOCKET_ERROR", "Closed before opening."));
				if (!opened) return;
				request.onClose?.({
					code: record?.code ?? 1006,
					reason: redact(record?.reason ?? "", this.#apiKey),
				});
			});
			socket.addEventListener("error", () => {
				const error = fail("LIVE_WEBSOCKET_ERROR", "WebSocket error.");
				if (!settled) rejectOnce(error);
				else if (opened) request.onError?.(error);
			});
		});
	}

	#requireKey(): void {
		if (this.#apiKey.length === 0) throw fail("LIVE_NOT_CONFIGURED", "API key not configured.");
	}
	#headers(json: boolean): Record<string, string> {
		return json
			? { "content-type": "application/json", "x-goog-api-key": this.#apiKey }
			: { "x-goog-api-key": this.#apiKey };
	}
	#interactionPath(interactionId: string): string {
		const raw = interactionId.trim();
		if (raw.length === 0 || hasSecret(raw, this.#apiKey))
			throw fail("LIVE_INVALID_REQUEST", "Invalid live interaction id.");
		return encodeURIComponent(raw);
	}
	#guardSocket(operation: () => void, context: string): void {
		try {
			operation();
		} catch (error) {
			throw sanitize(error, this.#apiKey, "LIVE_WEBSOCKET_ERROR", context);
		}
	}
	async #json(response: Response): Promise<unknown> {
		try {
			return await response.json();
		} catch {
			throw fail("LIVE_INVALID_RESPONSE", "Invalid JSON response.");
		}
	}
	async #send(method: "POST" | "DELETE", path: string, signal?: AbortSignal, body?: unknown) {
		this.#requireKey();
		if (isAborted(signal)) throw fail("LIVE_ABORTED", "Live request aborted.");
		let response: Response;
		try {
			response = await this.#fetch(`${this.#apiRoot}${path}`, {
				method,
				headers: this.#headers(body !== undefined),
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				...(signal === undefined ? {} : { signal }),
			});
		} catch (error) {
			const name = (error as { readonly name?: unknown } | null)?.name;
			if (isAborted(signal) || name === "AbortError") {
				throw fail("LIVE_ABORTED", "Live request aborted.");
			}
			throw sanitize(error, this.#apiKey, "LIVE_NETWORK_ERROR", "Gemini Live request failed");
		}
		if (!response.ok) throw mapHttpError(response.status);
		return response;
	}
	#attemptCleanupWebSocket(interactionId: string, signal?: AbortSignal): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			let done = false;
			let socket: GeminiLiveWebSocketLike | undefined;
			const finish = (ok: boolean) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				const reason = signal?.aborted === true ? "aborted" : ok ? "cancelled" : "cleanup-failed";
				if (socket !== undefined) closeQuietly(socket, 1000, reason);
				resolve(ok);
			};
			const abort = () => finish(false);
			const timer = setTimeout(() => finish(false), CLEANUP_TIMEOUT_MS);
			signal?.addEventListener("abort", abort, { once: true });
			try {
				socket = this.#webSocketFactory(this.#webSocketUrl, { "x-goog-api-key": this.#apiKey });
			} catch {
				finish(false);
				return;
			}
			socket.addEventListener("open", () => {
				try {
					socket?.send(
						JSON.stringify({ event_type: GEMINI_LIVE_CONNECT_EVENT, id: interactionId }),
					);
					socket?.send(JSON.stringify({ event_type: GEMINI_LIVE_CANCEL_EVENT }));
					finish(true);
				} catch {
					finish(false);
				}
			});
			socket.addEventListener("close", () => finish(false));
			socket.addEventListener("error", () => finish(false));
		});
	}
}
