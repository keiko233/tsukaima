import { createGeminiChat, type GeminiTextModel } from "@tanstack/ai-gemini";
import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";
import { sanitizerOptionsFrom } from "./sanitize-options.ts";
import { wrapAdapterWithStreamSanitizer } from "./stream-sanitizer.ts";

export interface TanStackGeminiConfig {
	readonly apiKey: string;
	readonly apiVersion?: string;
	readonly baseURL?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly sanitizeStream?: OpenAIStreamSanitizerOptions | boolean;
	/** Longest wait for one request, enforced by the adapter. */
	readonly timeoutMs?: number;
}

/**
 * Gemini text adapter for a Tsukaima model id. Unknown ids are passed through so an operator can
 * add a model before the pinned catalog knows about it.
 */
export function createGeminiAdapter(modelId: string, config: TanStackGeminiConfig) {
	const adapter = createGeminiChat(modelId as GeminiTextModel, config.apiKey, {
		...(config.apiVersion === undefined ? {} : { apiVersion: config.apiVersion }),
		...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
		...(config.headers === undefined ? {} : { defaultHeaders: { ...config.headers } }),
		...(config.timeoutMs === undefined ? {} : { httpOptions: { timeout: config.timeoutMs } }),
	});
	return wrapAdapterWithStreamSanitizer(adapter, sanitizerOptionsFrom(config.sanitizeStream));
}
