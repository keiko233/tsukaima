import type { ReasoningLevels } from "@tanstack/ai";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";
import type { ThinkingLevel } from "@tsukaima/contracts";
import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";
import { wrapAdapterWithStreamSanitizer } from "./stream-sanitizer.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export class OpenAIRequestTimeoutError extends Error {
	readonly phase: "response" | "stream";
	readonly timeoutMs: number;

	constructor(timeoutMs: number, phase: "response" | "stream") {
		super(
			phase === "response"
				? `OpenAI-compatible request timed out waiting for response after ${timeoutMs}ms`
				: `OpenAI-compatible stream stalled with no data for ${timeoutMs}ms`,
		);
		this.name = "OpenAIRequestTimeoutError";
		this.phase = phase;
		this.timeoutMs = timeoutMs;
	}
}

/** Upstream wire dialect. Chat Completions is the default for gateways. */
export type TanStackCompatibleApi = "chat-completions" | "responses";

/**
 * One Tsukaima thinking level and the wire value it maps to. `omit` sends nothing for the level,
 * which keeps a low-budget request (a gate or sidechat `minimal`) from being clamped up into an
 * expensive `high`.
 */
export type CompatibleThinkingLevelMapping =
	| { readonly level: Exclude<ThinkingLevel, "off">; readonly value: string }
	| { readonly level: Exclude<ThinkingLevel, "off">; readonly omit: true };

export interface TanStackOpenAICompatibleConfig {
	readonly apiKey: string;
	readonly baseURL: string;
	readonly api?: TanStackCompatibleApi;
	readonly fetch?: typeof globalThis.fetch;
	readonly headers?: Readonly<Record<string, string>>;
	readonly maxRetries?: number;
	readonly name?: string;
	/** Longest wait for headers and longest silent stream gap. Defaults to 60 seconds. */
	readonly timeoutMs?: number;
	readonly sanitizer?: OpenAIStreamSanitizerOptions;
	readonly thinkingLevels?: readonly CompatibleThinkingLevelMapping[];
}

/** DeepSeek thinks in one mode: its `reasoner` models only take `high`. */
export const DEEPSEEK_THINKING_LEVELS: readonly CompatibleThinkingLevelMapping[] = [
	{ level: "minimal", omit: true },
	{ level: "low", omit: true },
	{ level: "medium", value: "high" },
	{ level: "high", value: "high" },
	{ level: "xhigh", value: "high" },
	{ level: "max", value: "high" },
];

/** GLM-4.5/5 publishes `low`/`medium`/`high` through an OpenAI-compatible gateway. */
export const GLM_THINKING_LEVELS: readonly CompatibleThinkingLevelMapping[] = [
	{ level: "minimal", value: "low" },
	{ level: "low", value: "low" },
	{ level: "medium", value: "medium" },
	{ level: "high", value: "high" },
	{ level: "xhigh", value: "high" },
	{ level: "max", value: "high" },
];

/** Qwen thinking tiers follow the OpenAI scale up to `high`, with no higher tier. */
export const QWEN_THINKING_LEVELS: readonly CompatibleThinkingLevelMapping[] = [
	{ level: "minimal", value: "minimal" },
	{ level: "low", value: "low" },
	{ level: "medium", value: "medium" },
	{ level: "high", value: "high" },
	{ level: "xhigh", value: "high" },
	{ level: "max", value: "high" },
];

export const OPENAI_THINKING_LEVELS: readonly CompatibleThinkingLevelMapping[] = [
	{ level: "minimal", value: "minimal" },
	{ level: "low", value: "low" },
	{ level: "medium", value: "medium" },
	{ level: "high", value: "high" },
	{ level: "xhigh", value: "xhigh" },
	{ level: "max", value: "max" },
];

/**
 * Pick the mapping family for a provider id or model id. Unknown gateways keep the OpenAI scale,
 * which every Chat Completions gateway understands at least partially.
 */
export function thinkingLevelsFor(
	providerId: string,
	modelId = "",
): readonly CompatibleThinkingLevelMapping[] {
	const haystack = `${providerId} ${modelId}`.toLowerCase();
	if (haystack.includes("deepseek")) return DEEPSEEK_THINKING_LEVELS;
	if (haystack.includes("glm") || haystack.includes("zhipu")) return GLM_THINKING_LEVELS;
	if (haystack.includes("qwen")) return QWEN_THINKING_LEVELS;
	return OPENAI_THINKING_LEVELS;
}

/**
 * The `reasoning.levels` bag of a compatible adapter. A level marked `omit` (and unmapped `off`)
 * is recorded as an own key with value `undefined` so `@tanstack/ai`'s `clampReasoningLevel`
 * recognizes the level and returns `undefined` instead of clamping a cheap request up to `high`.
 */
export function compatibleReasoningLevels(
	mapping: readonly CompatibleThinkingLevelMapping[],
): ReasoningLevels {
	const levels: Record<string, string | undefined> = { off: undefined };
	for (const entry of mapping) {
		levels[entry.level] = "value" in entry ? entry.value : undefined;
	}
	return levels as ReasoningLevels;
}

