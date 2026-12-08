import { randomUUID } from "node:crypto";
import {
	collapseSystemMessages,
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	getSystemMessageText,
	type Api,
	type AssistantMessage,
	type Model,
	type ProviderStreams,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { chat, type ContentPart, type ModelMessage, type StreamChunk } from "@tanstack/ai";
import {
	aiProviderApiModeSchema,
	aiProviderDeleteInputSchema,
	aiProviderDiscoverInputSchema,
	aiProviderIdFor,
	aiProviderModelSchema,
	aiProviderProfileSchema,
	aiProviderUpsertInputSchema,
	type AiProviderApiMode,
	type AiProviderDeleteInput,
	type AiProviderDeleteOutput,
	type AiProviderDiscoverInput,
	type AiProviderDiscoverOutput,
	type AiProviderKeySource,
	type AiProviderKind,
	type AiProviderModel,
	type AiProviderProfile,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
import type { z } from "zod";
import {
	createOpenAICompatibleModelPort,
	createTanStackModelAdapterPort,
	thinkingLevelsFor,
	type CompatibleThinkingLevelMapping,
	type ModelPort,
	type ResolveModelAdapterInput,
	type ResolvedModelAdapter,
	type TanStackModelMetadata,
	type TanStackProviderConfig,
	type TsukaimaModelAdapterPort,
} from "@tsukaima/core";
import { meta, type TsukaimaDatabase } from "@tsukaima/db";
import {
	MODEL_CAPABILITIES,
	type PluginDecisionChoiceRequest,
	type PluginDecisionChoiceResult,
	type PluginGeneratedImage,
	type PluginImageGenerateRequest,
	type PluginImageGenerateResult,
	type PluginModelCompleteMessage,
	type PluginModelCompleteRequest,
	type PluginModelCompleteResult,
	type PluginModelDescriptor,
	type PluginModelInputModality,
	type PluginModelMessageContentPart,
	type PluginModelOutputModality,
	type PluginModelProvider,
	type PluginModelReasoningLevel,
	type PluginVideoGenerateRequest,
	type PluginVideoJobHandle,
	type PluginVideoJobStatus,
} from "@tsukaima/sdk";
import { eq } from "drizzle-orm";
import type { Logger } from "../logging.ts";
import {
	DEFAULT_PROVIDER_BASE_URLS,
	createAiProviderModel,
	discoverAiProviderModels,
} from "./ai-provider-discovery.ts";
import type { PluginHost } from "./plugin-host.ts";

export const AI_PROVIDERS_META_KEY = "ai-providers:config";
export const AI_PROVIDERS_OWNER_ID = "ai-providers";
const LEGACY_PLUGIN_CONFIG_KEY = "plugin-config:openai-compatible";
const LEGACY_PLUGIN_ENABLED_KEY = "plugin-enabled:openai-compatible";

interface StoredAiProvidersConfig {
	readonly apiKeys: Record<string, string>;
	readonly profiles: AiProviderProfile[];
	readonly version: 1;
}

export interface AiProviderRegistryOptions {
	readonly database: () => TsukaimaDatabase | undefined;
	readonly env?: Readonly<Record<string, string | undefined>> | undefined;
	readonly fetch?: typeof globalThis.fetch | undefined;
	readonly logger: Logger;
	readonly pluginHost?: (() => PluginHost | undefined) | undefined;
}

interface EffectiveProfile {
	readonly apiKey: string;
	readonly apiKeySource: AiProviderKeySource;
	readonly configured: boolean;
	readonly enabledModels: readonly AiProviderModel[];
	readonly hasApiKey: boolean;
	readonly isEnvFallback: boolean;
	readonly profile: AiProviderProfile;
	readonly providerId: string;
}

interface ImageResponseItem {
	readonly b64_json?: string;
	readonly revised_prompt?: string;
	readonly url?: string;
}

interface DecidedChoice {
	readonly choice: string;
	readonly confidence?: number;
	readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/u, "");
}

function resolveModelApiMode(
	model: Pick<AiProviderModel, "apiMode">,
	profileApiMode: AiProviderApiMode | undefined,
): AiProviderApiMode {
	if (model.apiMode !== "inherit") return model.apiMode;
	return profileApiMode ?? "inherit";
}

function customCapabilities(model: AiProviderModel): readonly string[] {
	return model.capabilities
		.map((capability) => capability.trim().toLowerCase())
		.filter((capability) => capability.length > 0);
}

export function aiProviderModelCapabilities(model: AiProviderModel): readonly string[] {
	const capabilities = new Set<string>();
	const custom = customCapabilities(model);
	const isChat = model.modelType === "chat" || model.modelType === "classifier";
	if (isChat) capabilities.add(MODEL_CAPABILITIES.basicChat);
	if (model.modelType === "classifier") capabilities.add(MODEL_CAPABILITIES.decisionChoice);
	if (model.modelType === "embedding") capabilities.add(MODEL_CAPABILITIES.embedding);
	if (isChat && (model.supportsTools || model.supportsReasoning)) {
		capabilities.add(MODEL_CAPABILITIES.memoryExtract);
	}
	if (isChat && (model.supportsImage || model.supportsAudio || model.supportsVideoInput)) {
		capabilities.add(MODEL_CAPABILITIES.mediaUnderstand);
	}
	if (model.supportsTools) capabilities.add(MODEL_CAPABILITIES.toolUse);
	if (model.supportsReasoning) {
		capabilities.add(MODEL_CAPABILITIES.reasoning);
		capabilities.add(MODEL_CAPABILITIES.thinking);
	}
	if (model.supportsImage) {
		capabilities.add(MODEL_CAPABILITIES.vision);
		capabilities.add(MODEL_CAPABILITIES.imageInput);
	}
	if (model.supportsVideoInput) capabilities.add(MODEL_CAPABILITIES.videoInput);
	if (model.supportsImageGeneration) {
		capabilities.add(MODEL_CAPABILITIES.imageGenerate);
		if (model.supportsImage) capabilities.add(MODEL_CAPABILITIES.imageEdit);
	}
	if (model.supportsVideoGeneration) {
		capabilities.add(MODEL_CAPABILITIES.videoGenerate);
		if (model.supportsImage || custom.includes(MODEL_CAPABILITIES.videoImageToVideo)) {
			capabilities.add(MODEL_CAPABILITIES.videoImageToVideo);
		}
	}
	if (model.supportsAudio) capabilities.add(MODEL_CAPABILITIES.audioInput);
	if (model.supportsTts || model.supportsAudioOutput) capabilities.add(MODEL_CAPABILITIES.audioTts);
	if (model.supportsTranscribe) capabilities.add(MODEL_CAPABILITIES.audioTranscribe);
	if (model.supportsSidechat && isChat) capabilities.add(MODEL_CAPABILITIES.sidechat);
	for (const capability of custom) capabilities.add(capability);
	return [...capabilities];
}

export function aiProviderModelInputModalities(
	model: AiProviderModel,
): readonly PluginModelInputModality[] {
	return [
		"text",
		...(model.supportsImage ? (["image"] as const) : []),
		...(model.supportsAudio ? (["audio"] as const) : []),
		...(model.supportsVideoInput ? (["video"] as const) : []),
	];
}

export function aiProviderModelOutputModalities(
	model: AiProviderModel,
): readonly PluginModelOutputModality[] {
	const capabilities = aiProviderModelCapabilities(model);
	const supportsImageGeneration =
		model.supportsImageGeneration || capabilities.includes(MODEL_CAPABILITIES.imageGenerate);
	const supportsVideoGeneration =
		model.supportsVideoGeneration ||
		capabilities.includes(MODEL_CAPABILITIES.videoGenerate) ||
		capabilities.includes(MODEL_CAPABILITIES.videoImageToVideo);
	const supportsAudio =
		model.supportsTts ||
		model.supportsAudioOutput ||
		capabilities.includes(MODEL_CAPABILITIES.audioTts);
	if (!supportsImageGeneration && !supportsVideoGeneration && !supportsAudio) return ["text"];
	const supportsTextChat =
		model.modelType === "chat" &&
		(model.supportsTools || model.supportsReasoning || model.supportsSidechat);
	return [
		...(supportsTextChat ? (["text"] as const) : []),
		...(supportsImageGeneration ? (["image"] as const) : []),
		...(supportsVideoGeneration ? (["video"] as const) : []),
		...(supportsAudio ? (["audio"] as const) : []),
	];
}

export function toAiProviderModelDescriptor(
	model: AiProviderModel,
	profile?: Pick<AiProviderProfile, "apiMode">,
): PluginModelDescriptor {
	const apiMode = resolveModelApiMode(model, profile?.apiMode);
	return {
		capabilities: aiProviderModelCapabilities(model),
		contextWindow: model.contextWindow,
		id: model.id,
		input: aiProviderModelInputModalities(model),
		maxOutputTokens: model.maxOutputTokens,
		output: aiProviderModelOutputModalities(model),
		...(model.name === undefined ? {} : { name: model.name }),
		...(apiMode === "inherit" ? {} : { api: apiMode }),
		...(model.modelType === "chat" ? {} : { modelType: model.modelType }),
		...(model.vendor === undefined ? {} : { vendor: model.vendor }),
		...(model.free === undefined ? {} : { free: model.free }),
		...(model.supportsReasoning
			? {
					reasoning: {
						default: model.defaultReasoningLevel,
						levels: model.reasoningLevels as readonly PluginModelReasoningLevel[],
					},
				}
			: {}),
	};
}

function thinkingLevelsFromModel(
	providerId: string,
	model: AiProviderModel,
): readonly CompatibleThinkingLevelMapping[] {
	const custom = model.thinkingLevelMap;
	if (custom === undefined) return thinkingLevelsFor(providerId, model.id);
	const base = thinkingLevelsFor(providerId, model.id);
	const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
	const entries: CompatibleThinkingLevelMapping[] = [];
	for (const level of levels) {
		const override = custom[level];
		if (override === null) {
			entries.push({ level, omit: true });
			continue;
		}
		if (typeof override === "string" && override.trim().length > 0) {
			entries.push({ level, value: override.trim() });
			continue;
		}
		const fallback = base.find((entry) => entry.level === level);
		if (fallback !== undefined) entries.push(fallback);
	}
	return entries;
}

function clampConfidence(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(1, Math.max(0, value))
		: undefined;
}

function parseDecisionJson(text: string, optionKeys: readonly string[]): DecidedChoice | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	const candidate = start >= 0 && end > start ? text.slice(start, end + 1) : text;
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		const matched = optionKeys.find((key) => text.trim() === key || text.includes(key));
		return matched === undefined ? undefined : { choice: matched };
	}
	if (!isRecord(parsed)) return undefined;
	const choice = typeof parsed.choice === "string" ? parsed.choice : undefined;
	if (choice === undefined || !optionKeys.includes(choice)) {
		const matched = optionKeys.find((key) => text.includes(key));
		return matched === undefined ? undefined : { choice: matched };
	}
	const confidence = clampConfidence(parsed.confidence);
	return {
		choice,
		...(confidence === undefined ? {} : { confidence }),
		...(typeof parsed.reason === "string" && parsed.reason.length > 0
			? { reason: parsed.reason }
			: {}),
	};
}

