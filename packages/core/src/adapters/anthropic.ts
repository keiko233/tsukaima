import { createAnthropicChat, type AnthropicChatModel } from "@tanstack/ai-anthropic";
import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";
import { sanitizerOptionsFrom } from "./sanitize-options.ts";
import { wrapAdapterWithStreamSanitizer } from "./stream-sanitizer.ts";

export interface TanStackAnthropicConfig {
	readonly apiKey: string;
	readonly baseURL?: string;
	readonly fetch?: typeof globalThis.fetch;
	readonly headers?: Readonly<Record<string, string>>;
	readonly maxRetries?: number;
	readonly sanitizeStream?: OpenAIStreamSanitizerOptions | boolean;
	/** Longest wait for one request. The Anthropic SDK enforces this itself. */
	readonly timeoutMs?: number;
}

/**
 * Anthropic text adapter for a Tsukaima model id. Unknown ids are passed through so an operator
 * can add a model before the pinned catalog knows about it.
 */
export function createAnthropicAdapter(modelId: string, config: TanStackAnthropicConfig) {
	const adapter = createAnthropicChat(modelId as AnthropicChatModel, config.apiKey, {
		...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
		...(config.fetch === undefined ? {} : { fetch: config.fetch as never }),
		...(config.headers === undefined ? {} : { defaultHeaders: { ...config.headers } }),
		...(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }),
		...(config.timeoutMs === undefined ? {} : { timeout: config.timeoutMs }),
	});
	return wrapAdapterWithStreamSanitizer(adapter, sanitizerOptionsFrom(config.sanitizeStream));
}
