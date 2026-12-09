import {
	aiProviderApiModeSchema,
	aiProviderModelSchema,
	aiProviderModelTypeSchema,
	aiProviderReasoningLevelSchema,
	type AiProviderDiscoverOutput,
	type AiProviderKind,
	type AiProviderModel,
	type AiProviderModelType,
	type AiProviderReasoningLevel,
} from "@tsukaima/contracts";
import type { Logger } from "../logging.ts";

export const DEFAULT_PROVIDER_BASE_URLS: Readonly<
	Record<Exclude<AiProviderKind, "openai-compatible">, string>
> = {
	anthropic: "https://api.anthropic.com",
	gemini: "https://generativelanguage.googleapis.com",
	openai: "https://api.openai.com/v1",
};

export interface AiProviderDiscoveryOptions {
	readonly apiKey: string;
	readonly baseUrl?: string | undefined;
	readonly embeddingCandidates?: readonly string[] | undefined;
	readonly fetch?: typeof globalThis.fetch | undefined;
	readonly headers?: Readonly<Record<string, string>> | undefined;
	readonly kind: AiProviderKind;
	readonly logger?: Logger | undefined;
	readonly probeEmbeddings?: boolean | undefined;
}

export interface SyncAiProviderModelsResult {
	readonly addedCount: number;
	readonly models: readonly AiProviderModel[];
	readonly removedCount: number;
	readonly updatedCount: number;
}

interface ModelRecord {
	readonly [key: string]: unknown;
}

interface ModelsResponse {
	readonly data?: readonly ModelRecord[];
	readonly first_id?: string;
	readonly has_more?: boolean;
	readonly last_id?: string;
	readonly models?: readonly ModelRecord[];
}

const REASONING_MODEL_PATTERN =
	/(?:^|[/_.-])(?:o[134](?:-|$)|reason|think|deepseek-r1|deepseek-v4|qwq|qwen[34]|magistral|magi|gemini-(?:2\.5|[34])|claude-(?:opus|sonnet|haiku)-[45]|claude-3-7|gpt-[56](?:[.-]|$)|grok-[45])/iu;
const IMAGE_MODEL_PATTERN =
	/(?:vision|llava|pixtral|gemma3|qwen(?:2\.5|3|4)?-vl|vl-|gpt-4o|gpt-4\.1|gemini|claude-(?:opus-|sonnet-|haiku-)?(?:3|4|5)|glm-4(?:\.\d+)?v|internvl)/iu;
const EMBEDDING_MODEL_PATTERN = /(?:^|[/_.-])(?:embed(?:ding)?|bge-|e5-|gte-|text-embedding)/iu;
const TTS_MODEL_PATTERN = /(?:^|[/_.-])(?:tts|speech-|voice|audio-speech|cosyvoice|chattts)/iu;
const TRANSCRIBE_MODEL_PATTERN = /(?:^|[/_.-])(?:whisper|transcribe|asr|speech-to-text|stt)/iu;
const IMAGE_GENERATION_PATTERN =
	/(?:^|[/_.-])(?:dall-?e|gpt-image|imagen|flux|stable-diffusion|sdxl|kolors|seedream|midjourney|qwen-image|hunyuan-image)/iu;
const VIDEO_GENERATION_PATTERN =
	/(?:^|[/_.-])(?:kling|veo|sora|hailuo|minimax-video|video-|hunyuan-video|wan-?(?:2)?|seedance|runway|luma)/iu;
const CLASSIFIER_MODEL_PATTERN =
	/(?:^|[/_.-])(?:decision|classifier|classify|system-?one|jev-|router|moderation|guard)/iu;
const VISION_CAPABLE_FAMILIES =
	/(?:gemini-(?:[234]|pro|flash)|claude-(?:opus-|sonnet-|haiku-)?(?:3|4|5)|gpt-4o|gpt-4\.1|gpt-[56](?:[.-]|$)|qwen[34]?-?(?:vl|max)|internvl|pixtral)/iu;