function hasNativeMediaPart(messages: readonly PluginModelCompleteMessage[]): boolean {
	return messages.some(
		(message) =>
			typeof message.content !== "string" &&
			message.content.some((part) => part.type === "video" || part.type === "audio"),
	);
}

function audioFormatFor(mimeType: string): string {
	const subtype = mimeType.split("/").at(-1) ?? "";
	switch (subtype.toLowerCase()) {
		case "mpeg":
		case "mp3":
			return "mp3";
		case "wav":
		case "x-wav":
		case "wave":
			return "wav";
		case "ogg":
		case "opus":
			return "ogg";
		default:
			return subtype.toLowerCase() || "wav";
	}
}

function toWireContentBlock(part: PluginModelMessageContentPart): Record<string, unknown> {
	if (part.type === "text") return { text: part.text, type: "text" };
	if (part.type === "image") {
		return { image_url: { url: `data:${part.mimeType};base64,${part.data}` }, type: "image_url" };
	}
	if (part.type === "video") {
		return { type: "video_url", video_url: { url: `data:${part.mimeType};base64,${part.data}` } };
	}
	return {
		input_audio: { data: part.data, format: audioFormatFor(part.mimeType) },
		type: "input_audio",
	};
}

function toWireMessages(
	messages: readonly PluginModelCompleteMessage[],
): readonly Record<string, unknown>[] {
	return messages.map((message) => ({
		content:
			typeof message.content === "string"
				? message.content
				: message.content.map(toWireContentBlock),
		role: message.role,
	}));
}

function toTanStackMessages(messages: readonly PluginModelCompleteMessage[]): {
	readonly messages: ModelMessage[];
	readonly systemPrompts: string[];
} {
	const systemPrompts: string[] = [];
	const converted: ModelMessage[] = [];
	for (const message of messages) {
		if (message.role === "system") {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("");
			if (text.trim().length > 0) systemPrompts.push(text);
			continue;
		}
		if (message.role === "assistant") {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("");
			converted.push({ content: text, role: "assistant" });
			continue;
		}
		if (typeof message.content === "string") {
			converted.push({ content: message.content, role: "user" });
			continue;
		}
		const parts: ContentPart[] = [];
		for (const part of message.content) {
			if (part.type === "text") {
				parts.push({ content: part.text, type: "text" });
			} else if (part.type === "image") {
				parts.push({
					source: { mimeType: part.mimeType, type: "data", value: part.data },
					type: "image",
				});
			} else if (part.type === "audio") {
				parts.push({
					source: { mimeType: part.mimeType, type: "data", value: part.data },
					type: "audio",
				});
			} else if (part.type === "video") {
				parts.push({
					source: { mimeType: part.mimeType, type: "data", value: part.data },
					type: "video",
				});
			}
		}
		converted.push({ content: parts.length === 0 ? "" : parts, role: "user" });
	}
	return { messages: converted, systemPrompts };
}

function buildModelOptionsForKind(
	kind: AiProviderKind,
	apiMode: AiProviderApiMode,
	params: {
		readonly maxTokens?: number | undefined;
		readonly stop?: readonly string[] | undefined;
		readonly temperature?: number | undefined;
		readonly topP?: number | undefined;
	},
): Record<string, unknown> | undefined {
	const options: Record<string, unknown> = {};
	if (kind === "anthropic") {
		if (params.maxTokens !== undefined) options.max_tokens = params.maxTokens;
		if (params.temperature !== undefined) options.temperature = params.temperature;
		if (params.topP !== undefined) options.top_p = params.topP;
		if (params.stop !== undefined && params.stop.length > 0)
			options.stop_sequences = [...params.stop];
	} else if (kind === "gemini") {
		if (params.maxTokens !== undefined) options.maxOutputTokens = params.maxTokens;
		if (params.temperature !== undefined) options.temperature = params.temperature;
		if (params.topP !== undefined) options.topP = params.topP;
		if (params.stop !== undefined && params.stop.length > 0)
			options.stopSequences = [...params.stop];
	} else if (apiMode === "openai-responses") {
		if (params.maxTokens !== undefined) options.max_output_tokens = params.maxTokens;
		if (params.temperature !== undefined) options.temperature = params.temperature;
		if (params.topP !== undefined) options.top_p = params.topP;
	} else {
		if (params.maxTokens !== undefined) options.max_tokens = params.maxTokens;
		if (params.temperature !== undefined) options.temperature = params.temperature;
		if (params.topP !== undefined) options.top_p = params.topP;
		if (params.stop !== undefined && params.stop.length > 0) options.stop = [...params.stop];
	}
	return Object.keys(options).length === 0 ? undefined : options;
}

function supportsDecisionModel(candidate: AiProviderModel): boolean {
	return aiProviderModelCapabilities(candidate).includes("decision.choice");
}

function supportsImageGenerationModel(candidate: AiProviderModel): boolean {
	const capabilities = aiProviderModelCapabilities(candidate);
	return capabilities.includes("image.generate") || capabilities.includes("image.edit");
}

function supportsVideoGenerationModel(candidate: AiProviderModel): boolean {
	const capabilities = aiProviderModelCapabilities(candidate);
	return capabilities.includes("video.generate") || capabilities.includes("video.image2video");
}

export type AiProviderUpsertPayload = z.input<typeof aiProviderUpsertInputSchema>;

function toAdapterInputModalities(
	model: AiProviderModel,
): readonly ("text" | "image" | "audio" | "video" | "document")[] {
	return [
		"text",
		...(model.supportsImage ? (["image"] as const) : []),
		...(model.supportsAudio ? (["audio"] as const) : []),
		...(model.supportsVideoInput ? (["video"] as const) : []),
	];
}

