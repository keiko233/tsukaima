import {
	collapseSystemMessages,
	createAssistantMessageEventStream,
	createModels,
	contentText,
	getCurrentTools,
	getSystemMessageText,
	createProvider,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Api,
	type FetchFunction,
	type Model,
	type Provider,
	type ProviderStreams,
	type SimpleStreamOptions,
	type ThinkingLevelMap,
	type Tool,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	convertResponsesMessages,
	convertResponsesTools,
} from "@earendil-works/pi-ai/api/openai-responses-shared";
import type { ModelPort } from "./model.ts";
import { previewText, type CoreLogger } from "./logger.ts";
import type { ModelCapability } from "./model-routing.ts";

export {
	ModelPolicyRouter,
	ModelUsageLedger,
	type ModelCapability,
	type ModelPolicy,
	type ModelRef,
	type ModelUsageKind,
	type ModelUsageRecord,
	type RoutedModel,
	type RouteModelRequest,
} from "./model-routing.ts";

export interface OpenAICompatibleConfig {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly providerId?: string;
	readonly fetch?: FetchFunction;
	readonly logger?: CoreLogger;
	readonly onMessage?: (message: AssistantMessage) => void;
	/**
	 * Wire dialect for every model of this provider. A model-level `api` overrides it.
	 * Defaults to `"openai-completions"`.
	 */
	readonly api?: OpenAICompatibleApi;
}

/**
 * Upstream wire dialect. `openai-completions` posts to `/chat/completions`; `openai-responses`
 * posts to the OpenAI Responses API at `/responses`. OpenAI-compatible gateways (OpenRouter,
 * Magpie, vLLM, ...) serve both, and a model is bound to exactly one of them.
 */
export type OpenAICompatibleApi = "openai-completions" | "openai-responses";

export interface OpenAICompatibleModelConfig {
	readonly modelId: string;
	readonly name?: string;
	readonly capabilities?: readonly ModelCapability[];
	readonly contextWindow?: number;
	readonly maxOutputTokens?: number;
	readonly inputCostPerMillion?: number;
	readonly outputCostPerMillion?: number;
	readonly inputModalities?: readonly OpenAICompatibleInputModality[];
	readonly supportsReasoning?: boolean;
	readonly reasoningLevels?: readonly OpenAICompatibleReasoningLevel[];
	readonly defaultReasoningLevel?: OpenAICompatibleReasoningLevel;
	/** Maps Tsukaima thinking levels onto the upstream `reasoning.effort` values. */
	readonly thinkingLevelMap?: ThinkingLevelMap;
	readonly supportsTools?: boolean;
	/** Wire dialect for this model; overrides the provider-level `api`. */
	readonly api?: OpenAICompatibleApi;
	/** Sampling defaults for this model; request options and conversation policy override them. */
	readonly temperature?: number;
	readonly topP?: number;
	readonly stop?: readonly string[];
	/**
	 * Longest wait for response headers and longest silent gap inside a streamed response.
	 * Defaults to {@link DEFAULT_REQUEST_TIMEOUT_MS}. A timeout fails the attempt with a
	 * retryable error instead of an abort, so pi-durable's retry policy takes over.
	 */
	readonly requestTimeoutMs?: number;
}

/** Default header and stream-idle timeout for OpenAI-compatible requests. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** A request that waited too long for headers or for the next stream chunk. */
export class OpenAIRequestTimeoutError extends Error {
	override readonly name = "OpenAIRequestTimeoutError";
	constructor(
		readonly timeoutMs: number,
		readonly phase: "response" | "stream",
	) {
		super(
			phase === "response"
				? `OpenAI-compatible request timed out after ${timeoutMs}ms waiting for a response`
				: `OpenAI-compatible stream stalled for ${timeoutMs}ms`,
		);
	}
}

/**
 * Abort controller for one request that fires when the caller aborts or when no progress was
 * seen for `timeoutMs`. `touch()` re-arms the idle timer after each received chunk.
 */
function createRequestWatchdog(timeoutMs: number, parent: AbortSignal | undefined) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut: OpenAIRequestTimeoutError | undefined;
	const onParentAbort = () => controller.abort(parent?.reason);
	if (parent?.aborted === true) controller.abort(parent.reason);
	else parent?.addEventListener("abort", onParentAbort, { once: true });
	const touch = (phase: "response" | "stream") => {
		if (timer !== undefined) clearTimeout(timer);
		if (timeoutMs <= 0 || controller.signal.aborted) return;
		timer = setTimeout(() => {
			timedOut = new OpenAIRequestTimeoutError(timeoutMs, phase);
			controller.abort(timedOut);
		}, timeoutMs);
		timer.unref?.();
	};
	return {
		signal: controller.signal,
		touch,
		timedOut: () => timedOut,
		dispose: () => {
			if (timer !== undefined) clearTimeout(timer);
			parent?.removeEventListener("abort", onParentAbort);
		},
	};
}

