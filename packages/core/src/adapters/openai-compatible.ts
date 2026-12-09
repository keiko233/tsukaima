import type { ReasoningLevels } from "@tanstack/ai";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";
import type { ThinkingLevel } from "@tsukaima/contracts";
import { DEFAULT_REQUEST_TIMEOUT_MS, OpenAIRequestTimeoutError } from "../openai.ts";
import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";
import { wrapAdapterWithStreamSanitizer } from "./stream-sanitizer.ts";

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
 * The `reasoning.levels` bag of a compatible adapter. A level marked `omit` is left out, so the
 * adapter sends no `reasoning_effort` for it instead of clamping a cheap request up to `high`.
 */
export function compatibleReasoningLevels(
	mapping: readonly CompatibleThinkingLevelMapping[],
): ReasoningLevels {
	const levels: Record<string, string> = {};
	for (const entry of mapping) {
		if ("value" in entry) levels[entry.level] = entry.value;
	}
	return levels as ReasoningLevels;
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
			levels: compatibleReasoningLevels(
				config.thinkingLevels ?? thinkingLevelsFor(config.name ?? "", modelId),
			),
		},
	});
	return wrapAdapterWithStreamSanitizer(adapter, config.sanitizer ?? {});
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
		try {
			const response = await baseFetch(input, { ...init, signal: controller.signal });
			clearTimeout(watchdog);
			return response;
		} catch (error) {
			clearTimeout(watchdog);
			if (timedOut) throw new OpenAIRequestTimeoutError(timeoutMs, "response");
			throw error;
		}
	};
	return wrapped as typeof globalThis.fetch;
}