const AUDIO_INPUT_PATTERN = /(?:^|[/_.-])(?:audio|omni|realtime|gpt-4o-audio|gemini-[234])/iu;

/**
 * Embedding ids worth probing on endpoints whose `/models` omits them. The probe is a real
 * one-token request, so a miss costs one cheap call and never breaks discovery.
 */
export const DEFAULT_EMBEDDING_CANDIDATES = [
	"gemini-embedding-001",
	"text-embedding-3-small",
	"text-embedding-3-large",
	"text-embedding-ada-002",
] as const;

export function createAiProviderModel(
	id: string,
	overrides: Partial<AiProviderModel> = {},
): AiProviderModel {
	return aiProviderModelSchema.parse({ id, ...overrides });
}

function positiveInteger(...values: readonly unknown[]): number | undefined {
	for (const value of values) {
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return undefined;
}

function stringArray(value: unknown): readonly string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}

function stringSet(values: unknown): ReadonlySet<string> {
	return new Set(stringArray(values).map((value) => value.toLowerCase()));
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function readText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/u, "");
}

function parseReasoningLevels(
	record: ModelRecord,
): readonly AiProviderReasoningLevel[] | undefined {
	const raw = [
		...stringArray(record.reasoning_levels),
		...stringArray(record.supported_reasoning_levels),
		...stringArray(record.reasoningLevels),
	];
	const parsed: AiProviderReasoningLevel[] = [];
	const seen = new Set<AiProviderReasoningLevel>();
	for (const entry of raw) {
		const result = aiProviderReasoningLevelSchema.safeParse(entry.toLowerCase());
		if (!result.success || seen.has(result.data)) continue;
		seen.add(result.data);
		parsed.push(result.data);
	}
	return parsed.length > 0 ? parsed : undefined;
}

function parseThinkingLevelMap(
	record: ModelRecord,
): AiProviderModel["thinkingLevelMap"] | undefined {
	const map: Record<string, string | null> = {};
	const source = readRecord(record.thinkingLevelMap) ?? readRecord(record.thinking_level_map);
	if (source !== undefined) {
		for (const [key, value] of Object.entries(source)) {
			const level = aiProviderReasoningLevelSchema.safeParse(key.toLowerCase());
			if (!level.success) continue;
			if (typeof value === "string" && value.trim().length > 0) map[level.data] = value.trim();
			else if (value === null) map[level.data] = null;
		}
	}
	const levelObjects = [
		...(Array.isArray(record.reasoning_levels) ? record.reasoning_levels : []),
		...(Array.isArray(record.supported_reasoning_levels) ? record.supported_reasoning_levels : []),
	];
	for (const entry of levelObjects) {
		const levelRecord = readRecord(entry);
		if (levelRecord === undefined) continue;
		const id =
			readText(levelRecord.id) ?? readText(levelRecord.level) ?? readText(levelRecord.name);
		if (id === undefined) continue;
		const level = aiProviderReasoningLevelSchema.safeParse(id.toLowerCase());
		if (!level.success) continue;
		const effort = readText(levelRecord.effort) ?? readText(levelRecord.value);
		if (effort !== undefined) map[level.data] = effort;
	}
	return Object.keys(map).length > 0 ? map : undefined;
}

function collectModalities(
	record: ModelRecord,
	direction: "input" | "output",
): ReadonlySet<string> {
	const architecture = readRecord(record.architecture);
	const modalities = readRecord(record.modalities);
	const values = [
		...stringArray(record[`${direction}_modalities`]),
		...stringArray(record[direction]),
		...stringArray(architecture?.[`${direction}_modalities`]),
		...stringArray(modalities?.[direction]),
	];
	const modality = readText(architecture?.modality);
	if (modality !== undefined) {
		const [upstream, downstream] = modality.split("->");
		const side = direction === "input" ? upstream : downstream;
		if (side !== undefined) values.push(...side.split("+"));
	}
	return new Set(
		values.map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0),
	);
}

