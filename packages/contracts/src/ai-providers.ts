import { z } from "zod";

/**
 * Built-in AI provider kinds backed directly by TanStack AI adapters
 * (`@tanstack/ai-openai`, `@tanstack/ai-openai/compatible`, `@tanstack/ai-anthropic`,
 * and `@tanstack/ai-gemini`).
 */
export const aiProviderKindSchema = z.enum(["openai", "openai-compatible", "anthropic", "gemini"]);
export type AiProviderKind = z.infer<typeof aiProviderKindSchema>;

/**
 * Wire dialect for OpenAI and OpenAI-compatible providers.
 * `inherit` defers to the profile default (or `"openai-completions"` when unset).
 */
export const aiProviderApiModeSchema = z.enum([
	"inherit",
	"openai-completions",
	"openai-responses",
]);
export type AiProviderApiMode = z.infer<typeof aiProviderApiModeSchema>;

/** Upstream model purpose, matching Tsukaima model routing capabilities. */
export const aiProviderModelTypeSchema = z.enum([
	"chat",
	"classifier",
	"embedding",
	"image",
	"video",
	"audio",
]);
export type AiProviderModelType = z.infer<typeof aiProviderModelTypeSchema>;

/** How a classifier/decision model answers a constrained choice. */
export const aiProviderClassifierApiSchema = z.enum(["chat", "typesafe-system-one"]);
export type AiProviderClassifierApi = z.infer<typeof aiProviderClassifierApiSchema>;

export const aiProviderReasoningLevelSchema = z.enum([
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
export type AiProviderReasoningLevel = z.infer<typeof aiProviderReasoningLevelSchema>;

/** Upstream reasoning effort value per Tsukaima thinking level; `null` marks a level unsupported. */
export const aiProviderThinkingLevelMapSchema = z.object({
	minimal: z.string().trim().min(1).nullable().optional(),
	low: z.string().trim().min(1).nullable().optional(),
	medium: z.string().trim().min(1).nullable().optional(),
	high: z.string().trim().min(1).nullable().optional(),
	xhigh: z.string().trim().min(1).nullable().optional(),
	max: z.string().trim().min(1).nullable().optional(),
});
export type AiProviderThinkingLevelMap = z.infer<typeof aiProviderThinkingLevelMapSchema>;

export const DEFAULT_AI_PROVIDER_REASONING_LEVELS: readonly AiProviderReasoningLevel[] = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/**
 * Declarative per-model metadata for a built-in TanStack AI provider profile.
 * Covers chat/workspace reasoning & sampling options as well as media, embedding, and decision roles.
 */
export const aiProviderModelSchema = z.object({
	id: z.string().trim().min(1),
	name: z.string().trim().optional(),
	enabled: z.boolean().default(false),
	supportsTools: z.boolean().default(true),
	supportsReasoning: z.boolean().default(false),
	reasoningLevels: z
		.array(aiProviderReasoningLevelSchema)
		.min(1)
		.default([...DEFAULT_AI_PROVIDER_REASONING_LEVELS]),
	defaultReasoningLevel: aiProviderReasoningLevelSchema.default("medium"),
	supportsImage: z.boolean().default(false),
	supportsAudio: z.boolean().default(false),
	supportsVideoInput: z.boolean().default(false),
	supportsImageGeneration: z.boolean().default(false),
	supportsVideoGeneration: z.boolean().default(false),
	supportsAudioOutput: z.boolean().default(false),
	supportsTts: z.boolean().default(false),
	supportsTranscribe: z.boolean().default(false),
	/** Whether the busy-run classifier may use this model; untick slow or costly models. */
	supportsSidechat: z.boolean().default(true),
	/** Wire dialect for OpenAI/OpenAI-compatible models; `inherit` follows the profile default. */
	apiMode: aiProviderApiModeSchema.default("inherit"),
	/** Upstream purpose; drives which routing capability (`chat`, `embedding`, media, decision) uses it. */
	modelType: aiProviderModelTypeSchema.default("chat"),
	/** How `decideChoice` talks to a classifier model. */
	classifierApi: aiProviderClassifierApiSchema.default("chat"),
	/** Upstream owner/vendor as reported by the endpoint; display metadata only. */
	vendor: z.string().trim().min(1).optional(),
	/** True when the endpoint marks the model free to call. */
	free: z.boolean().optional(),
	/** Upstream reasoning effort strings per thinking level. */
	thinkingLevelMap: aiProviderThinkingLevelMapSchema.optional(),
	capabilities: z.array(z.string().trim().min(1)).default([]),
	contextWindow: z.number().int().positive().default(128_000),
	maxOutputTokens: z.number().int().positive().default(4_096),
	temperature: z.number().min(0).max(2).optional(),
	topP: z.number().gt(0).max(1).optional(),
	stop: z.array(z.string().min(1)).max(4).optional(),
	requestTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
});
export type AiProviderModel = z.infer<typeof aiProviderModelSchema>;

export const aiProviderKeySourceSchema = z.enum(["stored", "env", "none"]);
export type AiProviderKeySource = z.infer<typeof aiProviderKeySourceSchema>;

/** Stored non-secret configuration for a built-in AI provider profile. */
export const aiProviderProfileSchema = z
	.object({
		id: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, "Provider id must be URL-safe"),
		name: z.string().trim().max(120).optional(),
		kind: aiProviderKindSchema,
		enabled: z.boolean().default(true),
		/** Custom endpoint URL. Required for `openai-compatible`, optional override for native kinds. */
		baseUrl: z.string().trim().url().optional(),
		/** Default wire dialect for `openai` / `openai-compatible` models left on `inherit`. */
		apiMode: aiProviderApiModeSchema.default("inherit"),
		/** Optional extra HTTP headers sent to the upstream endpoint (non-secret). */
		defaultHeaders: z.record(z.string().min(1), z.string()).optional(),
		models: z.array(aiProviderModelSchema).default([]),
	})
	.superRefine((profile, ctx) => {
		if (profile.kind === "openai-compatible" && profile.baseUrl === undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "baseUrl is required for openai-compatible providers",
				path: ["baseUrl"],
			});
		}
	});