function extractUsageTotals(chunks: readonly StreamChunk[]): {
	readonly completionTokens: number;
	readonly promptTokens: number;
} {
	let promptTokens = 0;
	let completionTokens = 0;
	for (const chunk of chunks) {
		if (chunk.type !== "RUN_FINISHED" || chunk.usage === undefined) continue;
		const entries = Array.isArray(chunk.usage) ? chunk.usage : [chunk.usage];
		for (const usage of entries) {
			if ("promptTokens" in usage) {
				promptTokens += usage.promptTokens ?? 0;
				completionTokens += usage.completionTokens ?? 0;
			} else {
				promptTokens += usage.inputTokens ?? 0;
				completionTokens += usage.outputTokens ?? 0;
			}
		}
	}
	return { completionTokens, promptTokens };
}

function emptyStoredConfig(): StoredAiProvidersConfig {
	return { apiKeys: {}, profiles: [], version: 1 };
}

function parseLegacyModels(raw: Record<string, unknown>): AiProviderModel[] {
	const list = Array.isArray(raw.models) ? raw.models : [];
	const models: AiProviderModel[] = [];
	const seen = new Set<string>();
	for (const candidate of list) {
		const parsed = aiProviderModelSchema.safeParse(candidate);
		if (!parsed.success || seen.has(parsed.data.id)) continue;
		seen.add(parsed.data.id);
		models.push(parsed.data);
	}
	const legacyModelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
	if (models.length === 0 && legacyModelId.length > 0) {
		models.push(createAiProviderModel(legacyModelId, { enabled: true }));
	}
	return models;
}

function readLegacyApiMode(value: unknown): AiProviderApiMode {
	const parsed = aiProviderApiModeSchema.safeParse(value);
	return parsed.success ? parsed.data : "inherit";
}

function convertLegacyPluginConfig(
	raw: Record<string, unknown>,
	pluginEnabled: boolean,
): StoredAiProvidersConfig {
	const apiKeys: Record<string, string> = {};
	const profiles: AiProviderProfile[] = [];
	const seenIds = new Set<string>();
	const legacyApiMode = readLegacyApiMode(raw.apiMode);
	const rawProfileKeys = isRecord(raw.profileApiKeys) ? raw.profileApiKeys : {};

	const resolveLegacyKey = (profileId: string): string | undefined => {
		const key = rawProfileKeys[profileId];
		if (hasText(key)) return key.trim();
		if (profileId === "default" && hasText(raw.apiKey)) return raw.apiKey.trim();
		return undefined;
	};

	for (const candidate of Array.isArray(raw.profiles) ? raw.profiles : []) {
		if (!isRecord(candidate)) continue;
		const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
		if (id.length === 0 || seenIds.has(id)) continue;
		const baseUrl = typeof candidate.baseUrl === "string" ? candidate.baseUrl.trim() : "";
		const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
		const parsed = aiProviderProfileSchema.safeParse({
			apiMode:
				candidate.apiMode === undefined ? legacyApiMode : readLegacyApiMode(candidate.apiMode),
			baseUrl,
			enabled: pluginEnabled
				? typeof candidate.enabled === "boolean"
					? candidate.enabled
					: true
				: false,
			id,
			kind: "openai-compatible",
			models: parseLegacyModels(candidate),
			...(name.length === 0 ? {} : { name }),
		});
		if (!parsed.success) continue;
		seenIds.add(id);
		profiles.push(parsed.data);
		const key = resolveLegacyKey(id);
		if (key !== undefined) {
			apiKeys[aiProviderIdFor("openai-compatible", id)] = key;
		}
	}

	if (!seenIds.has("default")) {
		const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
		const models = parseLegacyModels(raw);
		const parsedDefault = aiProviderProfileSchema.safeParse({
			apiMode: legacyApiMode,
			baseUrl,
			enabled: pluginEnabled,
			id: "default",
			kind: "openai-compatible",
			models,
		});
		if (parsedDefault.success) {
			profiles.unshift(parsedDefault.data);
			const key = resolveLegacyKey("default");
			if (key !== undefined) {
				apiKeys[aiProviderIdFor("openai-compatible", "default")] = key;
			}
		}
	}

	return { apiKeys, profiles, version: 1 };
}

export class AiProviderRegistry {
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #env: Readonly<Record<string, string | undefined>>;
	readonly #fetch: typeof globalThis.fetch;
	readonly #logger: Logger;
	readonly #pluginHost: (() => PluginHost | undefined) | undefined;
	readonly #listeners = new Set<() => Promise<void> | void>();
	readonly #registeredProviders = new Map<string, () => void>();
	#stored: StoredAiProvidersConfig = emptyStoredConfig();
	#adapterPort: TsukaimaModelAdapterPort | undefined;
	#started = false;

	constructor(options: AiProviderRegistryOptions) {
		this.#database = options.database;
		this.#env = options.env ?? process.env;
		this.#fetch = options.fetch ?? globalThis.fetch;
		this.#logger = options.logger;
		this.#pluginHost = options.pluginHost;
	}

	async start(): Promise<void> {
		this.#stored = await this.#loadOrMigrate();
		this.#started = true;
		this.#rebuildAdapterPort();
		this.syncPluginHost();
	}

