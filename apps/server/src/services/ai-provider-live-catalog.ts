import {
	type AiProviderModel,
	type AiProviderModelType,
	type AiProviderReasoningLevel,
} from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import {
	AUDIO_INPUT_PATTERN,
	createAiProviderModel,
	fetchDiscoveryJson,
	IMAGE_MODEL_PATTERN,
	type ModelRecord,
	parseModelType,
	positiveInteger,
	readBoolean,
	readText,
	REASONING_MODEL_PATTERN,
	stringSet,
	VIDEO_GENERATION_PATTERN,
	VISION_CAPABLE_FAMILIES,
} from "./ai-provider-discovery.ts";

export interface SyncAiProviderModelsResult {
	readonly addedCount: number;
	readonly models: readonly AiProviderModel[];
	readonly removedCount: number;
	readonly updatedCount: number;
}

export interface DiscoverGeminiModelsOptions {
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly fetch: typeof globalThis.fetch;
	readonly headers?: Readonly<Record<string, string>> | undefined;
	readonly logger?: Logger | undefined;
	readonly startedAt: number;
}

export interface DiscoverGeminiModelsResult {
	readonly models: readonly AiProviderModel[];
	readonly skippedCount: number;
}

function parseGeminiModel(record: ModelRecord): AiProviderModel | undefined {
	const rawName = readText(record.name) ?? readText(record.id);
	if (rawName === undefined) return undefined;
	const id = rawName.startsWith("models/") ? rawName.slice("models/".length) : rawName;
	if (id.length === 0) return undefined;
	const displayName = readText(record.displayName) ?? readText(record.display_name);
	const methods = stringSet(record.supportedGenerationMethods);
	let modelType: AiProviderModelType = parseModelType(record, id);
	if (methods.size > 0) {
		const canGenerateContent =
			methods.has("generatecontent") || methods.has("streamgeneratecontent");
		const canEmbed = methods.has("embedcontent") || methods.has("batchembedcontents");
		const canPredict = methods.has("predict") || methods.has("predictlongrunning");
		if (canEmbed && !canGenerateContent) modelType = "embedding";
		else if (canPredict && !canGenerateContent) {
			modelType = VIDEO_GENERATION_PATTERN.test(id) ? "video" : "image";
		} else if (canGenerateContent) {
			modelType = modelType === "embedding" ? "chat" : modelType;
		}
	}
	const isChat = modelType === "chat";
	const supportsReasoning =
		readBoolean(record.thinking) ??
		(isChat && (REASONING_MODEL_PATTERN.test(id) || /gemini-(?:2\.5|[34])/iu.test(id)));
	const supportsImage =
		isChat &&
		(IMAGE_MODEL_PATTERN.test(id) || VISION_CAPABLE_FAMILIES.test(id) || id.includes("gemini"));
	const supportsAudio = isChat && (id.includes("gemini") || AUDIO_INPUT_PATTERN.test(id));
	const supportsVideoInput = isChat && id.includes("gemini");
	return createAiProviderModel(id, {
		contextWindow:
			positiveInteger(record.inputTokenLimit, record.context_length, record.contextWindow) ??
			128_000,
		enabled: false,
		maxOutputTokens:
			positiveInteger(record.outputTokenLimit, record.max_output_tokens, record.maxOutputTokens) ??
			8_192,
		modelType,
		...(displayName === undefined ? {} : { name: displayName }),
		supportsAudio,
		supportsImage,
		supportsImageGeneration: modelType === "image",
		supportsReasoning,
		supportsSidechat: isChat,
		supportsTools: isChat,
		supportsVideoGeneration: modelType === "video",
		supportsVideoInput,
		vendor: "google",
	});
}

type LiveModelSeed = {
	readonly id: string;
	readonly reasoningLevels: readonly AiProviderReasoningLevel[];
	readonly defaultReasoningLevel: AiProviderReasoningLevel;
	readonly capabilities: readonly string[];
};

/**
 * Gemini Live models are not returned by `/v1beta/models`; seed them so routing can offer the
 * realtime co-pilot roles before an operator ever syncs the catalog.
 */
const GEMINI_LIVE_MODEL_SEEDS: readonly LiveModelSeed[] = [
	{
		id: "gemini-live-duplex-1",
		reasoningLevels: ["low", "medium", "high"],
		defaultReasoningLevel: "medium",
		capabilities: [MODEL_CAPABILITIES.liveInteractive, MODEL_CAPABILITIES.liveDuplex],
	},
	{
		id: "gemini-live-1",
		reasoningLevels: ["minimal", "low", "medium", "high"],
		defaultReasoningLevel: "low",
		capabilities: [MODEL_CAPABILITIES.liveInteractive],
	},
];