type ReasoningCapableAdapter = {
	chatStream?: (this: unknown, options: Record<string, unknown>) => unknown;
	structuredOutput?: (this: unknown, options: Record<string, unknown>) => unknown;
	structuredOutputStream?: (this: unknown, options: Record<string, unknown>) => unknown;
};

function requestedReasoningLevel(reasoning: unknown): string | undefined {
	if (typeof reasoning === "string") return reasoning;
	if (typeof reasoning === "object" && reasoning !== null && "level" in reasoning) {
		const level = (reasoning as { level?: unknown }).level;
		return typeof level === "string" ? level : undefined;
	}
	return undefined;
}

function stripOmittedReasoningOptions(
	options: Record<string, unknown>,
	omittedLevels: ReadonlySet<string>,
): Record<string, unknown> {
	const level = requestedReasoningLevel(options.reasoning);
	if (level === undefined || !omittedLevels.has(level)) return options;
	const { reasoning: _omitted, ...rest } = options;
	return rest;
}

function stripStructuredOutputReasoningOptions(
	options: Record<string, unknown>,
	omittedLevels: ReadonlySet<string>,
): Record<string, unknown> {
	const strippedTop = stripOmittedReasoningOptions(options, omittedLevels);
	const chatOptions = strippedTop.chatOptions;
	if (typeof chatOptions !== "object" || chatOptions === null || Array.isArray(chatOptions)) {
		return strippedTop;
	}
	const strippedChat = stripOmittedReasoningOptions(
		chatOptions as Record<string, unknown>,
		omittedLevels,
	);
	if (strippedChat === chatOptions) return strippedTop;
	return { ...strippedTop, chatOptions: strippedChat };
}

/**
 * Strips `options.reasoning` (and `options.chatOptions.reasoning` on structured-output calls)
 * for levels marked `omit` (or unmapped `off`) before reaching `@tanstack/ai-openai`, defending
 * against upward clamping even if upstream level resolution changes how `undefined` entries are
 * handled.
 */
function wrapAdapterWithOmittedReasoningGuard<TAdapter>(
	adapter: TAdapter,
	mapping: readonly CompatibleThinkingLevelMapping[],
): TAdapter {
	const omittedLevels = new Set<string>(["off"]);
	for (const entry of mapping) {
		if ("omit" in entry) omittedLevels.add(entry.level);
		else omittedLevels.delete(entry.level);
	}
	if (omittedLevels.size === 0) return adapter;
	const source = adapter as unknown as ReasoningCapableAdapter;
	const host = Object.create(Object.getPrototypeOf(adapter)) as Record<string, unknown>;
	for (const key of Reflect.ownKeys(source)) {
		const descriptor = Reflect.getOwnPropertyDescriptor(source, key);
		if (descriptor !== undefined) Object.defineProperty(host, key, descriptor);
	}
	const originalChatStream = source.chatStream;
	if (typeof originalChatStream === "function") {
		Object.defineProperty(host, "chatStream", {
			configurable: true,
			enumerable: true,
			value(streamOptions: Record<string, unknown>) {
				return originalChatStream.call(
					source,
					stripOmittedReasoningOptions(streamOptions, omittedLevels),
				);
			},
			writable: true,
		});
	}
	const originalStructuredOutput = source.structuredOutput;
	if (typeof originalStructuredOutput === "function") {
		Object.defineProperty(host, "structuredOutput", {
			configurable: true,
			enumerable: true,
			value(structuredOptions: Record<string, unknown>) {
				return originalStructuredOutput.call(
					source,
					stripStructuredOutputReasoningOptions(structuredOptions, omittedLevels),
				);
			},
			writable: true,
		});
	}
	const originalStructuredOutputStream = source.structuredOutputStream;
	if (typeof originalStructuredOutputStream === "function") {
		Object.defineProperty(host, "structuredOutputStream", {
			configurable: true,
			enumerable: true,
			value(structuredOptions: Record<string, unknown>) {
				return originalStructuredOutputStream.call(
					source,
					stripStructuredOutputReasoningOptions(structuredOptions, omittedLevels),
				);
			},
			writable: true,
		});
	}
	return host as TAdapter;
}

/**
 * Build an OpenAI-compatible text adapter with the ghost `tool_call` defense already attached.
 *
 * The timeout wraps the client fetch because the OpenAI SDK has no request timeout of its own;
 * `OpenAIRequestTimeoutError` stays retryable, matching the legacy provider.
 */
export function createOpenAICompatibleAdapter(
	modelId: string,
	config: TanStackOpenAICompatibleConfig,
) {
	const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const thinkingLevels = config.thinkingLevels ?? thinkingLevelsFor(config.name ?? "", modelId);
	const adapter = openaiCompatibleText(modelId, {
		apiKey: config.apiKey,
		baseURL: config.baseURL,
		...(config.api === undefined ? {} : { api: config.api }),
		fetch: createTimeoutFetch(config.fetch ?? fetch, timeoutMs),
		...(config.headers === undefined ? {} : { defaultHeaders: { ...config.headers } }),
		...(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }),
		...(config.name === undefined ? {} : { name: config.name }),
		reasoning: {
			budget: false,
			levels: compatibleReasoningLevels(thinkingLevels),
		},
	});
	const guarded = wrapAdapterWithOmittedReasoningGuard(adapter, thinkingLevels);
	return wrapAdapterWithStreamSanitizer(guarded, config.sanitizer ?? {});
}