	stop(): void {
		for (const unregister of this.#registeredProviders.values()) unregister();
		this.#registeredProviders.clear();
		this.#listeners.clear();
	}

	onChange(listener: () => Promise<void> | void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	list(): readonly AiProviderProfilePublic[] {
		return this.#effectiveProfiles().map((entry) => this.#toPublicView(entry));
	}

	async upsert(input: AiProviderUpsertPayload): Promise<AiProviderProfilePublic> {
		const parsed = aiProviderUpsertInputSchema.parse(input);
		const profile = parsed.profile;
		const providerId = aiProviderIdFor(profile.kind, profile.id);
		const nextProfiles = [...this.#stored.profiles];
		const existingIndex = nextProfiles.findIndex(
			(candidate) => aiProviderIdFor(candidate.kind, candidate.id) === providerId,
		);
		if (existingIndex >= 0) {
			nextProfiles[existingIndex] = profile;
		} else {
			nextProfiles.push(profile);
		}
		const nextApiKeys = { ...this.#stored.apiKeys };
		if (parsed.apiKey !== undefined) {
			if (parsed.apiKey === null || parsed.apiKey.trim().length === 0) {
				delete nextApiKeys[providerId];
			} else {
				nextApiKeys[providerId] = parsed.apiKey.trim();
			}
		}
		this.#stored = { apiKeys: nextApiKeys, profiles: nextProfiles, version: 1 };
		await this.#persist();
		this.#rebuildAdapterPort();
		this.syncPluginHost();
		await this.#notifyChange();
		const effective = this.#effectiveProfiles().find((entry) => entry.providerId === providerId);
		if (effective === undefined) {
			throw new Error(`Failed to resolve saved AI provider ${providerId}`);
		}
		return this.#toPublicView(effective);
	}

	async delete(input: AiProviderDeleteInput): Promise<AiProviderDeleteOutput> {
		const parsed = aiProviderDeleteInputSchema.parse(input);
		const byProviderId = this.#stored.profiles.findIndex(
			(profile) => aiProviderIdFor(profile.kind, profile.id) === parsed.id,
		);
		const targetIndex =
			byProviderId >= 0
				? byProviderId
				: this.#stored.profiles.findIndex((profile) => profile.id === parsed.id);
		if (targetIndex < 0) {
			return { deleted: false, id: parsed.id };
		}
		const removed = this.#stored.profiles[targetIndex]!;
		const removedProviderId = aiProviderIdFor(removed.kind, removed.id);
		const nextProfiles = this.#stored.profiles.filter((_, index) => index !== targetIndex);
		const nextApiKeys = { ...this.#stored.apiKeys };
		delete nextApiKeys[removedProviderId];
		this.#stored = { apiKeys: nextApiKeys, profiles: nextProfiles, version: 1 };
		await this.#persist();
		this.#rebuildAdapterPort();
		this.syncPluginHost();
		await this.#notifyChange();
		return { deleted: true, id: parsed.id };
	}

	async discoverModels(input: AiProviderDiscoverInput): Promise<AiProviderDiscoverOutput> {
		const parsed = aiProviderDiscoverInputSchema.parse(input);
		const profileId = parsed.profileId ?? "default";
		const targetProviderId = aiProviderIdFor(parsed.kind, profileId);
		const effective = this.#effectiveProfiles().find(
			(entry) => entry.providerId === targetProviderId,
		);
		const baseUrl =
			parsed.baseUrl ??
			effective?.profile.baseUrl ??
			(parsed.kind === "openai-compatible"
				? hasText(this.#env.TSUKAIMA_OPENAI_BASE_URL)
					? this.#env.TSUKAIMA_OPENAI_BASE_URL.trim()
					: undefined
				: DEFAULT_PROVIDER_BASE_URLS[parsed.kind]);
		const apiKey =
			parsed.apiKey ??
			(effective?.hasApiKey === true ? effective.apiKey : undefined) ??
			this.#envApiKeyFor(parsed.kind);
		if (!hasText(apiKey)) {
			throw new Error(`API key is required to discover models for ${parsed.kind}`);
		}
		if (parsed.kind === "openai-compatible" && !hasText(baseUrl)) {
			throw new Error("Base URL is required to discover models for openai-compatible");
		}
		return await discoverAiProviderModels({
			apiKey: apiKey.trim(),
			...(baseUrl === undefined ? {} : { baseUrl }),
			fetch: this.#fetch,
			...(effective?.profile.defaultHeaders === undefined
				? {}
				: { headers: effective.profile.defaultHeaders }),
			kind: parsed.kind,
			logger: this.#logger,
			...(parsed.probeEmbeddings === undefined ? {} : { probeEmbeddings: parsed.probeEmbeddings }),
		});
	}

	async resolveAdapter(input: ResolveModelAdapterInput): Promise<ResolvedModelAdapter | undefined> {
		const effective = this.#effectiveProfiles().find(
			(entry) => entry.configured && entry.providerId === input.providerId,
		);
		if (effective === undefined || this.#adapterPort === undefined) return undefined;
		return await this.#adapterPort.resolveAdapter(input);
	}

	asModelAdapterPort(): TsukaimaModelAdapterPort {
		return {
			resolveAdapter: async (input) => {
				if (this.#adapterPort === undefined) {
					throw new Error(`Unknown model provider ${JSON.stringify(input.providerId)}.`);
				}
				return await this.#adapterPort.resolveAdapter(input);
			},
			sanitizeStream: (stream, options) =>
				this.#adapterPort?.sanitizeStream?.(stream, options) ?? stream,
		};
	}

	syncPluginHost(): void {
		const host = this.#pluginHost?.();
		if (host === undefined || !this.#started) return;
		const effective = this.#effectiveProfiles();
		const desired = new Map<string, EffectiveProfile>();
		for (const entry of effective) {
			if (entry.profile.enabled) {
				desired.set(entry.providerId, entry);
			}
		}
		for (const [providerId, unregister] of this.#registeredProviders) {
			if (desired.has(providerId)) continue;
			unregister();
			this.#registeredProviders.delete(providerId);
		}
		for (const entry of desired.values()) {
			this.#registeredProviders.get(entry.providerId)?.();
			this.#registeredProviders.delete(entry.providerId);
			const unregister = host.registerModelProvider(
				AI_PROVIDERS_OWNER_ID,
				this.#createPluginModelProvider(entry),
			);
			this.#registeredProviders.set(entry.providerId, unregister);
		}
	}

	async #notifyChange(): Promise<void> {
		for (const listener of this.#listeners) {
			await listener();
		}
	}

	async #loadOrMigrate(): Promise<StoredAiProvidersConfig> {
		const database = this.#database();
		if (database === undefined) return emptyStoredConfig();
		const existingRow = await database
			.select()
			.from(meta)
			.where(eq(meta.key, AI_PROVIDERS_META_KEY))
			.limit(1);
		const rawValue = existingRow[0]?.value;
		if (rawValue !== undefined) {
			return this.#parseStoredConfig(rawValue);
		}

		const [legacyConfigRow, legacyEnabledRow] = await Promise.all([
			database.select().from(meta).where(eq(meta.key, LEGACY_PLUGIN_CONFIG_KEY)).limit(1),
			database.select().from(meta).where(eq(meta.key, LEGACY_PLUGIN_ENABLED_KEY)).limit(1),
		]);
		const legacyRaw = legacyConfigRow[0]?.value;
		if (legacyRaw === undefined) return emptyStoredConfig();

		let parsedLegacy: unknown;
		try {
			parsedLegacy = JSON.parse(legacyRaw);
		} catch {
			return emptyStoredConfig();
		}
		if (!isRecord(parsedLegacy)) return emptyStoredConfig();
		const pluginEnabled = legacyEnabledRow[0]?.value !== "false";
		const migrated = convertLegacyPluginConfig(parsedLegacy, pluginEnabled);
		if (migrated.profiles.length > 0 || Object.keys(migrated.apiKeys).length > 0) {
			await database
				.insert(meta)
				.values({ key: AI_PROVIDERS_META_KEY, value: JSON.stringify(migrated) })
				.onConflictDoUpdate({
					set: { value: JSON.stringify(migrated) },
					target: meta.key,
				});
			this.#logger.info("migrated legacy openai-compatible config to built-in ai-providers", {
				profileCount: migrated.profiles.length,
			});
		}
		return migrated;
	}

	#parseStoredConfig(rawValue: string): StoredAiProvidersConfig {
		try {
			const parsed: unknown = JSON.parse(rawValue);
			if (!isRecord(parsed)) return emptyStoredConfig();
			const profiles: AiProviderProfile[] = [];
			const seen = new Set<string>();
			for (const candidate of Array.isArray(parsed.profiles) ? parsed.profiles : []) {
				const result = aiProviderProfileSchema.safeParse(candidate);
				if (!result.success) continue;
				const providerId = aiProviderIdFor(result.data.kind, result.data.id);
				if (seen.has(providerId)) continue;
				seen.add(providerId);
				profiles.push(result.data);
			}
			const apiKeys: Record<string, string> = {};
			if (isRecord(parsed.apiKeys)) {
				for (const [key, value] of Object.entries(parsed.apiKeys)) {
					if (hasText(value)) apiKeys[key] = value.trim();
				}
			}
			return { apiKeys, profiles, version: 1 };
		} catch {
			return emptyStoredConfig();
		}
	}