function parseModelType(record: ModelRecord, id: string): AiProviderModelType {
	const declared =
		readText(record.type) ?? readText(record.model_type) ?? readText(record.modelType);
	if (declared !== undefined) {
		const normalized = declared.toLowerCase();
		if (normalized !== "model") {
			const parsed = aiProviderModelTypeSchema.safeParse(normalized);
			if (parsed.success) return parsed.data;
			if (normalized === "text" || normalized === "llm" || normalized === "language") return "chat";
			if (normalized.includes("embed")) return "embedding";
			if (normalized.includes("classif") || normalized.includes("decision")) return "classifier";
			if (normalized.includes("video")) return "video";
			if (normalized.includes("image")) return "image";
			if (
				normalized.includes("audio") ||
				normalized.includes("speech") ||
				normalized.includes("tts")
			) {
				return "audio";
			}
		}
	}
	if (EMBEDDING_MODEL_PATTERN.test(id)) return "embedding";
	if (CLASSIFIER_MODEL_PATTERN.test(id)) return "classifier";
	if (VIDEO_GENERATION_PATTERN.test(id)) return "video";
	if (IMAGE_GENERATION_PATTERN.test(id)) return "image";
	if (TRANSCRIBE_MODEL_PATTERN.test(id) || TTS_MODEL_PATTERN.test(id)) return "audio";
	return "chat";
}

function parseFree(record: ModelRecord): boolean | undefined {
	const declared = readBoolean(record.free) ?? readBoolean(record.is_free);
	if (declared !== undefined) return declared;
	const pricing = readRecord(record.pricing);
	if (pricing === undefined) return undefined;
	const rates = ["prompt", "completion", "input", "output", "request"].map((key) => pricing[key]);
	const numeric = rates.filter((rate): rate is number => typeof rate === "number");
	if (numeric.length === 0) {
		const text = rates.filter((rate): rate is string => typeof rate === "string");
		return text.length > 0 ? text.every((rate) => Number(rate) === 0) : undefined;
	}
	return numeric.every((rate) => rate === 0);
}

function inferCapabilities(
	record: ModelRecord,
	id: string,
	modelType: AiProviderModelType,
): {
	readonly reasoningLevels?: readonly AiProviderReasoningLevel[];
	readonly supportsAudio: boolean;
	readonly supportsAudioOutput: boolean;
	readonly supportsImage: boolean;
	readonly supportsImageGeneration: boolean;
	readonly supportsReasoning: boolean;
	readonly supportsTools: boolean;
	readonly supportsTranscribe: boolean;
	readonly supportsTts: boolean;
	readonly supportsVideoGeneration: boolean;
	readonly supportsVideoInput: boolean;
} {
	const supported = stringSet(record.supported_parameters);
	const input = collectModalities(record, "input");
	const output = collectModalities(record, "output");
	const reasoningLevels = parseReasoningLevels(record);
	const supportsReasoning =
		readBoolean(record.reasoning) ??
		(reasoningLevels !== undefined ||
			REASONING_MODEL_PATTERN.test(id) ||
			[...supported].some(
				(parameter) =>
					parameter.includes("reasoning") ||
					parameter === "thinking" ||
					parameter === "include_reasoning",
			));
	const supportsImage =
		modelType === "chat" &&
		(input.has("image") || IMAGE_MODEL_PATTERN.test(id) || VISION_CAPABLE_FAMILIES.test(id));
	const supportsVideoInput = input.has("video");
	const supportsAudio =
		modelType === "chat" && (input.has("audio") || AUDIO_INPUT_PATTERN.test(id));
	const supportsImageGeneration =
		readBoolean(record.supports_image_generation) ??
		readBoolean(record.image_generation) ??
		(modelType === "image" || (modelType === "chat" && IMAGE_GENERATION_PATTERN.test(id)));
	const supportsVideoGeneration =
		readBoolean(record.supports_video_generation) ??
		readBoolean(record.video_generation) ??
		(modelType === "video" || (modelType === "chat" && VIDEO_GENERATION_PATTERN.test(id)));
	const supportsTts =
		readBoolean(record.supports_tts) ??
		readBoolean(record.tts) ??
		(output.has("audio") || TTS_MODEL_PATTERN.test(id));
	const supportsTranscribe =
		readBoolean(record.supports_transcribe) ??
		readBoolean(record.transcribe) ??
		(TRANSCRIBE_MODEL_PATTERN.test(id) || modelType === "audio");
	const supportsAudioOutput = readBoolean(record.supports_audio_output) ?? output.has("audio");
	const supportsTools =
		modelType !== "chat"
			? false
			: (readBoolean(record.tool_call) ??
				(supported.size === 0 ||
					[...supported].some(
						(parameter) =>
							parameter === "tools" ||
							parameter === "tool_choice" ||
							parameter === "function_calling",
					)));
	return {
		...(reasoningLevels === undefined ? {} : { reasoningLevels }),
		supportsAudio,
		supportsAudioOutput,
		supportsImage,
		supportsImageGeneration,
		supportsReasoning,
		supportsTools,
		supportsTranscribe,
		supportsTts,
		supportsVideoGeneration,
		supportsVideoInput,
	};
}