function toSseFromChatCompletion(payload: Record<string, unknown>): string {
	const id = typeof payload.id === "string" ? payload.id : "chatcmpl-json";
	const created =
		typeof payload.created === "number" ? payload.created : Math.floor(Date.now() / 1_000);
	const model = typeof payload.model === "string" ? payload.model : "";
	const choices = Array.isArray(payload.choices) ? payload.choices : [];
	const first = (typeof choices[0] === "object" && choices[0] !== null ? choices[0] : {}) as Record<
		string,
		unknown
	>;
	const message = (
		typeof first.message === "object" && first.message !== null ? first.message : {}
	) as Record<string, unknown>;
	const finishReason = typeof first.finish_reason === "string" ? first.finish_reason : "stop";
	const content = typeof message.content === "string" ? message.content : undefined;
	const reasoningContent =
		typeof message.reasoning_content === "string"
			? message.reasoning_content
			: typeof message.reasoning === "string"
				? message.reasoning
				: undefined;
	const toolCalls = Array.isArray(message.tool_calls)
		? message.tool_calls.map((call, index) => ({
				index,
				...(typeof call === "object" && call !== null ? call : {}),
			}))
		: undefined;
	const delta: Record<string, unknown> = {
		role: typeof message.role === "string" ? message.role : "assistant",
		...(content === undefined ? {} : { content }),
		...(reasoningContent === undefined ? {} : { reasoning_content: reasoningContent }),
		...(toolCalls === undefined || toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
	};
	const events: unknown[] = [
		{
			choices: [{ delta, finish_reason: null, index: 0 }],
			created,
			id,
			model,
			object: "chat.completion.chunk",
		},
		{
			choices: [{ delta: {}, finish_reason: finishReason, index: 0 }],
			created,
			id,
			model,
			object: "chat.completion.chunk",
			...(payload.usage === undefined ? {} : { usage: payload.usage }),
		},
	];
	return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

async function normalizeStreamingResponse(response: Response): Promise<Response> {
	const contentType = response.headers.get("content-type") ?? "";
	if (!response.ok || !contentType.toLowerCase().includes("application/json")) {
		return response;
	}
	const raw = await response.text();
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed) &&
			Array.isArray((parsed as { choices?: unknown }).choices)
		) {
			const headers = new Headers(response.headers);
			headers.set("content-type", "text/event-stream; charset=utf-8");
			headers.delete("content-length");
			return new Response(toSseFromChatCompletion(parsed as Record<string, unknown>), {
				headers,
				status: response.status,
				statusText: response.statusText,
			});
		}
	} catch {
		// Fall through and reconstruct original JSON response.
	}
	return new Response(raw, {
		headers: response.headers,
		status: response.status,
		statusText: response.statusText,
	});
}

function isStreamingJsonRequestBody(body: RequestInit["body"] | undefined): boolean {
	if (typeof body !== "string" || body.length === 0) return false;
	try {
		const parsed = JSON.parse(body) as { readonly stream?: unknown };
		return parsed.stream === true;
	} catch {
		return false;
	}
}

function createTimeoutFetch(
	baseFetch: typeof globalThis.fetch,
	timeoutMs: number,
): typeof globalThis.fetch {
	const wrapped = async (
		input: Parameters<typeof globalThis.fetch>[0],
		init?: Parameters<typeof globalThis.fetch>[1],
	) => {
		const signal = init?.signal ?? undefined;
		const controller = new AbortController();
		let timedOut = false;
		const onAbort = () => controller.abort(signal?.reason);
		if (signal?.aborted === true) controller.abort(signal.reason);
		else signal?.addEventListener("abort", onAbort, { once: true });
		const watchdog = setTimeout(() => {
			timedOut = true;
			controller.abort(new OpenAIRequestTimeoutError(timeoutMs, "response"));
		}, timeoutMs);
		watchdog.unref?.();
		const abortPromise = new Promise<never>((_resolve, reject) => {
			const onControllerAbort = () => {
				reject(
					timedOut
						? new OpenAIRequestTimeoutError(timeoutMs, "response")
						: (controller.signal.reason ?? new Error("Request aborted")),
				);
			};
			if (controller.signal.aborted) {
				onControllerAbort();
				return;
			}
			controller.signal.addEventListener("abort", onControllerAbort, { once: true });
		});
		try {
			const response = await Promise.race([
				baseFetch(input, { ...init, signal: controller.signal }),
				abortPromise,
			]);
			clearTimeout(watchdog);
			return isStreamingJsonRequestBody(init?.body)
				? await normalizeStreamingResponse(response)
				: response;
		} catch (error) {
			clearTimeout(watchdog);
			if (timedOut) throw new OpenAIRequestTimeoutError(timeoutMs, "response");
			throw error;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	};
	return wrapped as typeof globalThis.fetch;
}
