import type { AnyTextAdapter } from "@tanstack/ai";
import type {
	OpenAIStreamSanitizerOptions,
	ResolveModelAdapterInput,
	ResolvedModelAdapter,
	TsukaimaModelAdapterPort,
} from "../harness/types.ts";
import { createAnthropicAdapter, type TanStackAnthropicConfig } from "./anthropic.ts";
import { createGeminiAdapter, type TanStackGeminiConfig } from "./gemini.ts";
import {
	createOpenAICompatibleAdapter,
	thinkingLevelsFor,
	type TanStackOpenAICompatibleConfig,
} from "./openai-compatible.ts";
import { sanitizeStreamChunks, wrapAdapterWithStreamSanitizer } from "./stream-sanitizer.ts";

/** One provider entry of the adapter registry. `kind` picks the factory. */
export type TanStackProviderConfig =
	| ({ kind: "openai-compatible" } & TanStackOpenAICompatibleConfig)
	| ({ kind: "anthropic" } & TanStackAnthropicConfig)
	| ({ kind: "gemini" } & TanStackGeminiConfig)
	| {
			readonly adapter: AnyTextAdapter;
			readonly contextWindow?: number | undefined;
			readonly kind: "custom";
			readonly maxOutputTokens?: number | undefined;
			readonly supportsReasoning?: boolean | undefined;
	  };

/** Per-model metadata a registry may carry; unknown models fall back to the adapter defaults. */
export interface TanStackModelMetadata {
	readonly contextWindow?: number | undefined;
	readonly maxOutputTokens?: number | undefined;
	readonly supportsReasoning?: boolean | undefined;
	readonly thinkingLevels?: TanStackOpenAICompatibleConfig["thinkingLevels"];
}

export interface CreateTanStackModelAdapterPortOptions {
	readonly metadata?: Readonly<Record<string, Readonly<Record<string, TanStackModelMetadata>>>>;
	/** Keyed by provider id, matching `ModelPolicyRouter`'s provider identity. */
	readonly providers: Readonly<Record<string, TanStackProviderConfig>>;
	readonly sanitizer?: OpenAIStreamSanitizerOptions;
}

function buildAdapter(
	providerId: string,
	modelId: string,
	config: TanStackProviderConfig,
	sanitizer: OpenAIStreamSanitizerOptions,
	thinkingLevels?: TanStackOpenAICompatibleConfig["thinkingLevels"],
): AnyTextAdapter {
	switch (config.kind) {
		case "anthropic":
			return createAnthropicAdapter(modelId, {
				...config,
				sanitizeStream: sanitizer,
			}) as unknown as AnyTextAdapter;
		case "gemini":
			return createGeminiAdapter(modelId, {
				...config,
				sanitizeStream: sanitizer,
			}) as unknown as AnyTextAdapter;
		case "custom":
			return wrapAdapterWithStreamSanitizer(config.adapter, sanitizer);
		case "openai-compatible":
			return createOpenAICompatibleAdapter(modelId, {
				...config,
				...(thinkingLevels === undefined ? {} : { thinkingLevels }),
				name: config.name ?? providerId,
				sanitizer,
			}) as unknown as AnyTextAdapter;
	}
}

/**
 * TanStack AI replacement for the `@earendil-works/pi-ai` `ModelPort`: one registry of provider
 * configurations that resolves to a text adapter per model, with the ghost `tool_call` sanitizer
 * attached to every stream it hands out.
 */
export function createTanStackModelAdapterPort(
	options: CreateTanStackModelAdapterPortOptions,
): TsukaimaModelAdapterPort {
	const sanitizer = options.sanitizer ?? {};
	const cache = new Map<string, ResolvedModelAdapter>();
	return {
		async resolveAdapter(input: ResolveModelAdapterInput): Promise<ResolvedModelAdapter> {
			const provider = options.providers[input.providerId];
			if (provider === undefined) {
				throw new Error(`Unknown model provider ${JSON.stringify(input.providerId)}.`);
			}
			const cacheKey = `${input.providerId}\u0000${input.modelId}`;
			const cached = cache.get(cacheKey);
			if (cached !== undefined) return cached;
			const metadata = options.metadata?.[input.providerId]?.[input.modelId];
			const resolved: ResolvedModelAdapter = {
				adapter: buildAdapter(
					input.providerId,
					input.modelId,
					provider,
					sanitizer,
					metadata?.thinkingLevels ??
						(provider.kind === "openai-compatible" ? provider.thinkingLevels : undefined) ??
						thinkingLevelsFor(input.providerId, input.modelId),
				),
				...(metadata?.contextWindow === undefined ? {} : { contextWindow: metadata.contextWindow }),
				...(metadata?.maxOutputTokens === undefined
					? {}
					: { maxOutputTokens: metadata.maxOutputTokens }),
				modelId: input.modelId,
				providerId: input.providerId,
				supportsReasoning:
					metadata?.supportsReasoning ??
					(provider.kind === "custom" ? (provider.supportsReasoning ?? false) : true),
			};
			cache.set(cacheKey, resolved);
			return resolved;
		},
		sanitizeStream(stream, sanitizeOptions) {
			return sanitizeStreamChunks(stream, sanitizeOptions ?? sanitizer);
		},
	};
}