function parseOpenAiModel(record: ModelRecord): AiProviderModel | undefined {
	const id = readText(record.id) ?? readText(record.model) ?? readText(record.name);
	if (id === undefined) return undefined;
	const modelType = parseModelType(record, id);
	const { reasoningLevels, ...inferred } = inferCapabilities(record, id, modelType);
	const displayName = readText(record.name) ?? readText(record.display_name);
	const vendor =
		readText(record.owned_by) ?? readText(record.vendor) ?? readText(record.organization);
	const free = parseFree(record);
	const thinkingLevelMap = parseThinkingLevelMap(record);
	const apiModeRaw = readText(record.api) ?? readText(record.api_mode) ?? readText(record.apiMode);
	const apiMode = aiProviderApiModeSchema.safeParse(apiModeRaw?.toLowerCase()).success
		? (apiModeRaw?.toLowerCase() as AiProviderModel["apiMode"])
		: undefined;
	const defaultReasoningLevel =
		reasoningLevels !== undefined && !reasoningLevels.includes("medium")
			? reasoningLevels[0]!
			: "medium";
	return createAiProviderModel(id, {
		apiMode: apiMode ?? "inherit",
		contextWindow:
			positiveInteger(
				record.context_length,
				record.context_window,
				record.contextWindow,
				record.max_context_tokens,
				readRecord(record.top_provider)?.context_length,
			) ?? 128_000,
		defaultReasoningLevel,
		enabled: false,
		maxOutputTokens:
			positiveInteger(
				record.max_completion_tokens,
				record.max_output_tokens,
				record.maxTokens,
				readRecord(record.top_provider)?.max_completion_tokens,
			) ?? 4_096,
		modelType,
		...(displayName === undefined ? {} : { name: displayName }),
		...(vendor === undefined ? {} : { vendor }),
		...(free === undefined ? {} : { free }),
		...(reasoningLevels === undefined ? {} : { reasoningLevels: [...reasoningLevels] }),
		...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
		...inferred,
	});
}