export type AiProviderProfile = z.infer<typeof aiProviderProfileSchema>;

/**
 * Secret-free public view of a configured AI provider profile returned to WebUI and admin RPC callers.
 */
export const aiProviderProfilePublicSchema = z.object({
	id: z.string().min(1),
	providerId: z.string().min(1),
	name: z.string().optional(),
	kind: aiProviderKindSchema,
	enabled: z.boolean(),
	baseUrl: z.string().optional(),
	apiMode: aiProviderApiModeSchema,
	defaultHeaders: z.record(z.string(), z.string()).optional(),
	models: z.array(aiProviderModelSchema),
	hasApiKey: z.boolean(),
	apiKeySource: aiProviderKeySourceSchema,
	configured: z.boolean(),
	enabledModelCount: z.number().int().nonnegative(),
});
export type AiProviderProfilePublic = z.infer<typeof aiProviderProfilePublicSchema>;

/**
 * Input for creating or updating an AI provider profile.
 * `apiKey`:
 * - omitted (`undefined`): preserves the currently stored key;
 * - `null` or `""`: clears the stored key (falling back to environment variables if present);
 * - non-empty string: replaces the stored key.
 */
export const aiProviderUpsertInputSchema = z.object({
	profile: aiProviderProfileSchema,
	apiKey: z.string().nullable().optional(),
});
export type AiProviderUpsertInput = z.infer<typeof aiProviderUpsertInputSchema>;

export const aiProviderDeleteInputSchema = z.object({
	id: z.string().trim().min(1),
});
export type AiProviderDeleteInput = z.infer<typeof aiProviderDeleteInputSchema>;

export const aiProviderDeleteOutputSchema = z.object({
	deleted: z.boolean(),
	id: z.string().min(1),
});
export type AiProviderDeleteOutput = z.infer<typeof aiProviderDeleteOutputSchema>;

export const aiProviderDiscoverInputSchema = z.object({
	kind: aiProviderKindSchema,
	profileId: z.string().trim().min(1).optional(),
	baseUrl: z.string().trim().url().optional(),
	apiKey: z.string().trim().min(1).optional(),
	probeEmbeddings: z.boolean().optional(),
});
export type AiProviderDiscoverInput = z.infer<typeof aiProviderDiscoverInputSchema>;

export const aiProviderDiscoverOutputSchema = z.object({
	models: z.array(aiProviderModelSchema),
	skippedCount: z.number().int().nonnegative().default(0),
	warnings: z.array(z.string()).default([]),
});
export type AiProviderDiscoverOutput = z.infer<typeof aiProviderDiscoverOutputSchema>;

/**
 * Canonical provider identifier used across `ModelSelection`, `model_policies`, and
 * `TsukaimaModelAdapterPort`. Preserves legacy `"openai-compatible"` and
 * `"openai-compatible:<id>"` identifiers transparently across migration.
 */
export function aiProviderIdFor(kind: AiProviderKind, profileId: string): string {
	const normalized = profileId.trim();
	return normalized === "default" ? kind : `${kind}:${normalized}`;
}