function seedGeminiLiveModels(models: AiProviderModel[]): void {
	for (const seed of GEMINI_LIVE_MODEL_SEEDS) {
		const overrides: Partial<AiProviderModel> = {
			capabilities: [...seed.capabilities],
			contextWindow: 64_000,
			defaultReasoningLevel: seed.defaultReasoningLevel,
			maxOutputTokens: 64_000,
			modelType: "audio",
			reasoningLevels: [...seed.reasoningLevels],
			supportsSidechat: false,
			supportsTranscribe: false,
			supportsTts: false,
			vendor: "google",
		};
		const index = models.findIndex((model) => model.id === seed.id);
		if (index >= 0) {
			const existing = models[index];
			if (existing !== undefined) {
				models[index] = createAiProviderModel(seed.id, { ...existing, ...overrides });
			}
		} else {
			models.push(createAiProviderModel(seed.id, overrides));
		}
	}
}

export async function discoverGeminiModels(
	options: DiscoverGeminiModelsOptions,
): Promise<DiscoverGeminiModelsResult> {
	const endpointBase =
		options.baseUrl.endsWith("/v1beta") || options.baseUrl.endsWith("/v1")
			? `${options.baseUrl}/models`
			: `${options.baseUrl}/v1beta/models`;
	const url = new URL(endpointBase);
	url.searchParams.set("key", options.apiKey);
	const payload = await fetchDiscoveryJson(
		options.fetch,
		url.toString(),
		{
			...options.headers,
			accept: "application/json",
		},
		options.logger,
		"gemini",
		options.startedAt,
	);
	const records = Array.isArray(payload.models)
		? payload.models
		: Array.isArray(payload.data)
			? payload.data
			: [];
	const seen = new Set<string>();
	const models: AiProviderModel[] = [];
	let skippedCount = 0;
	for (const record of records) {
		if (typeof record !== "object" || record === null) {
			skippedCount += 1;
			continue;
		}
		const model = parseGeminiModel(record);
		if (model === undefined) {
			skippedCount += 1;
			continue;
		}
		if (seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	seedGeminiLiveModels(models);
	return { models, skippedCount };
}

const PRESERVED_RUNTIME_FIELDS = [
	"enabled",
	"temperature",
	"topP",
	"stop",
	"requestTimeoutMs",
	"capabilities",
	"supportsSidechat",
] as const satisfies readonly (keyof AiProviderModel)[];

const REFRESHED_UPSTREAM_FIELDS = [
	"apiMode",
	"contextWindow",
	"defaultReasoningLevel",
	"maxOutputTokens",
	"modelType",
	"name",
	"reasoningLevels",
	"supportsAudio",
	"supportsAudioOutput",
	"supportsImage",
	"supportsImageGeneration",
	"supportsReasoning",
	"supportsTools",
	"supportsTranscribe",
	"supportsTts",
	"supportsVideoGeneration",
	"supportsVideoInput",
	"thinkingLevelMap",
	"vendor",
	"free",
] as const satisfies readonly (keyof AiProviderModel)[];

function upstreamFields(model: AiProviderModel): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const field of REFRESHED_UPSTREAM_FIELDS) {
		const value = model[field];
		if (value === undefined) continue;
		fields[field] = Array.isArray(value) ? [...value] : value;
	}
	return fields;
}

function preservedFields(model: AiProviderModel): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const field of PRESERVED_RUNTIME_FIELDS) {
		const value = model[field];
		if (value === undefined) continue;
		fields[field] = Array.isArray(value) ? [...value] : value;
	}
	return fields;
}

/**
 * Reconciles a saved catalog with newly discovered models while preserving operator runtime tweaks.
 */
export function syncAiProviderModels(
	existing: readonly AiProviderModel[],
	discovered: readonly AiProviderModel[],
): SyncAiProviderModelsResult {
	const existingById = new Map(existing.map((model) => [model.id, model]));
	const discoveredIds = new Set(discovered.map((model) => model.id));
	const models: AiProviderModel[] = [];
	let addedCount = 0;
	let updatedCount = 0;

	for (const upstream of discovered) {
		const previous = existingById.get(upstream.id);
		if (previous === undefined) {
			addedCount += 1;
			models.push(upstream);
			continue;
		}
		const next = createAiProviderModel(upstream.id, {
			...upstreamFields(upstream),
			...preservedFields(previous),
		});
		if (JSON.stringify(next) !== JSON.stringify(previous)) updatedCount += 1;
		models.push(next);
	}

	let removedCount = 0;
	for (const model of existing) {
		if (!discoveredIds.has(model.id)) removedCount += 1;
	}

	return { addedCount, models, removedCount, updatedCount };
}