	async #persist(): Promise<void> {
		const database = this.#database();
		if (database === undefined) return;
		await database
			.insert(meta)
			.values({ key: AI_PROVIDERS_META_KEY, value: JSON.stringify(this.#stored) })
			.onConflictDoUpdate({
				set: { value: JSON.stringify(this.#stored) },
				target: meta.key,
			});
	}

	#envApiKeyFor(kind: AiProviderKind): string | undefined {
		switch (kind) {
			case "openai":
				return hasText(this.#env.OPENAI_API_KEY) ? this.#env.OPENAI_API_KEY.trim() : undefined;
			case "anthropic":
				return hasText(this.#env.ANTHROPIC_API_KEY)
					? this.#env.ANTHROPIC_API_KEY.trim()
					: undefined;
			case "gemini":
				return hasText(this.#env.GEMINI_API_KEY) ? this.#env.GEMINI_API_KEY.trim() : undefined;
			case "openai-compatible":
				return hasText(this.#env.TSUKAIMA_OPENAI_API_KEY)
					? this.#env.TSUKAIMA_OPENAI_API_KEY.trim()
					: undefined;
		}
	}

	#effectiveProfiles(): readonly EffectiveProfile[] {
		const entries: EffectiveProfile[] = [];
		const seenProviderIds = new Set<string>();

		for (const profile of this.#stored.profiles) {
			const providerId = aiProviderIdFor(profile.kind, profile.id);
			if (seenProviderIds.has(providerId)) continue;
			seenProviderIds.add(providerId);
			const storedKey =
				this.#stored.apiKeys[providerId] ??
				(this.#stored.profiles.filter((candidate) => candidate.id === profile.id).length === 1
					? this.#stored.apiKeys[profile.id]
					: undefined);
			const envKey = profile.id === "default" ? this.#envApiKeyFor(profile.kind) : undefined;
			const apiKey = hasText(storedKey) ? storedKey.trim() : hasText(envKey) ? envKey.trim() : "";
			const apiKeySource: AiProviderKeySource = hasText(storedKey)
				? "stored"
				: hasText(envKey)
					? "env"
					: "none";
			const hasApiKey = apiKey.length > 0;
			const enabledModels = profile.models.filter((model) => model.enabled);
			const baseUrlValid = profile.kind !== "openai-compatible" || hasText(profile.baseUrl);
			const configured = profile.enabled && hasApiKey && baseUrlValid && enabledModels.length > 0;
			entries.push({
				apiKey,
				apiKeySource,
				configured,
				enabledModels,
				hasApiKey,
				isEnvFallback: false,
				profile,
				providerId,
			});
		}

		if (
			!seenProviderIds.has("openai-compatible") &&
			hasText(this.#env.TSUKAIMA_OPENAI_API_KEY) &&
			hasText(this.#env.TSUKAIMA_OPENAI_BASE_URL)
		) {
			const envModel =
				(hasText(this.#env.TSUKAIMA_OPENAI_MODEL)
					? this.#env.TSUKAIMA_OPENAI_MODEL.trim()
					: undefined) ??
				(hasText(this.#env.TSUKAIMA_OPENAI_MODEL_ID)
					? this.#env.TSUKAIMA_OPENAI_MODEL_ID.trim()
					: undefined);
			const models =
				envModel === undefined ? [] : [createAiProviderModel(envModel, { enabled: true })];
			const parsed = aiProviderProfileSchema.safeParse({
				apiMode: "inherit",
				baseUrl: this.#env.TSUKAIMA_OPENAI_BASE_URL.trim(),
				enabled: true,
				id: "default",
				kind: "openai-compatible",
				models,
			});
			if (parsed.success) {
				entries.push({
					apiKey: this.#env.TSUKAIMA_OPENAI_API_KEY.trim(),
					apiKeySource: "env",
					configured: models.length > 0,
					enabledModels: models,
					hasApiKey: true,
					isEnvFallback: true,
					profile: parsed.data,
					providerId: "openai-compatible",
				});
			}
		}

		return entries;
	}

	#toPublicView(entry: EffectiveProfile): AiProviderProfilePublic {
		return {
			apiKeySource: entry.apiKeySource,
			apiMode: entry.profile.apiMode,
			...(entry.profile.baseUrl === undefined ? {} : { baseUrl: entry.profile.baseUrl }),
			configured: entry.configured,
			...(entry.profile.defaultHeaders === undefined
				? {}
				: { defaultHeaders: entry.profile.defaultHeaders }),
			enabled: entry.profile.enabled,
			enabledModelCount: entry.enabledModels.length,
			hasApiKey: entry.hasApiKey,
			id: entry.profile.id,
			kind: entry.profile.kind,
			models: entry.profile.models,
			...(entry.profile.name === undefined ? {} : { name: entry.profile.name }),
			providerId: entry.providerId,
		};
	}

	#rebuildAdapterPort(): void {
		const providers: Record<string, TanStackProviderConfig> = {};
		const metadata: Record<string, Record<string, TanStackModelMetadata>> = {};

		for (const entry of this.#effectiveProfiles()) {
			if (!entry.configured) continue;
			const profile = entry.profile;
			const headers = profile.defaultHeaders;
			const profileApi =
				profile.apiMode === "openai-responses"
					? ("responses" as const)
					: ("chat-completions" as const);
			switch (profile.kind) {
				case "openai":
					providers[entry.providerId] = {
						api: profileApi,
						apiKey: entry.apiKey,
						baseURL: profile.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS.openai,
						fetch: this.#fetch,
						...(headers === undefined ? {} : { headers }),
						kind: "openai",
						name: entry.providerId,
					};
					break;
				case "openai-compatible":
					providers[entry.providerId] = {
						api: profileApi,
						apiKey: entry.apiKey,
						baseURL: normalizeBaseUrl(profile.baseUrl ?? ""),
						fetch: this.#fetch,
						...(headers === undefined ? {} : { headers }),
						kind: "openai-compatible",
						name: entry.providerId,
					};
					break;
				case "anthropic":
					providers[entry.providerId] = {
						apiKey: entry.apiKey,
						...(profile.baseUrl === undefined
							? {}
							: { baseURL: normalizeBaseUrl(profile.baseUrl) }),
						fetch: this.#fetch,
						...(headers === undefined ? {} : { headers }),
						kind: "anthropic",
					};
					break;
				case "gemini":
					providers[entry.providerId] = {
						apiKey: entry.apiKey,
						...(profile.baseUrl === undefined
							? {}
							: { baseURL: normalizeBaseUrl(profile.baseUrl) }),
						...(headers === undefined ? {} : { headers }),
						kind: "gemini",
					};
					break;
			}

			const modelMap: Record<string, TanStackModelMetadata> = {};
			for (const model of entry.enabledModels) {
				const resolvedMode = resolveModelApiMode(model, profile.apiMode);
				modelMap[model.id] = {
					...(resolvedMode === "inherit"
						? {}
						: { api: resolvedMode === "openai-responses" ? "responses" : "chat-completions" }),
					contextWindow: model.contextWindow,
					inputModalities: toAdapterInputModalities(model),
					maxOutputTokens: model.maxOutputTokens,
					supportsReasoning: model.supportsReasoning,
					thinkingLevels: thinkingLevelsFromModel(entry.providerId, model),
					...(model.requestTimeoutMs === undefined ? {} : { timeoutMs: model.requestTimeoutMs }),
				};
			}
			metadata[entry.providerId] = modelMap;
		}

		this.#adapterPort = createTanStackModelAdapterPort({ metadata, providers });
	}

	#baseUrlFor(entry: EffectiveProfile): string {
		if (entry.profile.baseUrl !== undefined) return normalizeBaseUrl(entry.profile.baseUrl);
		if (entry.profile.kind === "openai-compatible") return "";
		return DEFAULT_PROVIDER_BASE_URLS[entry.profile.kind];
	}

	#createPluginModelProvider(entry: EffectiveProfile): PluginModelProvider {
		const providerId = entry.providerId;
		const profile = entry.profile;
		const apiKey = entry.apiKey;
		const baseUrl = this.#baseUrlFor(entry);
		const headers = profile.defaultHeaders ?? {};
		const enabledModels = entry.enabledModels;
		const configured = entry.configured;

		return {
			id: providerId,
			isConfigured: () => configured,
			listModels: () =>
				configured ? enabledModels.map((model) => toAiProviderModelDescriptor(model, profile)) : [],
			complete: async (
				request: PluginModelCompleteRequest,
				options: { readonly onMessage?: (message: unknown) => void } = {},
			): Promise<PluginModelCompleteResult> => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (
					(profile.kind === "openai" || profile.kind === "openai-compatible") &&
					hasNativeMediaPart(request.messages)
				) {
					const mediaModel =
						enabledModels.find((candidate) => candidate.id === request.modelId) ??
						enabledModels.find(
							(candidate) => candidate.supportsVideoInput || candidate.supportsAudio,
						);
					if (mediaModel === undefined) {
						throw new Error("No enabled media-input model is configured");
					}
					const response = await this.#fetch(`${baseUrl}/chat/completions`, {
						body: JSON.stringify({
							messages: toWireMessages(request.messages),
							model: mediaModel.id,
							...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
							...(request.temperature === undefined ? {} : { temperature: request.temperature }),
						}),
						headers: {
							...headers,
							authorization: `Bearer ${apiKey}`,
							"content-type": "application/json",
						},
						method: "POST",
						...(request.signal === undefined ? {} : { signal: request.signal }),
					});
					if (!response.ok) {
						const detail = (await response.text().catch(() => "")).slice(0, 500);
						throw new Error(
							`Media completion failed with ${response.status}${detail.length === 0 ? "" : `: ${detail}`}`,
						);
					}
					const payload = (await response.json()) as {
						readonly choices?: readonly {
							readonly message?: { readonly content?: string | null };
						}[];
					};
					return {
						modelId: mediaModel.id,
						providerId,
						text: payload.choices?.[0]?.message?.content ?? "",
					};
				}

				const model =
					enabledModels.find((candidate) => candidate.id === request.modelId) ?? enabledModels[0];
				if (model === undefined) {
					throw new Error(`No enabled model found on provider ${providerId}`);
				}
				const resolved = await this.resolveAdapter({
					modelId: model.id,
					providerId,
					...(request.reasoning === undefined ? {} : { thinking: request.reasoning }),
				});
				if (resolved === undefined) {
					throw new Error(`AI provider ${providerId} adapter is unavailable`);
				}
				const { messages, systemPrompts } = toTanStackMessages(request.messages);
				const abortController = new AbortController();
				const onAbort = () => abortController.abort(request.signal?.reason);
				if (request.signal?.aborted === true) {
					abortController.abort(request.signal.reason);
				} else {
					request.signal?.addEventListener("abort", onAbort, { once: true });
				}
				const effectiveApiMode = resolveModelApiMode(model, profile.apiMode);
				const modelOptions = buildModelOptionsForKind(profile.kind, effectiveApiMode, {
					maxTokens: request.maxTokens ?? model.maxOutputTokens,
					stop: model.stop,
					temperature: request.temperature ?? model.temperature,
					topP: model.topP,
				});
				try {
					const result = await chat({
						abortController,
						adapter: resolved.adapter,
						messages,
						...(modelOptions === undefined ? {} : { modelOptions }),
						...(request.reasoning !== undefined && model.supportsReasoning
							? { reasoning: request.reasoning }
							: {}),
						stream: false,
						...(systemPrompts.length > 0 ? { systemPrompts } : {}),
						threadId: randomUUID(),
					});
					const { completionTokens, promptTokens } = extractUsageTotals(result.chunks);
					options.onMessage?.({
						api: profile.kind,
						content: [{ text: result.text, type: "text" }],
						model: model.id,
						provider: providerId,
						role: "assistant",
						stopReason: "stop",
						timestamp: Date.now(),
						usage: {
							cacheRead: 0,
							cacheWrite: 0,
							cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
							input: promptTokens,
							output: completionTokens,
							totalTokens: promptTokens + completionTokens,
						},
					});
					return { modelId: model.id, providerId, text: result.text };
				} finally {
					request.signal?.removeEventListener("abort", onAbort);
				}
			},
			embed: async (request) => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (profile.kind === "anthropic") {
					throw new Error("Anthropic provider does not support embeddings");
				}
				const model =
					enabledModels.find(
						(candidate) =>
							candidate.id === request.modelId &&
							aiProviderModelCapabilities(candidate).includes("embedding"),
					) ??
					enabledModels.find((candidate) =>
						aiProviderModelCapabilities(candidate).includes("embedding"),
					);
				if (model === undefined) {
					throw new Error("No enabled embedding model is configured");
				}
				if (profile.kind === "gemini") {
					const endpointBase =
						baseUrl.endsWith("/v1beta") || baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1beta`;
					const url = new URL(
						`${endpointBase}/models/${encodeURIComponent(model.id)}:batchEmbedContents`,
					);
					url.searchParams.set("key", apiKey);
					const response = await this.#fetch(url.toString(), {
						body: JSON.stringify({
							requests: request.texts.map((text) => ({
								content: { parts: [{ text }] },
								model: `models/${model.id}`,
							})),
						}),
						headers: { ...headers, "content-type": "application/json" },
						method: "POST",
					});
					if (!response.ok) {
						throw new Error(`Embedding request failed with ${response.status}`);
					}
					const payload = (await response.json()) as {
						readonly embeddings?: readonly { readonly values?: readonly number[] }[];
					};
					return {
						modelId: model.id,
						providerId,
						vectors: (payload.embeddings ?? []).map((item) => item.values ?? []),
					};
				}
				const response = await this.#fetch(`${baseUrl}/embeddings`, {
					body: JSON.stringify({ input: request.texts, model: model.id }),
					headers: {
						...headers,
						authorization: `Bearer ${apiKey}`,
						"content-type": "application/json",
					},
					method: "POST",
				});
				if (!response.ok) {
					throw new Error(`Embedding request failed with ${response.status}`);
				}
				const payload = (await response.json()) as {
					readonly data?: readonly { readonly embedding?: readonly number[] }[];
				};
				return {
					modelId: model.id,
					providerId,
					vectors: (payload.data ?? []).map((item) => item.embedding ?? []),
				};
			},
			transcribeAudio: async (request) => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (profile.kind !== "openai" && profile.kind !== "openai-compatible") {
					throw new Error(`Audio transcription is not supported by ${profile.kind} provider`);
				}
				const model =
					enabledModels.find(
						(candidate) =>
							candidate.id === request.modelId &&
							aiProviderModelCapabilities(candidate).includes("audio.transcribe"),
					) ??
					enabledModels.find((candidate) =>
						aiProviderModelCapabilities(candidate).includes("audio.transcribe"),
					);
				if (model === undefined) {
					throw new Error("No enabled audio-transcribe model is configured");
				}
				const form = new FormData();
				form.set("model", model.id);
				const bytes =
					typeof request.audio === "string"
						? new TextEncoder().encode(request.audio)
						: request.audio instanceof ArrayBuffer
							? new Uint8Array(request.audio)
							: request.audio;
				const mimeType = request.mimeType ?? "application/octet-stream";
				form.set("file", new Blob([bytes], { type: mimeType }), "audio");
				const response = await this.#fetch(`${baseUrl}/audio/transcriptions`, {
					body: form,
					headers: { ...headers, authorization: `Bearer ${apiKey}` },
					method: "POST",
				});
				if (!response.ok) {
					throw new Error(`Audio transcription failed with ${response.status}`);
				}
				const payload = (await response.json()) as {
					readonly language?: string;
					readonly text?: string;
				};
				return {
					...(payload.language === undefined ? {} : { language: payload.language }),
					modelId: model.id,
					providerId,
					text: payload.text ?? "",
				};
			},
			decideChoice: async (
				request: PluginDecisionChoiceRequest,
			): Promise<PluginDecisionChoiceResult> => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				const model =
					enabledModels.find(
						(candidate) => candidate.id === request.modelId && supportsDecisionModel(candidate),
					) ?? enabledModels.find(supportsDecisionModel);
				if (model === undefined) {
					throw new Error("No enabled decision model is configured");
				}
				const options = request.options;
				const optionKeys = Object.keys(options);
				if (optionKeys.length === 0) throw new Error("Decision request has no options");

				const systemOne =
					(profile.kind === "openai" || profile.kind === "openai-compatible") &&
					model.classifierApi === "typesafe-system-one"
						? await this.#requestSystemOneChoice(
								baseUrl,
								apiKey,
								headers,
								model.id,
								request,
								options,
							)
						: undefined;
				if (systemOne !== undefined) {
					return {
						choice: systemOne.choice,
						modelId: model.id,
						providerId,
						...(systemOne.confidence === undefined ? {} : { confidence: systemOne.confidence }),
						...(systemOne.reason === undefined ? {} : { reason: systemOne.reason }),
					};
				}

				if (profile.kind === "openai" || profile.kind === "openai-compatible") {
					const decided = await this.#requestOpenAiChoice(
						baseUrl,
						apiKey,
						headers,
						model.id,
						request,
						options,
					);
					return {
						choice: decided.choice,
						modelId: model.id,
						providerId,
						...(decided.confidence === undefined ? {} : { confidence: decided.confidence }),
						...(decided.reason === undefined ? {} : { reason: decided.reason }),
					};
				}

				const resolved = await this.resolveAdapter({ modelId: model.id, providerId });
				if (resolved === undefined) {
					throw new Error(`AI provider ${providerId} adapter is unavailable`);
				}
				const system = [
					"You are a routing classifier. Choose exactly one option and answer with JSON only.",
					`Options: ${optionKeys.map((key) => `${key} (${options[key]})`).join("; ")}.`,
					'Answer with {"choice":"<option key>","confidence":<0..1>,"reason":"<short reason>"}.',
				].join("\n");
				const abortController = new AbortController();
				const onAbort = () => abortController.abort(request.signal?.reason);
				if (request.signal?.aborted === true) {
					abortController.abort(request.signal.reason);
				} else {
					request.signal?.addEventListener("abort", onAbort, { once: true });
				}
				const modelOptions = buildModelOptionsForKind(profile.kind, "inherit", {
					maxTokens: request.maxTokens ?? 128,
					temperature: 0,
				});
				try {
					const result = await chat({
						abortController,
						adapter: resolved.adapter,
						messages: [{ content: request.context, role: "user" }],
						...(modelOptions === undefined ? {} : { modelOptions }),
						stream: false,
						systemPrompts: [system],
						threadId: randomUUID(),
					});
					const parsed = parseDecisionJson(result.text, optionKeys);
					if (parsed === undefined) {
						throw new Error("Decision model did not return a known option");
					}
					return {
						choice: parsed.choice,
						modelId: model.id,
						providerId,
						...(parsed.confidence === undefined ? {} : { confidence: parsed.confidence }),
						...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
					};
				} finally {
					request.signal?.removeEventListener("abort", onAbort);
				}
			},
			generateImage: async (
				request: PluginImageGenerateRequest,
			): Promise<PluginImageGenerateResult> => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (profile.kind !== "openai" && profile.kind !== "openai-compatible") {
					throw new Error(`Image generation is not supported by ${profile.kind} provider`);
				}
				const model =
					enabledModels.find(
						(candidate) =>
							candidate.id === request.modelId && supportsImageGenerationModel(candidate),
					) ?? enabledModels.find(supportsImageGenerationModel);
				if (model === undefined) {
					throw new Error("No enabled image-generation model is configured");
				}
				const referenceImages = request.referenceImages ?? [];
				let response: Response;
				if (referenceImages.length > 0) {
					const editForm = new FormData();
					editForm.set("model", model.id);
					editForm.set("prompt", request.prompt);
					if (request.count !== undefined && request.count > 0) {
						editForm.set("n", String(request.count));
					}
					if (request.size !== undefined) editForm.set("size", request.size);
					editForm.set("response_format", "b64_json");
					for (const reference of referenceImages) {
						editForm.append(
							"image",
							new Blob([reference.bytes], { type: reference.mimeType }),
							"image",
						);
					}
					response = await this.#fetch(`${baseUrl}/images/edits`, {
						body: editForm,
						headers: { ...headers, authorization: `Bearer ${apiKey}` },
						method: "POST",
						...(request.signal === undefined ? {} : { signal: request.signal }),
					});
					if (!response.ok) {
						response = await this.#fetch(`${baseUrl}/images/generations`, {
							body: JSON.stringify({
								images: referenceImages.map(
									(reference) =>
										`data:${reference.mimeType};base64,${Buffer.from(reference.bytes).toString("base64")}`,
								),
								model: model.id,
								prompt: request.prompt,
								...(request.count === undefined || request.count <= 0 ? {} : { n: request.count }),
								...(request.size === undefined ? {} : { size: request.size }),
								response_format: "b64_json",
							}),
							headers: {
								...headers,
								authorization: `Bearer ${apiKey}`,
								"content-type": "application/json",
							},
							method: "POST",
							...(request.signal === undefined ? {} : { signal: request.signal }),
						});
					}
				} else {
					response = await this.#fetch(`${baseUrl}/images/generations`, {
						body: JSON.stringify({
							model: model.id,
							prompt: request.prompt,
							...(request.count === undefined || request.count <= 0 ? {} : { n: request.count }),
							...(request.size === undefined ? {} : { size: request.size }),
							response_format: "b64_json",
						}),
						headers: {
							...headers,
							authorization: `Bearer ${apiKey}`,
							"content-type": "application/json",
						},
						method: "POST",
						...(request.signal === undefined ? {} : { signal: request.signal }),
					});
				}
				if (!response.ok) {
					throw new Error(`Image generation request failed with ${response.status}`);
				}
				const payload = (await response.json()) as { readonly data?: readonly ImageResponseItem[] };
				const images: PluginGeneratedImage[] = [];
				for (const item of payload.data ?? []) {
					const revisedPrompt =
						item.revised_prompt === undefined ? {} : { revisedPrompt: item.revised_prompt };
					if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
						images.push({
							...revisedPrompt,
							bytes: Uint8Array.from(Buffer.from(item.b64_json, "base64")),
							mimeType: "image/png",
						});
						continue;
					}
					if (typeof item.url === "string" && item.url.length > 0) {
						images.push({ ...revisedPrompt, mimeType: "image/png", url: item.url });
					}
				}
				return { images, modelId: model.id, providerId };
			},
			submitVideoJob: async (
				request: PluginVideoGenerateRequest,
			): Promise<PluginVideoJobHandle> => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (profile.kind !== "openai" && profile.kind !== "openai-compatible") {
					throw new Error(`Video generation is not supported by ${profile.kind} provider`);
				}
				const model =
					enabledModels.find(
						(candidate) =>
							candidate.id === request.modelId && supportsVideoGenerationModel(candidate),
					) ?? enabledModels.find(supportsVideoGenerationModel);
				if (model === undefined) {
					throw new Error("No enabled video-generation model is configured");
				}
				const response = await this.#fetch(`${baseUrl}/videos`, {
					body: JSON.stringify({
						model: model.id,
						prompt: request.prompt,
						...(request.resolution === undefined ? {} : { resolution: request.resolution }),
						...(request.aspectRatio === undefined ? {} : { aspect_ratio: request.aspectRatio }),
						...(request.durationSeconds === undefined ? {} : { seconds: request.durationSeconds }),
						...(request.seed === undefined ? {} : { seed: request.seed }),
					}),
					headers: {
						...headers,
						authorization: `Bearer ${apiKey}`,
						"content-type": "application/json",
					},
					method: "POST",
					...(request.signal === undefined ? {} : { signal: request.signal }),
				});
				if (!response.ok) {
					throw new Error(`Video generation submission failed with ${response.status}`);
				}
				const payload = (await response.json()) as { readonly id?: unknown };
				if (typeof payload.id !== "string" || payload.id.length === 0) {
					throw new Error("Video generation submission returned no job id");
				}
				return { jobId: payload.id, modelId: model.id, pollAfterMs: 3_000, providerId };
			},
			pollVideoJob: async (
				handle: PluginVideoJobHandle,
				signal?: AbortSignal,
			): Promise<PluginVideoJobStatus> => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (profile.kind !== "openai" && profile.kind !== "openai-compatible") {
					throw new Error(`Video generation is not supported by ${profile.kind} provider`);
				}
				const response = await this.#fetch(
					`${baseUrl}/videos/${encodeURIComponent(handle.jobId)}`,
					{
						headers: { ...headers, authorization: `Bearer ${apiKey}` },
						method: "GET",
						...(signal === undefined ? {} : { signal }),
					},
				);
				if (!response.ok) {
					throw new Error(`Video generation status request failed with ${response.status}`);
				}
				const payload = (await response.json()) as {
					readonly b64_json?: string;
					readonly error?: { readonly message?: string };
					readonly mime_type?: string;
					readonly progress?: number;
					readonly status?: string;
					readonly url?: string;
					readonly video_url?: string;
				};
				const status = (payload.status ?? "").toLowerCase();
				const progress = typeof payload.progress === "number" ? payload.progress : undefined;
				if (status === "queued" || status === "pending") {
					return { status: "queued", ...(progress ? { progress } : {}), pollAfterMs: 3_000 };
				}
				if (status === "in_progress" || status === "running" || status === "processing") {
					return { status: "running", ...(progress ? { progress } : {}), pollAfterMs: 3_000 };
				}
				if (status === "failed" || status === "cancelled" || status === "canceled") {
					return {
						error: payload.error?.message ?? "Video generation failed",
						status: "failed",
					};
				}
				if (status === "completed" || status === "succeeded") {
					const url = payload.url ?? payload.video_url;
					const bytes =
						typeof payload.b64_json === "string" && payload.b64_json.length > 0
							? Uint8Array.from(Buffer.from(payload.b64_json, "base64"))
							: undefined;
					return {
						status: "succeeded",
						video: {
							...(bytes === undefined ? {} : { bytes }),
							...(url === undefined ? {} : { url }),
							mimeType: payload.mime_type ?? "video/mp4",
						},
					};
				}
				throw new Error(`Unexpected video generation status: ${payload.status ?? "unknown"}`);
			},
			createPort: async (options = {}) => {
				if (!configured) throw new Error(`AI provider ${providerId} is not configured`);
				if (profile.kind === "openai" || profile.kind === "openai-compatible") {
					return createOpenAICompatibleModelPort(
						{
							apiKey,
							baseUrl,
							...(options.onMessage === undefined
								? {}
								: {
										onMessage: (message) => {
											options.onMessage?.(message);
										},
									}),
							providerId,
							...(profile.apiMode === "inherit" ? {} : { api: profile.apiMode }),
						},
						enabledModels.map((model) => {
							const apiMode = resolveModelApiMode(model, profile.apiMode);
							return {
								capabilities: aiProviderModelCapabilities(model),
								contextWindow: model.contextWindow,
								defaultReasoningLevel: model.defaultReasoningLevel,
								inputModalities: model.supportsImage ? ["text", "image"] : ["text"],
								maxOutputTokens: model.maxOutputTokens,
								modelId: model.id,
								...(model.name === undefined ? {} : { name: model.name }),
								reasoningLevels: model.reasoningLevels,
								supportsReasoning: model.supportsReasoning,
								supportsTools: model.supportsTools,
								...(apiMode === "inherit" ? {} : { api: apiMode }),
								...(model.thinkingLevelMap === undefined
									? {}
									: { thinkingLevelMap: model.thinkingLevelMap }),
								...(model.temperature === undefined ? {} : { temperature: model.temperature }),
								...(model.topP === undefined ? {} : { topP: model.topP }),
								...(model.stop === undefined ? {} : { stop: model.stop }),
								...(model.requestTimeoutMs === undefined
									? {}
									: { requestTimeoutMs: model.requestTimeoutMs }),
							};
						}),
					);
				}
				return this.#createAdapterBackedModelPort(entry, options.onMessage);
			},
		};
	}

	#createAdapterBackedModelPort(
		entry: EffectiveProfile,
		onMessage?: (message: unknown) => void,
	): ModelPort {
		const providerId = entry.providerId;
		const baseUrl = this.#baseUrlFor(entry);
		const api: Api =
			entry.profile.kind === "anthropic" ? "anthropic-messages" : "google-generative-ai";
		const stream: ProviderStreams["streamSimple"] = (
			model,
			context,
			streamOptions?: SimpleStreamOptions,
		) => {
			const output = createAssistantMessageEventStream();
			void (async () => {
				try {
					const resolved = await this.resolveAdapter({
						modelId: model.id,
						providerId,
						...(streamOptions?.reasoning === undefined
							? {}
							: { thinking: streamOptions.reasoning as PluginModelReasoningLevel }),
					});
					if (resolved === undefined) {
						throw new Error(`AI provider ${providerId} adapter is unavailable`);
					}
					const collapsed = collapseSystemMessages(context);
					const messages: ModelMessage[] = [];
					const systemPrompts: string[] = [];
					for (const message of collapsed.messages) {
						if (message.role === "system") {
							const text = getSystemMessageText(message);
							if (text.trim().length > 0) systemPrompts.push(text);
						} else if (message.role === "user") {
							const text =
								typeof message.content === "string"
									? message.content
									: message.content
											.filter((part) => part.type === "text")
											.map((part) => part.text)
											.join("");
							messages.push({ content: text, role: "user" });
						} else if (message.role === "assistant") {
							const text = message.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("");
							messages.push({ content: text, role: "assistant" });
						}
					}
					const abortController = new AbortController();
					const onAbort = () => abortController.abort(streamOptions?.signal?.reason);
					if (streamOptions?.signal?.aborted === true) {
						abortController.abort(streamOptions.signal.reason);
					} else {
						streamOptions?.signal?.addEventListener("abort", onAbort, { once: true });
					}
					try {
						const result = await chat({
							abortController,
							adapter: resolved.adapter,
							messages,
							stream: false,
							...(systemPrompts.length > 0 ? { systemPrompts } : {}),
							threadId: randomUUID(),
						});
						const { completionTokens, promptTokens } = extractUsageTotals(result.chunks);
						const assistant: AssistantMessage = {
							api,
							content: [{ text: result.text, type: "text" }],
							model: model.id,
							provider: providerId,
							role: "assistant",
							stopReason: "stop",
							timestamp: Date.now(),
							usage: {
								cacheRead: 0,
								cacheWrite: 0,
								cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
								input: promptTokens,
								output: completionTokens,
								totalTokens: promptTokens + completionTokens,
							},
						};
						onMessage?.(assistant);
						output.push({
							partial: { ...assistant, content: [], stopReason: "pending" },
							type: "start",
						});
						output.push({
							content: result.text,
							contentIndex: 0,
							partial: assistant,
							type: "text_end",
						});
						output.push({ message: assistant, reason: "stop", type: "done" });
						output.end(assistant);
					} finally {
						streamOptions?.signal?.removeEventListener("abort", onAbort);
					}
				} catch (error) {
					const assistant: AssistantMessage = {
						api,
						content: [],
						errorMessage: error instanceof Error ? error.message : String(error),
						model: model.id,
						provider: providerId,
						role: "assistant",
						stopReason: "error",
						timestamp: Date.now(),
						usage: {
							cacheRead: 0,
							cacheWrite: 0,
							cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
							input: 0,
							output: 0,
							totalTokens: 0,
						},
					};
					output.push({ error: assistant, reason: "error", type: "error" });
					output.end(assistant);
				}
			})();
			return output;
		};
		const modelsList: Model<Api>[] = entry.enabledModels.map((model) => ({
			api,
			baseUrl,
			capabilities: [...aiProviderModelCapabilities(model)],
			contextWindow: model.contextWindow,
			cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
			id: model.id,
			input: model.supportsImage ? ["text", "image"] : ["text"],
			maxTokens: model.maxOutputTokens,
			name: model.name ?? model.id,
			provider: providerId,
			reasoning: model.supportsReasoning,
		}));
		const provider = createProvider({
			api: { stream, streamSimple: stream },
			auth: {
				apiKey: {
					name: `${entry.profile.kind} API key`,
					resolve: async () => ({ auth: { apiKey: entry.apiKey } }),
				},
			},
			id: providerId,
			models: modelsList,
		});
		const models = createModels();
		models.setProvider(provider);
		return {
			modelId: modelsList[0]!.id,
			models,
			providerId,
		};
	}

	async #requestSystemOneChoice(
		baseUrl: string,
		apiKey: string,
		headers: Readonly<Record<string, string>>,
		modelId: string,
		request: PluginDecisionChoiceRequest,
		options: Readonly<Record<string, string>>,
	): Promise<DecidedChoice | undefined> {
		const response = await this.#fetch(`${baseUrl}/systemone`, {
			body: JSON.stringify({
				model: modelId,
				questions: {
					routing: { criteria: options, instructions: request.instructions, type: "choice" },
				},
				state: request.context,
			}),
			headers: {
				...headers,
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			method: "POST",
			...(request.signal === undefined ? {} : { signal: request.signal }),
		});
		if (!response.ok) return undefined;
		const payload = (await response.json()) as {
			readonly answers?: {
				readonly routing?: {
					readonly choice?: unknown;
					readonly confidence?: unknown;
					readonly reason?: unknown;
				};
			};
		};
		const answer = payload.answers?.routing;
		const choice = typeof answer?.choice === "string" ? answer.choice : undefined;
		if (choice === undefined || !Object.hasOwn(options, choice)) return undefined;
		const confidence = clampConfidence(answer?.confidence);
		return {
			choice,
			...(confidence === undefined ? {} : { confidence }),
			...(typeof answer?.reason === "string" && answer.reason.length > 0
				? { reason: answer.reason }
				: {}),
		};
	}

	async #requestOpenAiChoice(
		baseUrl: string,
		apiKey: string,
		headers: Readonly<Record<string, string>>,
		modelId: string,
		request: PluginDecisionChoiceRequest,
		options: Readonly<Record<string, string>>,
	): Promise<DecidedChoice> {
		const optionKeys = Object.keys(options);
		const system = [
			"You are a routing classifier. Choose exactly one option and answer with JSON only.",
			`Options: ${optionKeys.map((key) => `${key} (${options[key]})`).join("; ")}.`,
			'Answer with {"choice":"<option key>","confidence":<0..1>,"reason":"<short reason>"}.',
		].join("\n");
		const response = await this.#fetch(`${baseUrl}/chat/completions`, {
			body: JSON.stringify({
				messages: [
					{ content: system, role: "system" },
					{ content: request.context, role: "user" },
				],
				model: modelId,
				...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
				response_format: { type: "json_object" },
				temperature: 0,
			}),
			headers: {
				...headers,
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			method: "POST",
			...(request.signal === undefined ? {} : { signal: request.signal }),
		});
		if (!response.ok) {
			throw new Error(`Decision request failed with ${response.status}`);
		}
		const payload = (await response.json()) as {
			readonly choices?: readonly { readonly message?: { readonly content?: string | null } }[];
		};
		const text = payload.choices?.[0]?.message?.content ?? "";
		const parsed = parseDecisionJson(text, optionKeys);
		if (parsed === undefined) {
			throw new Error("Decision model did not return a known option");
		}
		return parsed;
	}
}