function parseAnthropicModel(record: ModelRecord): AiProviderModel | undefined {
	const id = readText(record.id) ?? readText(record.model);
	if (id === undefined) return undefined;
	const displayName = readText(record.display_name) ?? readText(record.name);
	const supportsReasoning =
		REASONING_MODEL_PATTERN.test(id) || /claude-(?:3-7|sonnet-4|opus-4|haiku-4|4|5)/iu.test(id);
	return createAiProviderModel(id, {
		contextWindow:
			positiveInteger(record.context_window, record.max_input_tokens, record.inputTokenLimit) ??
			200_000,
		enabled: false,
		maxOutputTokens:
			positiveInteger(record.max_tokens, record.max_output_tokens, record.outputTokenLimit) ??
			8_192,
		modelType: "chat",
		...(displayName === undefined ? {} : { name: displayName }),
		supportsImage: true,
		supportsReasoning,
		supportsTools: true,
		vendor: "anthropic",
	});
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

async function probeEmbeddingModel(
	fetchImplementation: typeof globalThis.fetch,
	baseUrl: string,
	apiKey: string,
	headers: Readonly<Record<string, string>> | undefined,
	modelId: string,
): Promise<boolean> {
	try {
		const response = await fetchImplementation(`${baseUrl}/embeddings`, {
			body: JSON.stringify({ input: "probe", model: modelId }),
			headers: {
				...headers,
				accept: "application/json",
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			method: "POST",
		});
		if (!response.ok) return false;
		const payload = (await response.json().catch(() => undefined)) as
			| { readonly data?: readonly { readonly embedding?: unknown }[] }
			| undefined;
		const embedding = payload?.data?.[0]?.embedding;
		return Array.isArray(embedding) && embedding.length > 0;
	} catch {
		return false;
	}
}

async function fetchDiscoveryJson(
	fetchImplementation: typeof globalThis.fetch,
	url: string,
	headers: Readonly<Record<string, string>>,
	logger: Logger | undefined,
	kind: AiProviderKind,
	startedAt: number,
): Promise<ModelsResponse> {
	const response = await fetchImplementation(url, {
		headers,
		method: "GET",
	});
	if (!response.ok) {
		const detail = (await response.text().catch(() => "")).slice(0, 500);
		logger?.warn("AI provider model discovery was rejected", {
			detail: detail.length === 0 ? undefined : detail,
			durationMs: Math.round(performance.now() - startedAt),
			kind,
			status: response.status,
		});
		throw new Error(
			`Model discovery failed (${response.status})${detail.length === 0 ? "" : `: ${detail}`}`,
		);
	}
	try {
		return (await response.json()) as ModelsResponse;
	} catch (error) {
		logger?.warn("AI provider model discovery returned invalid JSON", {
			durationMs: Math.round(performance.now() - startedAt),
			error,
			kind,
			status: response.status,
		});
		throw new Error(
			`Model discovery returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

export async function discoverAiProviderModels(
	options: AiProviderDiscoveryOptions,
): Promise<AiProviderDiscoverOutput> {
	const startedAt = performance.now();
	const logger = options.logger;
	const fetchImplementation = options.fetch ?? fetch;
	const rawBaseUrl =
		options.baseUrl ??
		(options.kind === "openai-compatible" ? "" : DEFAULT_PROVIDER_BASE_URLS[options.kind]);
	const baseUrl = normalizeBaseUrl(rawBaseUrl);
	if (baseUrl.length === 0) {
		throw new Error("Base URL is required for openai-compatible model discovery");
	}
	const apiKey = options.apiKey.trim();
	if (apiKey.length === 0) {
		throw new Error("API key is required before discovering models");
	}

	logger?.trace("Discovering AI provider models", { baseUrl, kind: options.kind });

	const seen = new Set<string>();
	const models: AiProviderModel[] = [];
	const warnings: string[] = [];
	let skippedCount = 0;

	if (options.kind === "anthropic") {
		const endpointBase = baseUrl.endsWith("/v1") ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
		let afterId: string | undefined;
		for (let page = 0; page < 10; page += 1) {
			const url =
				afterId === undefined
					? endpointBase
					: `${endpointBase}?after_id=${encodeURIComponent(afterId)}`;
			const payload = await fetchDiscoveryJson(
				fetchImplementation,
				url,
				{
					...options.headers,
					accept: "application/json",
					"anthropic-version": "2023-06-01",
					"x-api-key": apiKey,
				},
				logger,
				options.kind,
				startedAt,
			);
			const records = Array.isArray(payload.data) ? payload.data : [];
			for (const record of records) {
				if (typeof record !== "object" || record === null) {
					skippedCount += 1;
					continue;
				}
				const model = parseAnthropicModel(record);
				if (model === undefined) {
					skippedCount += 1;
					continue;
				}
				if (seen.has(model.id)) continue;
				seen.add(model.id);
				models.push(model);
			}
			if (
				payload.has_more !== true ||
				typeof payload.last_id !== "string" ||
				payload.last_id.length === 0
			) {
				break;
			}
			afterId = payload.last_id;
		}
	} else if (options.kind === "gemini") {
		const endpointBase =
			baseUrl.endsWith("/v1beta") || baseUrl.endsWith("/v1")
				? `${baseUrl}/models`
				: `${baseUrl}/v1beta/models`;
		const url = new URL(endpointBase);
		url.searchParams.set("key", apiKey);
		const payload = await fetchDiscoveryJson(
			fetchImplementation,
			url.toString(),
			{
				...options.headers,
				accept: "application/json",
			},
			logger,
			options.kind,
			startedAt,
		);
		const records = Array.isArray(payload.models)
			? payload.models
			: Array.isArray(payload.data)
				? payload.data
				: [];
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
	} else {
		const modelsUrl = new URL(`${baseUrl}/models`);
		if (options.kind === "openai-compatible") {
			// Magpie and similar routers hide embedding/media models unless every kind is requested.
			modelsUrl.searchParams.set("kind", "all");
		}
		const payload = await fetchDiscoveryJson(
			fetchImplementation,
			modelsUrl.toString(),
			{
				...options.headers,
				accept: "application/json",
				authorization: `Bearer ${apiKey}`,
			},
			logger,
			options.kind,
			startedAt,
		);
		const records = Array.isArray(payload.data)
			? payload.data
			: Array.isArray(payload.models)
				? payload.models
				: [];
		for (const record of records) {
			if (typeof record !== "object" || record === null) {
				skippedCount += 1;
				continue;
			}
			const model = parseOpenAiModel(record);
			if (model === undefined) {
				skippedCount += 1;
				continue;
			}
			if (seen.has(model.id)) continue;
			seen.add(model.id);
			models.push(model);
		}
		if (options.probeEmbeddings === true) {
			const owners = [
				...new Set(
					models
						.map((model) => model.vendor)
						.filter((vendor): vendor is string => vendor !== undefined && vendor.length > 0),
				),
			];
			const baseCandidates = options.embeddingCandidates ?? DEFAULT_EMBEDDING_CANDIDATES;
			const candidates = [
				...baseCandidates,
				...owners.flatMap((owner) => baseCandidates.map((candidate) => `${owner}/${candidate}`)),
			];
			const probed = await Promise.all(
				candidates
					.filter((candidate) => !seen.has(candidate))
					.map(async (candidate) => {
						const served = await probeEmbeddingModel(
							fetchImplementation,
							baseUrl,
							apiKey,
							options.headers,
							candidate,
						);
						return served ? candidate : undefined;
					}),
			);
			for (const candidate of probed) {
				if (candidate === undefined || seen.has(candidate)) continue;
				seen.add(candidate);
				models.push(
					createAiProviderModel(candidate, {
						enabled: false,
						modelType: "embedding",
						supportsReasoning: false,
						supportsSidechat: false,
						supportsTools: false,
					}),
				);
			}
		}
	}

	logger?.debug("AI provider model discovery completed", {
		baseUrl,
		discoveredCount: models.length,
		durationMs: Math.round(performance.now() - startedAt),
		kind: options.kind,
		skippedCount,
	});
	return { models, skippedCount, warnings };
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