/** Run one body read, rejecting as soon as `signal` aborts even if the body never settles. */
function readWithSignal<R>(read: () => Promise<R>, signal: AbortSignal | undefined): Promise<R> {
	if (signal === undefined) return read();
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		read().then(
			(result) => {
				signal.removeEventListener("abort", onAbort);
				resolve(result);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

export type OpenAICompatibleInputModality = "text" | "image";

export type OpenAICompatibleReasoningLevel =
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

const REASONING_LEVEL_RANK: Readonly<Record<OpenAICompatibleReasoningLevel, number>> = {
	minimal: 0,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 4,
	max: 5,
};

function resolveReasoningEffort(
	supportsReasoning: boolean,
	requested: OpenAICompatibleReasoningLevel | undefined,
	modelConfig: OpenAICompatibleModelConfig | undefined,
): OpenAICompatibleReasoningLevel | undefined {
	if (!supportsReasoning) return undefined;
	if (requested === undefined) return modelConfig?.defaultReasoningLevel;
	const levels = modelConfig?.reasoningLevels;
	if (levels === undefined || levels.length === 0 || levels.includes(requested)) {
		return requested;
	}
	const requestedRank = REASONING_LEVEL_RANK[requested];
	const sorted = levels.toSorted((a, b) => REASONING_LEVEL_RANK[a] - REASONING_LEVEL_RANK[b]);
	const atOrBelow = sorted.findLast((level) => REASONING_LEVEL_RANK[level] <= requestedRank);
	if (atOrBelow !== undefined) return atOrBelow;
	const lowest = sorted[0];
	if (lowest === undefined) return undefined;
	// Never upscale a low-budget request (such as gate/sidechat `minimal`) into `high` or above;
	// omit `reasoning_effort` so the provider does not spend a high reasoning budget and time out.
	if (
		requestedRank <= REASONING_LEVEL_RANK.low &&
		REASONING_LEVEL_RANK[lowest] >= REASONING_LEVEL_RANK.high
	) {
		return undefined;
	}
	return lowest;
}

interface OpenAIRequest {
	readonly model: string;
	readonly messages: readonly OpenAIMessage[];
	readonly max_completion_tokens?: number;
	readonly reasoning_effort?: OpenAICompatibleReasoningLevel;
	readonly temperature?: number;
	readonly top_p?: number;
	readonly stop?: readonly string[];
	readonly stream?: true;
	readonly stream_options?: { readonly include_usage: true };
	readonly tools?: readonly OpenAITool[];
	readonly tool_choice?: "auto" | "none";
}

type OpenAIMessage =
	| { readonly role: "system"; readonly content: string }
	| {
			readonly role: "user";
			readonly content: string | readonly OpenAIUserContentPart[];
	  }
	| {
			readonly role: "assistant";
			readonly content: string | null;
			readonly reasoning_content?: string;
			readonly tool_calls?: readonly {
				readonly id: string;
				readonly type: "function";
				readonly function: { readonly name: string; readonly arguments: string };
			}[];
	  }
	| { readonly role: "tool"; readonly content: string; readonly tool_call_id: string };

type OpenAIUserContentPart =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image_url"; readonly image_url: { readonly url: string } };

interface OpenAITool {
	readonly type: "function";
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: Tool["parameters"];
	};
}

interface OpenAIReasoningDetail {
	readonly text?: string | null;
	readonly summary?: string | null;
}

interface OpenAIResponse {
	readonly choices?: readonly {
		readonly message?: {
			readonly content?: string | null;
			readonly reasoning?: string | null;
			readonly reasoning_content?: string | null;
			readonly reasoning_details?: readonly OpenAIReasoningDetail[] | null;
			readonly thinking?: string | null;
			readonly tool_calls?: readonly {
				readonly id?: string;
				readonly type?: string;
				readonly function?: { readonly name?: string; readonly arguments?: string };
			}[];
		};
		readonly finish_reason?: string;
	}[];
	readonly id?: string;
	readonly model?: string;
	readonly usage?: {
		readonly prompt_tokens?: number;
		readonly completion_tokens?: number;
		readonly prompt_tokens_details?: { readonly cached_tokens?: number };
		readonly completion_tokens_details?: { readonly reasoning_tokens?: number };
	};
}

interface OpenAIError {
	readonly error?: { readonly message?: unknown };
	readonly message?: unknown;
}

interface OpenAIStreamToolCall {
	readonly index?: number;
	readonly id?: string;
	readonly type?: string;
	readonly function?: { readonly name?: string; readonly arguments?: string };
}

interface OpenAIStreamDelta {
	readonly content?: string | null;
	readonly reasoning?: string | null;
	readonly reasoning_content?: string | null;
	readonly reasoning_details?: readonly OpenAIReasoningDetail[] | null;
	readonly thinking?: string | null;
	readonly tool_calls?: readonly OpenAIStreamToolCall[];
}

interface OpenAIStreamChunk {
	readonly choices?: readonly {
		readonly delta?: OpenAIStreamDelta;
		readonly finish_reason?: string | null;
	}[];
	readonly error?: { readonly message?: unknown };
	readonly id?: string;
	readonly model?: string;
	readonly usage?: OpenAIResponse["usage"];
}

const usageDefaults: Usage = {
	cacheRead: 0,
	cacheWrite: 0,
	cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
	input: 0,
	output: 0,
	totalTokens: 0,
};

function assertNonEmpty(value: string, label: string): string {
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new Error(`${label} must not be empty`);
	return trimmed;
}

function normalizeBaseUrl(value: string): string {
	return assertNonEmpty(value, "Base URL").replace(/\/+$/, "");
}

function usage(input: number, output: number, cacheRead: number): Usage {
	const total = input + output + cacheRead;
	return {
		...usageDefaults,
		cacheRead,
		input,
		output,
		totalTokens: total,
	};
}

/** Provider usage object to an assistant usage record; streamed providers may only send it at the end. */
function usageFromPayload(payload: OpenAIResponse["usage"]): Usage {
	const promptTokens = payload?.prompt_tokens ?? 0;
	const cachedTokens = Math.min(promptTokens, payload?.prompt_tokens_details?.cached_tokens ?? 0);
	const base = usage(promptTokens - cachedTokens, payload?.completion_tokens ?? 0, cachedTokens);
	const reasoning = payload?.completion_tokens_details?.reasoning_tokens;
	return reasoning === undefined ? base : { ...base, reasoning };
}

/** Raw `data:` payloads of a server-sent event response, in arrival order. */
async function* readSseData(
	response: Response,
	progress?: { readonly signal: AbortSignal; readonly onChunk: () => void },
): AsyncGenerator<string> {
	const body = response.body;
	if (body === null) return;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let data: string[] = [];
	try {
		while (true) {
			const { done, value } = await readWithSignal(() => reader.read(), progress?.signal);
			if (done) break;
			progress?.onChunk();
			buffer += decoder.decode(value, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				let line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.length === 0) {
					if (data.length > 0) {
						yield data.join("\n");
						data = [];
					}
				} else if (line.startsWith("data:")) {
					data.push(line.slice(5).replace(/^ /, ""));
				}
				newline = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
			if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
		}
		if (data.length > 0) yield data.join("\n");
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

/** Replay a completed message as granular events, for providers that answered with JSON. */
function replayAssistantMessage(
	message: AssistantMessage,
	output: AssistantMessageEventStream,
): void {
	for (const [index, block] of message.content.entries()) {
		if (block.type === "thinking") {
			output.push({
				type: "thinking_start",
				contentIndex: index,
				partial: { ...message, content: [] },
			});
			output.push({
				type: "thinking_delta",
				contentIndex: index,
				delta: block.thinking,
				partial: message,
			});
			output.push({
				type: "thinking_end",
				contentIndex: index,
				content: block.thinking,
				partial: message,
			});
		}
		if (block.type === "text") {
			output.push({
				type: "text_start",
				contentIndex: index,
				partial: { ...message, content: [] },
			});
			output.push({
				type: "text_delta",
				contentIndex: index,
				delta: block.text,
				partial: message,
			});
			output.push({
				type: "text_end",
				contentIndex: index,
				content: block.text,
				partial: message,
			});
		}
	}
	for (const [index, block] of message.content.entries()) {
		if (block.type !== "toolCall") continue;
		output.push({
			type: "toolcall_start",
			contentIndex: index,
			partial: { ...message, content: [] },
		});
		output.push({
			type: "toolcall_delta",
			contentIndex: index,
			delta: JSON.stringify(block.arguments),
			partial: message,
		});
		output.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message });
	}
}

function errorAssistantMessage(model: Model<Api>, error: Error): AssistantMessage {
	return {
		api: model.api,
		content: [],
		model: model.id,
		provider: model.provider,
		role: "assistant",
		stopReason: "error",
		timestamp: Date.now(),
		usage: usageDefaults,
		errorMessage: error.message,
	};
}

async function readErrorMessage(response: Response): Promise<string> {
	const fallback = `OpenAI-compatible request failed (${response.status})`;
	const raw = await response.text().catch(() => "");
	if (raw.length === 0) return fallback;
	try {
		const parsed = JSON.parse(raw) as OpenAIError;
		const message = parsed.error?.message ?? parsed.message;
		if (typeof message === "string" && message.trim().length > 0) {
			return `${fallback}: ${message.trim()}`;
		}
	} catch {}
	return `${fallback}: ${raw.slice(0, 500)}`;
}

function parseToolArguments(
	raw: string,
	toolCallId: string,
): {
	arguments: AssistantMessage["content"][number] extends infer Content
		? Content extends { type: "toolCall"; arguments: infer Arguments }
			? Arguments
			: never
		: never;
	argumentsError?: string;
} {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { arguments: {}, argumentsError: "Tool arguments must be a JSON object" };
		}
		return { arguments: parsed as Record<string, never> };
	} catch (error) {
		return {
			arguments: {},
			argumentsError: `Invalid tool arguments for ${toolCallId}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function extractReasoningText(
	source:
		| {
				readonly reasoning?: string | null;
				readonly reasoning_content?: string | null;
				readonly reasoning_details?: readonly OpenAIReasoningDetail[] | null;
				readonly thinking?: string | null;
		  }
		| undefined,
): string | undefined {
	if (source === undefined) return undefined;
	if (typeof source.reasoning_content === "string" && source.reasoning_content.length > 0) {
		return source.reasoning_content;
	}
	if (typeof source.reasoning === "string" && source.reasoning.length > 0) {
		return source.reasoning;
	}
	if (typeof source.thinking === "string" && source.thinking.length > 0) {
		return source.thinking;
	}
	if (Array.isArray(source.reasoning_details) && source.reasoning_details.length > 0) {
		const parts: string[] = [];
		for (const detail of source.reasoning_details) {
			const chunk =
				typeof detail?.text === "string" && detail.text.length > 0
					? detail.text
					: typeof detail?.summary === "string" && detail.summary.length > 0
						? detail.summary
						: undefined;
			if (chunk !== undefined) parts.push(chunk);
		}
		if (parts.length > 0) return parts.join("");
	}
	return undefined;
}

const INLINE_THINKING_OPEN = /<(think|thought|thinking)(?::[^>\s]+)?>/iu;
const INLINE_THINKING_MAX_TAG_LEN = 48;

/**
 * Split inline `<think>...</think>` (and `<thought>`, `<thinking>`, `<think:id>`) emitted inside
 * `content` into `thinking` vs `text` pieces, preserving `<think>` tags inside fenced code blocks.
 * Buffers short trailing partial tags so tags split across SSE chunks never leak into `text`.
 */
class InlineThinkingSplitter {
	#buffer = "";
	#inThinking: string | undefined;
	#fenceChar: "`" | "~" | undefined;
	#fenceLen = 0;
	#atLineStart = true;

	push(chunk: string): { readonly kind: "thinking" | "text"; readonly value: string }[] {
		if (chunk.length === 0) return [];
		this.#buffer += chunk;
		return this.#drain(false);
	}

	flush(): { readonly kind: "thinking" | "text"; readonly value: string }[] {
		return this.#drain(true);
	}

	#drain(final: boolean): { readonly kind: "thinking" | "text"; readonly value: string }[] {
		const out: { readonly kind: "thinking" | "text"; readonly value: string }[] = [];
		const emit = (kind: "thinking" | "text", value: string) => {
			if (value.length === 0) return;
			if (kind === "text") {
				this.#updateFenceState(value);
			}
			const last = out.at(-1);
			if (last !== undefined && last.kind === kind) {
				out[out.length - 1] = { kind, value: last.value + value };
			} else {
				out.push({ kind, value });
			}
		};

		while (this.#buffer.length > 0) {
			if (this.#inThinking !== undefined) {
				const closePattern = new RegExp(`<\\/${this.#inThinking}(?::[^>\\s]+)?\\s*>`, "iu");
				const match = closePattern.exec(this.#buffer);
				if (match !== null) {
					emit("thinking", this.#buffer.slice(0, match.index));
					this.#buffer = this.#buffer.slice(match.index + match[0].length);
					this.#inThinking = undefined;
					continue;
				}
				if (!final) {
					const hold = this.#partialTagStart(this.#buffer);
					if (hold >= 0) {
						emit("thinking", this.#buffer.slice(0, hold));
						this.#buffer = this.#buffer.slice(hold);
						break;
					}
				}
				emit("thinking", this.#buffer);
				this.#buffer = "";
				break;
			}

			// Outside thinking: if we're inside a fenced code block, scan line by line until it closes.
			if (this.#fenceChar !== undefined) {
				const newline = this.#buffer.indexOf("\n");
				if (newline < 0) {
					if (!final) break;
					emit("text", this.#buffer);
					this.#buffer = "";
					break;
				}
				emit("text", this.#buffer.slice(0, newline + 1));
				this.#buffer = this.#buffer.slice(newline + 1);
				continue;
			}

			// Outside thinking and outside a code fence: check whether a code fence starts before any
			// inline thinking tag.
			const fenceIdx = this.#nextFenceStart(this.#buffer);
			const openMatch = INLINE_THINKING_OPEN.exec(this.#buffer);
			const openIdx = openMatch?.index ?? Number.POSITIVE_INFINITY;

			if (fenceIdx < openIdx) {
				const newline = this.#buffer.indexOf("\n", fenceIdx);
				if (newline < 0) {
					if (!final) {
						emit("text", this.#buffer.slice(0, fenceIdx));
						this.#buffer = this.#buffer.slice(fenceIdx);
						break;
					}
					emit("text", this.#buffer);
					this.#buffer = "";
					break;
				}
				emit("text", this.#buffer.slice(0, newline + 1));
				this.#buffer = this.#buffer.slice(newline + 1);
				continue;
			}

			if (openMatch !== null) {
				emit("text", this.#buffer.slice(0, openMatch.index));
				this.#buffer = this.#buffer.slice(openMatch.index + openMatch[0].length);
				this.#inThinking = (openMatch[1] ?? "think").toLowerCase();
				continue;
			}

			if (!final) {
				const holdTag = this.#partialTagStart(this.#buffer);
				const holdFence = this.#partialFenceStart(this.#buffer);
				const hold =
					holdTag >= 0 && holdFence >= 0
						? Math.min(holdTag, holdFence)
						: holdTag >= 0
							? holdTag
							: holdFence;
				if (hold >= 0) {
					emit("text", this.#buffer.slice(0, hold));
					this.#buffer = this.#buffer.slice(hold);
					break;
				}
			}

			emit("text", this.#buffer);
			this.#buffer = "";
		}

		return out;
	}

	#partialTagStart(text: string): number {
		const lastLt = text.lastIndexOf("<");
		if (lastLt < 0) return -1;
		if (text.length - lastLt > INLINE_THINKING_MAX_TAG_LEN) return -1;
		if (text.indexOf(">", lastLt) >= 0) return -1;
		const tail = text.slice(lastLt).toLowerCase();
		if (this.#inThinking !== undefined) {
			const prefix = `</${this.#inThinking}`;
			if (prefix.startsWith(tail) || tail.startsWith(prefix)) return lastLt;
			return -1;
		}
		const candidates = ["<think", "<thought", "<thinking"];
		if (candidates.some((candidate) => candidate.startsWith(tail) || tail.startsWith(candidate))) {
			return lastLt;
		}
		return -1;
	}

	#partialFenceStart(text: string): number {
		const lastNl = text.lastIndexOf("\n");
		const lineStart = lastNl < 0 ? (this.#atLineStart ? 0 : -1) : lastNl + 1;
		if (lineStart < 0) return -1;
		const tail = text.slice(lineStart);
		if (/^ {0,3}(?:`{1,2}|~{1,2})$/u.test(tail)) return lineStart;
		return -1;
	}

	#nextFenceStart(text: string): number {
		let pos = 0;
		let lineStart = this.#atLineStart;
		while (pos < text.length) {
			if (lineStart) {
				const match = /^ {0,3}(`{3,}|~{3,})/u.exec(text.slice(pos));
				if (match !== null) return pos;
			}
			const nl = text.indexOf("\n", pos);
			if (nl < 0) break;
			pos = nl + 1;
			lineStart = true;
		}
		return Number.POSITIVE_INFINITY;
	}

	#updateFenceState(text: string): void {
		let pos = 0;
		while (pos < text.length) {
			const nl = text.indexOf("\n", pos);
			const end = nl < 0 ? text.length : nl;
			if (this.#atLineStart) {
				const line = text.slice(pos, end);
				if (this.#fenceChar === undefined) {
					const open = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
					if (open !== null && open[1] !== undefined) {
						this.#fenceChar = open[1][0] as "`" | "~";
						this.#fenceLen = open[1].length;
					}
				} else {
					const close = new RegExp(`^ {0,3}${this.#fenceChar}{${this.#fenceLen},}[ \\t\\r]*$`, "u");
					if (close.test(line)) {
						this.#fenceChar = undefined;
						this.#fenceLen = 0;
					}
				}
			}
			if (nl < 0) {
				this.#atLineStart = false;
				break;
			}
			pos = nl + 1;
			this.#atLineStart = true;
		}
	}
}

function buildAssistantMessage(model: Model<Api>, payload: OpenAIResponse): AssistantMessage {
	const choice = payload.choices?.[0];
	const message = choice?.message;
	const toolCalls: AssistantMessage["content"] = [];
	if (message?.tool_calls) {
		for (const [index, rawCall] of message.tool_calls.entries()) {
			if (rawCall.type !== undefined && rawCall.type !== "function") continue;
			const callId = rawCall.id ?? `tool-call-${index}`;
			const name = rawCall.function?.name ?? "";
			if (name.length === 0) continue;
			const parsed = parseToolArguments(rawCall.function?.arguments ?? "{}", callId);
			toolCalls.push({
				type: "toolCall",
				id: callId,
				name,
				arguments: parsed.arguments,
				...(parsed.argumentsError === undefined ? {} : { argumentsError: parsed.argumentsError }),
			});
		}
	}
	const rawText = message?.content ?? "";
	const finishReason = choice?.finish_reason;
	const reasoning = extractReasoningText(message);
	const content: AssistantMessage["content"] = [];
	if (reasoning !== undefined) {
		content.push({ type: "thinking", thinking: reasoning });
	}
	if (rawText.length > 0) {
		const splitter = new InlineThinkingSplitter();
		for (const piece of [...splitter.push(rawText), ...splitter.flush()]) {
			if (piece.kind === "thinking") {
				content.push({ type: "thinking", thinking: piece.value });
			} else {
				content.push({ type: "text", text: piece.value });
			}
		}
	}
	content.push(...toolCalls);
	const stopReason: "toolUse" | "length" | "stop" =
		toolCalls.length > 0 ? "toolUse" : finishReason === "length" ? "length" : "stop";
	return {
		api: model.api,
		content,
		model: model.id,
		provider: model.provider,
		role: "assistant",
		stopReason,
		timestamp: Date.now(),
		usage: usageFromPayload(payload.usage),
		...(payload.id === undefined ? {} : { responseId: payload.id }),
		...(payload.model === undefined ? {} : { responseModel: payload.model }),
		...(finishReason === undefined ? {} : { rawStopReason: finishReason }),
	};
}

function messageToOpenAI(
	message: TranscriptContext["messages"][number],
	index: number,
	lastUserIndex: number,
): OpenAIMessage | undefined {
	if (message.role === "system") {
		const text = getSystemMessageText(message);
		return text.length > 0 ? { role: "system", content: text } : undefined;
	}
	if (message.role === "user") {
		if (typeof message.content === "string") {
			return { role: "user", content: message.content };
		}
		const parts: OpenAIUserContentPart[] = message.content.map((block) =>
			block.type === "text"
				? { type: "text", text: block.text }
				: {
						type: "image_url",
						image_url: { url: `data:${block.mimeType};base64,${block.data}` },
					},
		);
		return {
			role: "user",
			content: parts.every((part) => part.type === "text")
				? parts.map((part) => (part.type === "text" ? part.text : "")).join("")
				: parts,
		};
	}
	if (message.role === "assistant") {
		const text = contentText(
			message.content.filter((block) => block.type !== "toolCall" && block.type !== "thinking"),
		);
		const thinking =
			lastUserIndex >= 0 && index > lastUserIndex
				? message.content
						.flatMap((block) =>
							block.type === "thinking" && block.thinking.length > 0 ? [block.thinking] : [],
						)
						.join("\n")
				: "";
		const toolCalls = message.content.flatMap((block) => {
			if (block.type !== "toolCall") return [];
			return [
				{
					id: block.id,
					type: "function" as const,
					function: { name: block.name, arguments: JSON.stringify(block.arguments) },
				},
			];
		});
		return {
			role: "assistant",
			content: text.length > 0 ? text : null,
			...(thinking.length > 0 ? { reasoning_content: thinking } : {}),
			...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
		};
	}
	return {
		role: "tool",
		content: contentText(message.content),
		tool_call_id: message.toolCallId,
	};
}

/**
 * OpenAI-compatible APIs reject image blocks on `role: "tool"` messages, so images returned by
 * a run of tool calls travel in one follow-up `user` message after the run. Vision-incapable
 * models never receive that message, which keeps their requests text-only.
 */
function toolResultImageMessage(
	images: readonly {
		readonly data: string;
		readonly mimeType: string;
		readonly toolName: string;
	}[],
): OpenAIMessage {
	const toolNames = [...new Set(images.map((image) => image.toolName))];
	const label =
		images.length === 1
			? `Image returned by ${toolNames.join(", ")}.`
			: `${images.length} images returned by ${toolNames.join(", ")}.`;
	return {
		role: "user",
		content: [
			{ type: "text", text: label },
			...images.map((image) => ({
				type: "image_url" as const,
				image_url: { url: `data:${image.mimeType};base64,${image.data}` },
			})),
		],
	};
}

function openAITools(tools: readonly Tool[]): OpenAITool[] {
	return tools.map((tool) => ({
		type: "function",
		function: {
			description: tool.description,
			name: tool.name,
			parameters: tool.parameters,
		},
	}));
}

/** Single-line text of one converted request message, for the trace-level request preview. */
function openAIMessageText(message: OpenAIMessage): string {
	if (message.role === "tool") return message.content;
	if (message.role === "assistant") return message.content ?? "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "[image]")).join(" ");
}

/**
 * Consume an OpenAI-compatible SSE response and publish each delta as it arrives.
 *
 * The provider API is the only place a token can wait: a request that buffers the whole body
 * before replaying it gives the WebUI nothing until the model has already answered. Every
 * `delta` here is pushed immediately, so durable's throttled `pi.live` commit sees text,
 * reasoning, and tool-call arguments while the model is still producing them.
 */
async function consumeOpenAIStream(
	model: Model<Api>,
	response: Response,
	output: AssistantMessageEventStream,
	timestamp: number,
	progress?: { readonly signal: AbortSignal; readonly onChunk: () => void },
): Promise<AssistantMessage> {
	const content: AssistantMessage["content"] = [];
	const base: AssistantMessage = {
		api: model.api,
		content,
		model: model.id,
		provider: model.provider,
		role: "assistant",
		stopReason: "pending",
		timestamp,
		usage: usage(0, 0, 0),
	};
	const partial = (): AssistantMessage => ({ ...base, content: [...content] });
	let thinking:
		| { block: Extract<AssistantMessage["content"][number], { type: "thinking" }>; index: number }
		| undefined;
	let text:
		| { block: Extract<AssistantMessage["content"][number], { type: "text" }>; index: number }
		| undefined;
	const toolCalls = new Map<
		number,
		{
			block: Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
			index: number;
			rawArguments: string;
		}
	>();
	let responseId: string | undefined;
	let responseModel: string | undefined;
	let rawStopReason: string | undefined;
	let messageUsage = usage(0, 0, 0);
	let sawChoice = false;

	const closeThinking = () => {
		if (thinking === undefined) return;
		output.push({
			type: "thinking_end",
			contentIndex: thinking.index,
			content: thinking.block.thinking,
			partial: partial(),
		});
		thinking = undefined;
	};
	const closeText = () => {
		if (text === undefined) return;
		output.push({
			type: "text_end",
			contentIndex: text.index,
			content: text.block.text,
			partial: partial(),
		});
		text = undefined;
	};
	const startThinking = () => {
		if (thinking !== undefined) return thinking;
		output.push({ type: "thinking_start", contentIndex: content.length, partial: partial() });
		const block = { type: "thinking" as const, thinking: "" };
		content.push(block);
		thinking = { block, index: content.length - 1 };
		return thinking;
	};
	const startText = () => {
		if (text !== undefined) return text;
		output.push({ type: "text_start", contentIndex: content.length, partial: partial() });
		const block = { type: "text" as const, text: "" };
		content.push(block);
		text = { block, index: content.length - 1 };
		return text;
	};

	const contentSplitter = new InlineThinkingSplitter();
	const emitThinkingDelta = (value: string) => {
		if (value.length === 0) return;
		if (text !== undefined) closeText();
		const current = startThinking();
		current.block.thinking += value;
		output.push({
			type: "thinking_delta",
			contentIndex: current.index,
			delta: value,
			partial: partial(),
		});
	};
	const emitTextDelta = (value: string) => {
		if (value.length === 0) return;
		if (thinking !== undefined) closeThinking();
		const current = startText();
		current.block.text += value;
		output.push({
			type: "text_delta",
			contentIndex: current.index,
			delta: value,
			partial: partial(),
		});
	};
	const flushContentSplitter = () => {
		for (const piece of contentSplitter.flush()) {
			if (piece.kind === "thinking") emitThinkingDelta(piece.value);
			else emitTextDelta(piece.value);
		}
	};

	for await (const data of readSseData(response, progress)) {
		if (data.trim() === "[DONE]") break;
		let chunk: OpenAIStreamChunk;
		try {
			chunk = JSON.parse(data) as OpenAIStreamChunk;
		} catch {
			continue;
		}
		const errorMessage = chunk.error?.message;
		if (typeof errorMessage === "string" && errorMessage.length > 0) {
			throw new Error(`OpenAI-compatible stream failed: ${errorMessage}`);
		}
		if (chunk.id !== undefined) responseId ??= chunk.id;
		if (chunk.model !== undefined) responseModel ??= chunk.model;
		if (chunk.usage !== undefined) messageUsage = usageFromPayload(chunk.usage);
		const choice = chunk.choices?.[0];
		if (choice === undefined) continue;
		sawChoice = true;
		if (typeof choice.finish_reason === "string") rawStopReason = choice.finish_reason;
		const delta = choice.delta;
		if (delta === undefined) continue;

		const reasoning = extractReasoningText(delta);
		if (reasoning !== undefined) {
			flushContentSplitter();
			emitThinkingDelta(reasoning);
		}
		if (typeof delta.content === "string" && delta.content.length > 0) {
			for (const piece of contentSplitter.push(delta.content)) {
				if (piece.kind === "thinking") emitThinkingDelta(piece.value);
				else emitTextDelta(piece.value);
			}
		}
		for (const call of delta.tool_calls ?? []) {
			const key = call.index ?? 0;
			let current = toolCalls.get(key);
			if (current === undefined) {
				flushContentSplitter();
				if (thinking !== undefined) closeThinking();
				if (text !== undefined) closeText();
				const block = {
					arguments: {},
					id: call.id ?? `tool-call-${key}`,
					name: call.function?.name ?? "",
					type: "toolCall" as const,
				};
				output.push({
					type: "toolcall_start",
					contentIndex: content.length,
					partial: partial(),
				});
				content.push(block);
				current = { block, index: content.length - 1, rawArguments: "" };
				toolCalls.set(key, current);
			} else {
				if (current.block.name.length === 0 && call.function?.name !== undefined) {
					current.block.name = call.function.name;
				}
				if (call.id !== undefined) current.block.id = call.id;
			}
			const argumentPart = call.function?.arguments;
			if (typeof argumentPart === "string" && argumentPart.length > 0) {
				current.rawArguments += argumentPart;
				output.push({
					type: "toolcall_delta",
					contentIndex: current.index,
					delta: argumentPart,
					partial: partial(),
				});
			}
		}
	}

	if (!sawChoice) throw new Error("OpenAI-compatible stream contained no choices");
	flushContentSplitter();
	if (thinking !== undefined) closeThinking();
	if (text !== undefined) closeText();
	for (const current of [...toolCalls.values()].toSorted((a, b) => a.index - b.index)) {
		const parsed = parseToolArguments(
			current.rawArguments.length === 0 ? "{}" : current.rawArguments,
			current.block.id,
		);
		current.block.arguments = parsed.arguments;
		if (parsed.argumentsError !== undefined) current.block.argumentsError = parsed.argumentsError;
		output.push({
			type: "toolcall_end",
			contentIndex: current.index,
			toolCall: current.block,
			partial: partial(),
		});
	}
	const stopReason: "toolUse" | "length" | "stop" =
		toolCalls.size > 0 ? "toolUse" : rawStopReason === "length" ? "length" : "stop";
	return {
		...base,
		content,
		...(responseId === undefined ? {} : { responseId }),
		...(responseModel === undefined ? {} : { responseModel }),
		...(rawStopReason === undefined ? {} : { rawStopReason }),
		stopReason,
		usage: messageUsage,
	};
}

/**
 * Sampling fields for one request: pi-ai request options win over the model's configured
 * defaults. `samplingParams.top_p`/`stop` come from pi-ai's pass-through sampling map.
 *
 * Sampling is explicit operator intent, so reasoning models keep it too. Some providers reject
 * `temperature`/`top_p` together with `reasoning_effort`; forwarding the configured values lets
 * that surface as a clear provider error instead of silently ignoring a saved setting.
 */
function requestSampling(
	modelConfig: OpenAICompatibleModelConfig | undefined,
	options: SimpleStreamOptions | undefined,
): Pick<OpenAIRequest, "temperature" | "top_p" | "stop"> {
	const params = options?.samplingParams;
	const paramTopP = typeof params?.top_p === "number" ? params.top_p : undefined;
	const paramStop =
		Array.isArray(params?.stop) && params.stop.every((value) => typeof value === "string")
			? (params.stop as string[])
			: undefined;
	const temperature = options?.temperature ?? modelConfig?.temperature;
	const topP = paramTopP ?? modelConfig?.topP;
	const stop = paramStop ?? modelConfig?.stop;
	return {
		...(temperature === undefined ? {} : { temperature }),
		...(topP === undefined ? {} : { top_p: topP }),
		...(stop === undefined || stop.length === 0 ? {} : { stop }),
	};
}

/** The Responses API rejects `max_output_tokens` below this value. */
const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;

/** One request body plus the trace metadata the stream logs before it sends. */
interface PreparedRequest {
	readonly body: unknown;
	readonly url: string;
	readonly messageCount: number;
	readonly toolCount: number;
	readonly maxOutputTokens: number;
	readonly reasoningEffort: string | undefined;
	readonly declaredToolNames: readonly string[];
	readonly lastMessageRole: string | undefined;
	readonly lastMessagePreview: string | undefined;
}

function prepareCompletionsRequest(
	baseUrl: string,
	model: Model<Api>,
	context: TranscriptContext,
	modelConfig: OpenAICompatibleModelConfig | undefined,
	options: SimpleStreamOptions | undefined,
): PreparedRequest {
	const collapsedContext = collapseSystemMessages(context);
	const messages: OpenAIMessage[] = [];
	let lastUserIndex = -1;
	for (const [index, message] of collapsedContext.messages.entries()) {
		if (message.role === "user") lastUserIndex = index;
	}
	const supportsImageInput = model.input.includes("image");
	let pendingToolImages: { data: string; mimeType: string; toolName: string }[] | undefined;
	const flushToolImages = () => {
		if (pendingToolImages !== undefined) {
			messages.push(toolResultImageMessage(pendingToolImages));
		}
		pendingToolImages = undefined;
	};
	for (const [index, message] of collapsedContext.messages.entries()) {
		// Images belong after the whole contiguous tool run, never between `tool` messages.
		if (message.role !== "toolResult") flushToolImages();
		const converted = messageToOpenAI(message, index, lastUserIndex);
		if (converted) messages.push(converted);
		if (!supportsImageInput || message.role !== "toolResult") continue;
		for (const block of message.content) {
			if (block.type !== "image") continue;
			const images = pendingToolImages ?? [];
			images.push({ data: block.data, mimeType: block.mimeType, toolName: message.toolName });
			pendingToolImages = images;
		}
	}
	flushToolImages();
	const declaredTools = getCurrentTools(collapsedContext.messages);
	const supportsTools = modelConfig?.supportsTools ?? true;
	const requestedTools = options?.toolChoice === "none" ? [] : declaredTools;
	const tools = supportsTools ? openAITools(requestedTools) : [];
	const maxOutputTokens = resolveMaxOutputTokens(model, options);
	const reasoningEffort = resolveReasoningEffort(
		model.reasoning === true,
		options?.reasoning,
		modelConfig,
	);
	const sampling = requestSampling(modelConfig, options);
	const body: OpenAIRequest = {
		model: model.id,
		messages,
		max_completion_tokens: maxOutputTokens,
		...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
		...sampling,
		stream: true,
		stream_options: { include_usage: true },
		...(tools.length > 0 ? { tools, tool_choice: options?.toolChoice ?? "auto" } : {}),
	};
	const lastMessage = messages.findLast(
		(message) => message.role === "user" || message.role === "tool",
	);
	return {
		body,
		declaredToolNames: declaredTools.map((tool) => tool.name),
		lastMessagePreview:
			lastMessage === undefined ? undefined : previewText(openAIMessageText(lastMessage)),
		lastMessageRole: lastMessage?.role,
		maxOutputTokens,
		messageCount: messages.length,
		reasoningEffort,
		toolCount: tools.length,
		url: `${baseUrl}/chat/completions`,
	};
}

function prepareResponsesRequest(
	baseUrl: string,
	model: Model<Api>,
	context: TranscriptContext,
	modelConfig: OpenAICompatibleModelConfig | undefined,
	options: SimpleStreamOptions | undefined,
): PreparedRequest {
	const collapsedContext = collapseSystemMessages(context);
	const input = buildResponsesInput(model, collapsedContext);
	const declaredTools = getCurrentTools(collapsedContext.messages);
	const supportsTools = modelConfig?.supportsTools ?? true;
	const tools =
		supportsTools && options?.toolChoice !== "none"
			? responsesToolsFor(model, collapsedContext, true)
			: [];
	const maxOutputTokens = resolveMaxOutputTokens(model, options);
	const requestedLevel = model.reasoning
		? resolveReasoningEffort(
				true,
				options?.reasoning ?? modelConfig?.defaultReasoningLevel,
				modelConfig,
			)
		: undefined;
	const effort = responsesReasoningEffort(requestedLevel, modelConfig);
	const sampling = requestSampling(modelConfig, options);
	const toolChoice = responsesToolChoice(options?.toolChoice);
	const body: OpenAIResponsesRequest = {
		model: model.id,
		input,
		stream: true,
		store: false,
		max_output_tokens: Math.max(maxOutputTokens, OPENAI_RESPONSES_MIN_OUTPUT_TOKENS),
		...sampling,
		...(effort === undefined
			? {}
			: { reasoning: { effort, summary: "auto" }, include: ["reasoning.encrypted_content"] }),
		...(tools.length > 0 ? { tools } : {}),
		...(tools.length > 0 && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
	};
	const lastItem = input.at(-1);
	return {
		body,
		declaredToolNames: declaredTools.map((tool) => tool.name),
		lastMessagePreview: previewText(responsesInputText(lastItem)),
		lastMessageRole: isRecord(lastItem)
			? (readString(lastItem.role) ?? readString(lastItem.type))
			: undefined,
		maxOutputTokens,
		messageCount: input.length,
		reasoningEffort: effort,
		toolCount: tools.length,
		url: `${baseUrl}/responses`,
	};
}

function resolveMaxOutputTokens(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
): number {
	const maxOutputTokens = Math.min(
		model.maxTokens ?? Number.POSITIVE_INFINITY,
		options?.maxTokens ?? Number.POSITIVE_INFINITY,
	);
	if (!Number.isFinite(maxOutputTokens)) {
		throw new Error(`Model has no output token limit: ${model.id}`);
	}
	return maxOutputTokens;
}

/** Flat text of one Responses input item, for the trace-level request preview. */
function responsesInputText(item: unknown): string {
	if (!isRecord(item)) return "";
	const content = item.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!isRecord(part)) return "";
			const text = readString(part.text);
			if (text !== undefined) return text;
			return part.type === "input_image" ? "[image]" : "";
		})
		.filter((part) => part.length > 0)
		.join(" ");
}

type ResponsesStreamEvent = Record<string, unknown>;

interface ResponsesUsage {
	readonly input_tokens?: number;
	readonly output_tokens?: number;
	readonly total_tokens?: number;
	readonly input_tokens_details?: { readonly cached_tokens?: number };
	readonly output_tokens_details?: { readonly reasoning_tokens?: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Usage of a Responses payload (`input_tokens`/`output_tokens`) as an assistant usage record. */
function usageFromResponses(payload: ResponsesUsage | undefined): Usage {
	const inputTokens = payload?.input_tokens ?? 0;
	const cachedTokens = Math.min(inputTokens, payload?.input_tokens_details?.cached_tokens ?? 0);
	const base = usage(inputTokens - cachedTokens, payload?.output_tokens ?? 0, cachedTokens);
	const reasoning = payload?.output_tokens_details?.reasoning_tokens;
	return reasoning === undefined ? base : { ...base, reasoning };
}

/** Upstream `reasoning.effort` for one thinking level, honoring the model's own level map. */
function responsesReasoningEffort(
	requested: OpenAICompatibleReasoningLevel | undefined,
	modelConfig: OpenAICompatibleModelConfig | undefined,
): string | undefined {
	if (requested === undefined) return undefined;
	const mapped = modelConfig?.thinkingLevelMap?.[requested];
	return mapped === undefined || mapped === null ? requested : mapped;
}

function responsesToolChoice(
	toolChoice: SimpleStreamOptions["toolChoice"],
): "auto" | "none" | "required" | undefined {
	if (toolChoice === undefined) return undefined;
	if (toolChoice === "auto" || toolChoice === "none" || toolChoice === "required") {
		return toolChoice;
	}
	return undefined;
}

/**
 * One Responses request body. Everything except `model`/`input`/`stream` is omitted when unset so
 * an upstream that rejects unknown fields (OpenAI, Azure) never sees a `null` placeholder.
 */
interface OpenAIResponsesRequest {
	readonly model: string;
	readonly input: readonly unknown[];
	readonly stream: true;
	readonly store: false;
	readonly max_output_tokens?: number;
	readonly temperature?: number;
	readonly top_p?: number;
	readonly stop?: readonly string[];
	readonly reasoning?: { readonly effort: string; readonly summary?: string };
	readonly include?: readonly string[];
	readonly tools?: readonly unknown[];
	readonly tool_choice?: string;
}

/**
 * Converts the transcript into the Responses `input` item list. pi-ai owns this conversion, so
 * tool-call ids, reasoning replays, and image parts stay exactly what the Responses API expects.
 */
function buildResponsesInput(model: Model<Api>, context: TranscriptContext): readonly unknown[] {
	const collapsed = collapseSystemMessages(context);
	// The provider id is not in pi-ai's Responses allowlist, so ids are normalized rather than
	// replayed verbatim; a gateway that echoes them back still matches by call id.
	return convertResponsesMessages(model, collapsed, new Set<string>(), {
		includeSystemPrompt: true,
	});
}

function responsesToolsFor(
	model: Model<Api>,
	context: TranscriptContext,
	supportsTools: boolean,
): readonly unknown[] {
	if (!supportsTools) return [];
	const collapsed = collapseSystemMessages(context);
	const tools = getCurrentTools(collapsed.messages);
	if (tools.length === 0) return [];
	void model;
	return convertResponsesTools(tools, { supportsStrictMode: false });
}

/** Output-item kind a Responses event opens, or undefined for items Tsukaima does not model. */
function responsesItemKind(
	item: Record<string, unknown>,
): "thinking" | "text" | "toolCall" | undefined {
	const type = readString(item.type);
	if (type === "reasoning") return "thinking";
	if (type === "message") return "text";
	if (type === "function_call" || type === "custom_tool_call") return "toolCall";
	return undefined;
}

/**
 * Slot key for one Responses event. `output_item.*` events carry `item.id`, while their delta
 * events carry `item_id` and `output_index`; keying on the output index keeps both spellings on
 * the same slot.
 */
function responsesSlotKey(event: ResponsesStreamEvent): string {
	const outputIndex = readNumber(event.output_index);
	if (outputIndex !== undefined) return String(outputIndex);
	return readString(event.item_id) ?? readString(event.id) ?? "0";
}

/**
 * Consume a Responses SSE stream and publish each delta as it arrives.
 *
 * The event shape is owned by OpenAI, so this reads the documented `response.*` events and
 * leaves the mapping to pi-ai's own Responses conventions: output items become thinking, text,
 * and tool-call blocks, and `response.completed` supplies the final usage and stop reason.
 */
async function consumeOpenAIResponsesStream(
	model: Model<Api>,
	response: Response,
	output: AssistantMessageEventStream,
	timestamp: number,
	progress?: { readonly signal: AbortSignal; readonly onChunk: () => void },
): Promise<AssistantMessage> {
	const content: AssistantMessage["content"] = [];
	const base: AssistantMessage = {
		api: model.api,
		content,
		model: model.id,
		provider: model.provider,
		role: "assistant",
		stopReason: "pending",
		timestamp,
		usage: usage(0, 0, 0),
	};
	const partial = (): AssistantMessage => ({ ...base, content: [...content] });

	interface Slot {
		readonly block: AssistantMessage["content"][number];
		readonly index: number;
		readonly kind: "thinking" | "text" | "toolCall";
		rawArguments: string;
	}
	const slots = new Map<string, Slot>();
	let responseId: string | undefined;
	let responseModel: string | undefined;
	let rawStopReason: string | undefined;
	let messageUsage = usage(0, 0, 0);
	let sawTerminalEvent = false;

	const slotKey = responsesSlotKey;
	const closeSlot = (slot: Slot): void => {
		if (slot.kind === "thinking") {
			const block = slot.block as Extract<
				AssistantMessage["content"][number],
				{ type: "thinking" }
			>;
			output.push({
				type: "thinking_end",
				contentIndex: slot.index,
				content: block.thinking,
				partial: partial(),
			});
			return;
		}
		if (slot.kind === "text") {
			const block = slot.block as Extract<AssistantMessage["content"][number], { type: "text" }>;
			output.push({
				type: "text_end",
				contentIndex: slot.index,
				content: block.text,
				partial: partial(),
			});
			return;
		}
		const block = slot.block as Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
		const parsed = parseToolArguments(
			slot.rawArguments.length === 0 ? "{}" : slot.rawArguments,
			block.id,
		);
		block.arguments = parsed.arguments;
		if (parsed.argumentsError !== undefined) block.argumentsError = parsed.argumentsError;
		output.push({
			type: "toolcall_end",
			contentIndex: slot.index,
			toolCall: block,
			partial: partial(),
		});
	};
	const openSlot = (key: string, kind: Slot["kind"], item: Record<string, unknown>): Slot => {
		const existing = slots.get(key);
		if (existing !== undefined) return existing;
		let block: AssistantMessage["content"][number];
		if (kind === "thinking") {
			block = { type: "thinking", thinking: "" };
			output.push({ type: "thinking_start", contentIndex: content.length, partial: partial() });
		} else if (kind === "text") {
			block = { type: "text", text: "" };
			output.push({ type: "text_start", contentIndex: content.length, partial: partial() });
		} else {
			const callId = readString(item.call_id) ?? readString(item.id) ?? `tool-call-${key}`;
			const itemId = readString(item.id);
			block = {
				arguments: {},
				id: itemId === undefined ? callId : `${callId}|${itemId}`,
				name: readString(item.name) ?? "",
				type: "toolCall",
			};
			output.push({ type: "toolcall_start", contentIndex: content.length, partial: partial() });
		}
		content.push(block);
		const slot: Slot = { block, index: content.length - 1, kind, rawArguments: "" };
		slots.set(key, slot);
		return slot;
	};
	const itemKind = responsesItemKind;

	for await (const data of readSseData(response, progress)) {
		if (data.trim() === "[DONE]") break;
		let event: ResponsesStreamEvent;
		try {
			event = JSON.parse(data) as ResponsesStreamEvent;
		} catch {
			continue;
		}
		const type = readString(event.type);
		if (type === undefined) continue;

		if (type === "response.created" || type === "response.in_progress") {
			const payload = isRecord(event.response) ? event.response : undefined;
			responseId ??= readString(payload?.id);
			responseModel ??= readString(payload?.model);
			continue;
		}
		if (type === "response.output_item.added") {
			const item = isRecord(event.item) ? event.item : undefined;
			const kind = item === undefined ? undefined : itemKind(item);
			if (item !== undefined && kind !== undefined) {
				const key = readString(item.id) ?? slotKey(event);
				openSlot(key, kind, item);
			}
			continue;
		}
		if (type === "response.output_text.delta") {
			const delta = readString(event.delta);
			if (delta === undefined) continue;
			const slot = openSlot(slotKey(event), "text", {});
			const block = slot.block as Extract<AssistantMessage["content"][number], { type: "text" }>;
			block.text += delta;
			output.push({
				type: "text_delta",
				contentIndex: slot.index,
				delta,
				partial: partial(),
			});
			continue;
		}
		if (
			type === "response.reasoning_summary_text.delta" ||
			type === "response.reasoning_text.delta"
		) {
			const delta = readString(event.delta);
			if (delta === undefined) continue;
			const slot = openSlot(slotKey(event), "thinking", {});
			const block = slot.block as Extract<
				AssistantMessage["content"][number],
				{ type: "thinking" }
			>;
			block.thinking += delta;
			output.push({
				type: "thinking_delta",
				contentIndex: slot.index,
				delta,
				partial: partial(),
			});
			continue;
		}
		if (type === "response.function_call_arguments.delta") {
			const delta = readString(event.delta);
			if (delta === undefined) continue;
			const slot = openSlot(slotKey(event), "toolCall", {});
			slot.rawArguments += delta;
			output.push({
				type: "toolcall_delta",
				contentIndex: slot.index,
				delta,
				partial: partial(),
			});
			continue;
		}
		if (type === "response.output_item.done") {
			const item = isRecord(event.item) ? event.item : undefined;
			const key = (item === undefined ? undefined : readString(item.id)) ?? slotKey(event);
			const slot = slots.get(key);
			if (slot === undefined) continue;
			if (slot.kind === "toolCall" && item !== undefined) {
				const argumentsText = readString(item.arguments);
				if (argumentsText !== undefined && slot.rawArguments.length === 0) {
					slot.rawArguments = argumentsText;
				}
				if (readString(item.name) !== undefined) {
					(slot.block as Extract<AssistantMessage["content"][number], { type: "toolCall" }>).name =
						readString(item.name) ?? "";
				}
			}
			closeSlot(slot);
			slots.delete(key);
			continue;
		}
		if (type === "response.completed" || type === "response.incomplete") {
			sawTerminalEvent = true;
			const payload = isRecord(event.response) ? event.response : undefined;
			responseId ??= readString(payload?.id);
			responseModel ??= readString(payload?.model);
			rawStopReason ??= readString(payload?.status) ?? type;
			const payloadUsage = isRecord(payload?.usage) ? (payload.usage as ResponsesUsage) : undefined;
			if (payloadUsage !== undefined) messageUsage = usageFromResponses(payloadUsage);
			const incomplete = isRecord(payload?.incomplete_details)
				? readString(payload.incomplete_details.reason)
				: undefined;
			if (incomplete !== undefined) rawStopReason = incomplete;
			continue;
		}
		if (type === "response.failed" || type === "error") {
			const payload = isRecord(event.response) ? event.response : undefined;
			const error = isRecord(event.error)
				? event.error
				: isRecord(payload?.error)
					? payload.error
					: undefined;
			const message = readString(error?.message) ?? "OpenAI Responses stream failed";
			throw new Error(`OpenAI Responses stream failed: ${message}`);
		}
	}

	if (!sawTerminalEvent) throw new Error("OpenAI Responses stream ended without a response event");
	for (const slot of [...slots.values()].toSorted((a, b) => a.index - b.index)) closeSlot(slot);
	const hasToolCalls = content.some((block) => block.type === "toolCall");
	const stopReason: "toolUse" | "length" | "stop" = hasToolCalls
		? "toolUse"
		: rawStopReason === "max_output_tokens" || rawStopReason === "length"
			? "length"
			: "stop";
	return {
		...base,
		content,
		...(responseId === undefined ? {} : { responseId }),
		...(responseModel === undefined ? {} : { responseModel }),
		...(rawStopReason === undefined ? {} : { rawStopReason }),
		stopReason,
		usage: messageUsage,
	};
}

/** Non-streaming Responses payload, for gateways that ignore `stream: true`. */
function buildResponsesAssistantMessage(
	model: Model<Api>,
	payload: Record<string, unknown>,
	timestamp: number,
): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	const output = Array.isArray(payload.output) ? payload.output : [];
	for (const rawItem of output) {
		if (!isRecord(rawItem)) continue;
		const type = readString(rawItem.type);
		if (type === "reasoning") {
			const parts: string[] = [];
			const summary = Array.isArray(rawItem.summary) ? rawItem.summary : [];
			for (const entry of summary) {
				if (isRecord(entry)) {
					const text = readString(entry.text);
					if (text !== undefined) parts.push(text);
				}
			}
			const reasoningContent = Array.isArray(rawItem.content) ? rawItem.content : [];
			for (const entry of reasoningContent) {
				if (isRecord(entry)) {
					const text = readString(entry.text);
					if (text !== undefined) parts.push(text);
				}
			}
			if (parts.length > 0) content.push({ type: "thinking", thinking: parts.join("") });
			continue;
		}
		if (type === "message") {
			const parts: string[] = [];
			const items = Array.isArray(rawItem.content) ? rawItem.content : [];
			for (const entry of items) {
				if (!isRecord(entry)) continue;
				const text = readString(entry.text);
				if (text !== undefined) parts.push(text);
			}
			if (parts.length > 0) content.push({ type: "text", text: parts.join("") });
			continue;
		}
		if (type === "function_call" || type === "custom_tool_call") {
			const callId = readString(rawItem.call_id) ?? readString(rawItem.id) ?? "tool-call";
			const itemId = readString(rawItem.id);
			const name = readString(rawItem.name) ?? "";
			if (name.length === 0) continue;
			const parsed = parseToolArguments(readString(rawItem.arguments) ?? "{}", callId);
			content.push({
				type: "toolCall",
				id: itemId === undefined ? callId : `${callId}|${itemId}`,
				name,
				arguments: parsed.arguments,
				...(parsed.argumentsError === undefined ? {} : { argumentsError: parsed.argumentsError }),
			});
		}
	}
	const hasToolCalls = content.some((block) => block.type === "toolCall");
	const incomplete = isRecord(payload.incomplete_details)
		? readString(payload.incomplete_details.reason)
		: undefined;
	const rawStopReason = incomplete ?? readString(payload.status);
	const payloadId = readString(payload.id);
	const payloadModel = readString(payload.model);
	const stopReason: "toolUse" | "length" | "stop" = hasToolCalls
		? "toolUse"
		: incomplete === "max_output_tokens"
			? "length"
			: "stop";
	return {
		api: model.api,
		content,
		model: model.id,
		provider: model.provider,
		role: "assistant",
		stopReason,
		timestamp,
		usage: usageFromResponses(
			isRecord(payload.usage) ? (payload.usage as ResponsesUsage) : undefined,
		),
		...(payloadId === undefined ? {} : { responseId: payloadId }),
		...(payloadModel === undefined ? {} : { responseModel: payloadModel }),
		...(rawStopReason === undefined ? {} : { rawStopReason }),
	};
}

export function createOpenAICompatibleStreams(
	config: OpenAICompatibleConfig,
	modelConfigs: readonly OpenAICompatibleModelConfig[] = [],
): ProviderStreams {
	const baseUrl = normalizeBaseUrl(config.baseUrl);
	const apiKey = assertNonEmpty(config.apiKey, "API key");
	const fetchImplementation = config.fetch ?? (fetch as FetchFunction);
	const configs = new Map(modelConfigs.map((modelConfig) => [modelConfig.modelId, modelConfig]));

	const stream = (
		requestModel: Model<Api>,
		requestContext: TranscriptContext,
		requestOptions?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const output = createAssistantMessageEventStream();
		const startedAt = performance.now();
		const timestamp = Date.now();
		const logger = config.logger;
		const providerId = config.providerId ?? requestModel.provider;
		let watchdog: ReturnType<typeof createRequestWatchdog> | undefined;
		queueMicrotask(async () => {
			try {
				const modelConfig = configs.get(requestModel.id);
				const api = modelConfig?.api ?? config.api ?? "openai-completions";
				let prepared: PreparedRequest;
				try {
					prepared =
						api === "openai-responses"
							? prepareResponsesRequest(
									baseUrl,
									requestModel,
									requestContext,
									modelConfig,
									requestOptions,
								)
							: prepareCompletionsRequest(
									baseUrl,
									requestModel,
									requestContext,
									modelConfig,
									requestOptions,
								);
				} catch (error) {
					logger?.error("OpenAI-compatible request could not be built", {
						api,
						providerId,
						modelId: requestModel.id,
						durationMs: Math.round(performance.now() - startedAt),
						error,
					});
					throw error;
				}
				// `onPayload` carries pi-durable's `beforeProviderRequest` hooks (per-conversation
				// sampling overrides), so it sees the final body and may replace it.
				const replaced = await requestOptions?.onPayload?.(prepared.body, requestModel);
				const request = replaced ?? prepared.body;
				const timeoutMs =
					requestOptions?.timeoutMs ?? modelConfig?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
				watchdog = createRequestWatchdog(timeoutMs, requestOptions?.signal);
				const activeWatchdog = watchdog;
				logger?.debug("OpenAI-compatible chat completion requested", {
					api,
					providerId,
					modelId: requestModel.id,
					messageCount: prepared.messageCount,
					toolCount: prepared.toolCount,
					maxOutputTokens: prepared.maxOutputTokens,
					reasoningEffort: prepared.reasoningEffort,
					timeoutMs,
				});
				logger?.trace("OpenAI-compatible request detail", {
					providerId,
					modelId: requestModel.id,
					lastMessageRole: prepared.lastMessageRole,
					lastMessagePreview: prepared.lastMessagePreview,
					tools: prepared.declaredToolNames,
				});
				const apiKeyFromOptions = requestOptions?.apiKey ?? apiKey;
				let response: Response;
				try {
					activeWatchdog.touch("response");
					// Race the fetch against the watchdog as well: a test double or an adapter that
					// ignores the abort signal must not wedge the run after headers never arrive.
					response = await readWithSignal(
						() =>
							fetchImplementation(prepared.url, {
								body: JSON.stringify(request),
								headers: {
									accept: "text/event-stream",
									authorization: `Bearer ${apiKeyFromOptions}`,
									"content-type": "application/json",
								},
								method: "POST",
								signal: activeWatchdog.signal,
							}),
						activeWatchdog.signal,
					);
				} catch (error) {
					const durationMs = Math.round(performance.now() - startedAt);
					const timedOut = activeWatchdog.timedOut();
					if (timedOut !== undefined) {
						logger?.warn("OpenAI-compatible request timed out", {
							providerId,
							modelId: requestModel.id,
							durationMs,
							timeoutMs,
						});
						throw timedOut;
					}
					if (error instanceof Error && error.name === "AbortError") {
						logger?.debug("OpenAI-compatible request aborted", {
							providerId,
							modelId: requestModel.id,
							durationMs,
						});
						throw error;
					}
					const wrapped = new Error(
						`OpenAI-compatible request failed: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					);
					logger?.error("OpenAI-compatible request failed", {
						providerId,
						modelId: requestModel.id,
						durationMs,
						error: wrapped,
					});
					throw wrapped;
				}
				if (!response.ok) {
					const message = await readErrorMessage(response);
					logger?.warn("OpenAI-compatible request rejected", {
						providerId,
						modelId: requestModel.id,
						durationMs: Math.round(performance.now() - startedAt),
						status: response.status,
						error: message,
					});
					throw new Error(message);
				}
				const contentType = response.headers.get("content-type") ?? "";
				output.push({
					type: "start",
					partial: {
						api: requestModel.api,
						content: [],
						model: requestModel.id,
						provider: requestModel.provider,
						role: "assistant",
						stopReason: "pending",
						timestamp,
						usage: usage(0, 0, 0),
					},
				});
				let assistant: AssistantMessage;
				const progress = {
					signal: activeWatchdog.signal,
					onChunk: () => activeWatchdog.touch("stream"),
				};
				// The body may stall as well as the headers; keep the idle timer armed until it ends.
				activeWatchdog.touch("stream");
				const jsonBody = contentType.includes("json") || response.body === null;
				if (api === "openai-responses") {
					if (jsonBody) {
						let payload: Record<string, unknown>;
						try {
							payload = (await response.json()) as Record<string, unknown>;
						} catch (error) {
							throw new Error(
								`Invalid JSON from OpenAI Responses provider: ${error instanceof Error ? error.message : String(error)}`,
								{ cause: error },
							);
						}
						assistant = buildResponsesAssistantMessage(requestModel, payload, timestamp);
						replayAssistantMessage(assistant, output);
					} else {
						assistant = await consumeOpenAIResponsesStream(
							requestModel,
							response,
							output,
							timestamp,
							progress,
						);
					}
				} else if (jsonBody) {
					// Some compatible servers ignore `stream: true`; keep the full-body path so a
					// provider that cannot stream still produces a usable answer.
					let payload: OpenAIResponse;
					try {
						payload = (await response.json()) as OpenAIResponse;
					} catch (error) {
						const wrapped = new Error(
							`Invalid JSON from OpenAI-compatible provider: ${error instanceof Error ? error.message : String(error)}`,
							{ cause: error },
						);
						logger?.warn("OpenAI-compatible response was not valid JSON", {
							providerId,
							modelId: requestModel.id,
							durationMs: Math.round(performance.now() - startedAt),
							status: response.status,
							error: wrapped,
						});
						throw wrapped;
					}
					if (!payload.choices?.length) {
						const message = "OpenAI-compatible response contained no choices";
						logger?.warn("OpenAI-compatible response contained no choices", {
							providerId,
							modelId: requestModel.id,
							durationMs: Math.round(performance.now() - startedAt),
							status: response.status,
							error: message,
						});
						throw new Error(message);
					}
					assistant = { ...buildAssistantMessage(requestModel, payload), timestamp };
					replayAssistantMessage(assistant, output);
				} else {
					assistant = await consumeOpenAIStream(
						requestModel,
						response,
						output,
						timestamp,
						progress,
					);
				}
				activeWatchdog.dispose();
				config.onMessage?.(assistant);
				const texts: string[] = [];
				const thinkingTexts: string[] = [];
				const calledTools: string[] = [];
				for (const block of assistant.content) {
					if (block.type === "text") texts.push(block.text);
					else if (block.type === "thinking") thinkingTexts.push(block.thinking);
					else if (block.type === "toolCall") calledTools.push(block.name);
				}
				logger?.debug("OpenAI-compatible chat completion completed", {
					api,
					providerId,
					modelId: requestModel.id,
					durationMs: Math.round(performance.now() - startedAt),
					stopReason: assistant.stopReason,
					rawStopReason: assistant.rawStopReason,
					inputTokens: assistant.usage.input,
					outputTokens: assistant.usage.output,
					cacheRead: assistant.usage.cacheRead,
					reasoningTokens: assistant.usage.reasoning,
					toolCallCount: calledTools.length,
				});
				logger?.trace("OpenAI-compatible response detail", {
					providerId,
					modelId: requestModel.id,
					textPreview: previewText(texts.join("\n")),
					reasoningPreview:
						thinkingTexts.length === 0 ? undefined : previewText(thinkingTexts.join("\n")),
					toolCalls: calledTools,
				});
				output.push({
					type: "done",
					reason:
						assistant.stopReason === "toolUse" || assistant.stopReason === "length"
							? assistant.stopReason
							: "stop",
					message: assistant,
				});
				output.end(assistant);
			} catch (caught) {
				// A stalled stream rejects with whatever the body reader saw; report the timeout so the
				// attempt fails as retryable rather than looking like a caller abort.
				const error = watchdog?.timedOut() ?? caught;
				watchdog?.dispose();
				const message = errorAssistantMessage(
					requestModel,
					error instanceof Error ? error : new Error(String(error)),
				);
				config.onMessage?.(message);
				output.push({ type: "error", reason: "error", error: message });
				output.end(message);
			}
		});
		return output;
	};
	return {
		stream,
		streamSimple: stream,
	};
}

export function createOpenAICompatibleProvider(
	providerConfig: OpenAICompatibleConfig,
	modelConfigs: readonly OpenAICompatibleModelConfig[],
): Provider<"openai-compatible"> {
	const providerId = providerConfig.providerId ?? "openai-compatible";
	if (modelConfigs.length === 0) throw new Error("At least one model configuration is required");
	const models = modelConfigs.map((modelConfig) => ({
		api: "openai-compatible" as const,
		baseUrl: normalizeBaseUrl(providerConfig.baseUrl),
		contextWindow: modelConfig.contextWindow ?? 128_000,
		cost: {
			cacheRead: 0,
			cacheWrite: 0,
			input: (modelConfig.inputCostPerMillion ?? 0) / 1_000_000,
			output: (modelConfig.outputCostPerMillion ?? 0) / 1_000_000,
		},
		id: assertNonEmpty(modelConfig.modelId, "Model ID"),
		input:
			modelConfig.inputModalities?.includes("image") === true
				? (["text", "image"] satisfies ("text" | "image")[])
				: (["text"] satisfies ("text" | "image")[]),
		maxTokens: modelConfig.maxOutputTokens ?? 4_096,
		name: modelConfig.name ?? modelConfig.modelId,
		provider: providerId,
		reasoning: modelConfig.supportsReasoning ?? false,
		...(modelConfig.thinkingLevelMap === undefined
			? {}
			: { thinkingLevelMap: modelConfig.thinkingLevelMap }),
	}));
	return createProvider({
		api: createOpenAICompatibleStreams(providerConfig, modelConfigs),
		auth: {
			apiKey: {
				name: "OpenAI-compatible API key",
				resolve: async () => ({
					auth: {
						apiKey: providerConfig.apiKey,
						baseUrl: normalizeBaseUrl(providerConfig.baseUrl),
					},
				}),
			},
		},
		baseUrl: normalizeBaseUrl(providerConfig.baseUrl),
		id: providerId,
		models,
		name: "OpenAI-compatible",
	});
}

export function createOpenAICompatibleModelPort(
	providerConfig: OpenAICompatibleConfig,
	modelConfigs: readonly OpenAICompatibleModelConfig[],
): ModelPort {
	const provider = createOpenAICompatibleProvider(providerConfig, modelConfigs);
	const models = createModels();
	models.setProvider(provider);
	return {
		modelId: modelConfigs[0]?.modelId ?? "",
		models,
		providerId: providerConfig.providerId ?? "openai-compatible",
	};
}
