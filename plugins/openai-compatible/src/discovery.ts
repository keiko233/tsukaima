import type { PluginLogger } from "@tsukaima/sdk";
import {
	createOpenAiCompatibleModel,
	openAiCompatibleApiModeSchema,
	openAiCompatibleModelTypeSchema,
	openAiCompatibleReasoningLevelSchema,
	type OpenAiCompatibleModel,
	type OpenAiCompatibleModelType,
	type OpenAiCompatibleReasoningLevel,
} from "./config.ts";

export interface DiscoveryOptions {
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly fetch?: typeof fetch;
	readonly logger?: PluginLogger;
	/**
	 * Probe `/embeddings` for ids the model list does not publish. Gateways such as Magpie serve
	 * embedding models that never appear in `/models`, so a list-only catalog cannot offer the
	 * vector role at all. Opt-in because a probe is a real billed request, and an endpoint that
	 * answers `/embeddings` for any id would otherwise add models it cannot actually serve.
	 */
	readonly probeEmbeddings?: boolean;
	/** Ids to probe when `probeEmbeddings` is on; defaults to the common upstream names. */
	readonly embeddingCandidates?: readonly string[];
}

export interface DiscoveredModels {
	readonly models: readonly OpenAiCompatibleModel[];
}

/**
 * One upstream `/models` entry. The shape is intentionally wide: OpenAI, OpenRouter, and
 * Magpie-style gateways all describe the same model with different field names, and a new field
 * must never be a parse error.
 */
interface ModelRecord {
	readonly [key: string]: unknown;
}

interface ModelsResponse {
	readonly data?: readonly ModelRecord[];
	readonly models?: readonly ModelRecord[];
}

const REASONING_MODEL_PATTERN =
	/(?:^|[/_.-])(?:o[134](?:-|$)|reason|think|deepseek-r1|deepseek-v4|qwq|qwen[34]|magistral|magi|gemini-[34]|claude-(?:opus|sonnet|haiku)-[45]|gpt-[56](?:[.-]|$)|grok-[45])/iu;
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
	/(?:gemini-(?:[34]|pro|flash)|claude-(?:opus-|sonnet-|haiku-)?(?:3|4|5)|gpt-4o|gpt-4\.1|gpt-[56](?:[.-]|$)|qwen[34]?-?(?:vl|max)|internvl|pixtral)/iu;
const AUDIO_INPUT_PATTERN = /(?:^|[/_.-])(?:audio|omni|realtime|gpt-4o-audio|gemini-[34])/iu;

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

function parseReasoningLevels(
	record: ModelRecord,
): readonly OpenAiCompatibleReasoningLevel[] | undefined {
	const raw = [
		...stringArray(record.reasoning_levels),
		...stringArray(record.supported_reasoning_levels),
		...stringArray(record.reasoningLevels),
	];
	const parsed: OpenAiCompatibleReasoningLevel[] = [];
	const seen = new Set<OpenAiCompatibleReasoningLevel>();
	for (const entry of raw) {
		const result = openAiCompatibleReasoningLevelSchema.safeParse(entry.toLowerCase());
		if (!result.success || seen.has(result.data)) continue;
		seen.add(result.data);
		parsed.push(result.data);
	}
	return parsed.length > 0 ? parsed : undefined;
}

/** Upstream `reasoning.effort` value per thinking level, from a record or `reasoning_levels` map. */
function parseThinkingLevelMap(
	record: ModelRecord,
): OpenAiCompatibleModel["thinkingLevelMap"] | undefined {
	const map: Record<string, string | null> = {};
	const source = readRecord(record.thinkingLevelMap) ?? readRecord(record.thinking_level_map);
	if (source !== undefined) {
		for (const [key, value] of Object.entries(source)) {
			const level = openAiCompatibleReasoningLevelSchema.safeParse(key.toLowerCase());
			if (!level.success) continue;
			if (typeof value === "string" && value.trim().length > 0) map[level.data] = value.trim();
			else if (value === null) map[level.data] = null;
		}
	}
	const levelObjects = [
		...stringArray(record.reasoning_levels),
		...stringArray(record.supported_reasoning_levels),
	];
	for (const entry of levelObjects) {
		const levelRecord = readRecord(entry);
		if (levelRecord === undefined) continue;
		const id =
			readText(levelRecord.id) ?? readText(levelRecord.level) ?? readText(levelRecord.name);
		if (id === undefined) continue;
		const level = openAiCompatibleReasoningLevelSchema.safeParse(id.toLowerCase());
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
		// OpenRouter's `text+image->text` form: split on the arrow, then on `+`.
		const [upstream, downstream] = modality.split("->");
		const side = direction === "input" ? upstream : downstream;
		if (side !== undefined) values.push(...side.split("+"));
	}
	return new Set(
		values.map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0),
	);
}

function parseModelType(record: ModelRecord, id: string): OpenAiCompatibleModelType {
	const declared =
		readText(record.type) ?? readText(record.model_type) ?? readText(record.modelType);
	if (declared !== undefined) {
		const normalized = declared.toLowerCase();
		const parsed = openAiCompatibleModelTypeSchema.safeParse(normalized);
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
	if (EMBEDDING_MODEL_PATTERN.test(id)) return "embedding";
	if (CLASSIFIER_MODEL_PATTERN.test(id)) return "classifier";
	if (VIDEO_GENERATION_PATTERN.test(id)) return "video";
	if (IMAGE_GENERATION_PATTERN.test(id)) return "image";
	if (TRANSCRIBE_MODEL_PATTERN.test(id) || TTS_MODEL_PATTERN.test(id)) return "audio";
	return "chat";
}

/** True when the upstream list marks the model as free to call. */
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
	modelType: OpenAiCompatibleModelType,
): {
	readonly reasoningLevels?: readonly OpenAiCompatibleReasoningLevel[];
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
	// An explicit upstream boolean wins over id inference: a gateway that knows the model cannot
	// draw must not have a `dall-e`-shaped id talked into the image role.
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

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/u, "");
}

/**
 * Probes `/embeddings` for one id. A 2xx answer proves the endpoint serves the model even when
 * `/models` never listed it; anything else (404, 400, 5xx) simply means "not served here".
 */
async function probeEmbeddingModel(
	fetchImplementation: typeof fetch,
	baseUrl: string,
	apiKey: string,
	modelId: string,
): Promise<boolean> {
	try {
		const response = await fetchImplementation(`${baseUrl}/embeddings`, {
			body: JSON.stringify({ input: "probe", model: modelId }),
			headers: {
				accept: "application/json",
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
			},
			method: "POST",
		});
		if (!response.ok) return false;
		// A gateway may answer 200 with an error envelope, so require a real vector back.
		const payload = (await response.json().catch(() => undefined)) as
			| { readonly data?: readonly { readonly embedding?: unknown }[] }
			| undefined;
		const embedding = payload?.data?.[0]?.embedding;
		return Array.isArray(embedding) && embedding.length > 0;
	} catch {
		return false;
	}
}

function parseModel(record: ModelRecord): OpenAiCompatibleModel | undefined {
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
	const apiMode = openAiCompatibleApiModeSchema.safeParse(apiModeRaw?.toLowerCase()).success
		? (apiModeRaw?.toLowerCase() as OpenAiCompatibleModel["apiMode"])
		: undefined;
	const defaultReasoningLevel =
		reasoningLevels !== undefined && !reasoningLevels.includes("medium")
			? reasoningLevels[0]!
			: "medium";
	return createOpenAiCompatibleModel(id, {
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

export async function discoverOpenAiCompatibleModels(
	options: DiscoveryOptions,
): Promise<DiscoveredModels> {
	const startedAt = performance.now();
	const logger = options.logger;
	const fetchImplementation = options.fetch ?? fetch;
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	const logBaseUrl = { baseUrl };
	logger?.trace("Discovering OpenAI-compatible models", logBaseUrl);
	const response = await fetchImplementation(`${baseUrl}/models`, {
		headers: {
			accept: "application/json",
			authorization: `Bearer ${options.apiKey}`,
		},
		method: "GET",
	});
	if (!response.ok) {
		const detail = (await response.text().catch(() => "")).slice(0, 500);
		logger?.warn("OpenAI-compatible model discovery was rejected", {
			...logBaseUrl,
			detail: detail.length === 0 ? undefined : detail,
			durationMs: Math.round(performance.now() - startedAt),
			status: response.status,
		});
		throw new Error(
			`Model discovery failed (${response.status})${detail.length === 0 ? "" : `: ${detail}`}`,
		);
	}
	let payload: ModelsResponse;
	try {
		payload = (await response.json()) as ModelsResponse;
	} catch (error) {
		logger?.warn("OpenAI-compatible model discovery returned invalid JSON", {
			...logBaseUrl,
			durationMs: Math.round(performance.now() - startedAt),
			error,
			status: response.status,
		});
		throw new Error(
			`Model discovery returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	const records = Array.isArray(payload.data)
		? payload.data
		: Array.isArray(payload.models)
			? payload.models
			: [];
	const seen = new Set<string>();
	const models: OpenAiCompatibleModel[] = [];
	for (const record of records) {
		if (typeof record !== "object" || record === null) continue;
		const model = parseModel(record);
		if (model === undefined || seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	if (options.probeEmbeddings === true) {
		// Gateways that route by provider prefix (Magpie) only serve `<owner>/<id>`, so every bare
		// candidate is also tried under each owner the model list reported.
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
						options.apiKey,
						candidate,
					);
					return served ? candidate : undefined;
				}),
		);
		for (const candidate of probed) {
			if (candidate === undefined || seen.has(candidate)) continue;
			seen.add(candidate);
			models.push(
				createOpenAiCompatibleModel(candidate, {
					enabled: false,
					modelType: "embedding",
					supportsReasoning: false,
					supportsSidechat: false,
					supportsTools: false,
				}),
			);
		}
	}
	logger?.debug("OpenAI-compatible model discovery completed", {
		...logBaseUrl,
		discoveredCount: models.length,
		durationMs: Math.round(performance.now() - startedAt),
	});
	return { models };
}

export interface SyncOpenAiCompatibleModelsResult {
	readonly models: readonly OpenAiCompatibleModel[];
	readonly addedCount: number;
	readonly removedCount: number;
	readonly updatedCount: number;
}

/**
 * Runtime fields a user set by hand. Upstream refresh must never reset them, or discovering models
 * would silently undo an operator's temperature, timeout, or custom capability tag.
 */
const PRESERVED_RUNTIME_FIELDS = [
	"enabled",
	"temperature",
	"topP",
	"stop",
	"requestTimeoutMs",
	"capabilities",
	"supportsSidechat",
] as const satisfies readonly (keyof OpenAiCompatibleModel)[];

/** Upstream-derived fields that a refresh always overwrites with what the endpoint now reports. */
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
] as const satisfies readonly (keyof OpenAiCompatibleModel)[];

function upstreamFields(model: OpenAiCompatibleModel): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const field of REFRESHED_UPSTREAM_FIELDS) {
		const value = model[field];
		if (value === undefined) continue;
		fields[field] = Array.isArray(value) ? [...value] : value;
	}
	return fields;
}

function preservedFields(model: OpenAiCompatibleModel): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const field of PRESERVED_RUNTIME_FIELDS) {
		const value = model[field];
		if (value === undefined) continue;
		fields[field] = Array.isArray(value) ? [...value] : value;
	}
	return fields;
}

/**
 * Reconciles the saved catalog with the endpoint's current model list.
 *
 * The endpoint is authoritative: a model it no longer returns is removed, because keeping it would
 * leave a stale entry that fails every request. Models it still returns keep the user's runtime
 * edits and take the upstream capabilities, limits, and metadata.
 */
export function syncOpenAiCompatibleModels(
	existing: readonly OpenAiCompatibleModel[],
	discovered: readonly OpenAiCompatibleModel[],
): SyncOpenAiCompatibleModelsResult {
	const existingById = new Map(existing.map((model) => [model.id, model]));
	const discoveredIds = new Set(discovered.map((model) => model.id));
	const models: OpenAiCompatibleModel[] = [];
	let addedCount = 0;
	let updatedCount = 0;

	for (const upstream of discovered) {
		const previous = existingById.get(upstream.id);
		if (previous === undefined) {
			addedCount += 1;
			models.push(upstream);
			continue;
		}
		const next = createOpenAiCompatibleModel(upstream.id, {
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
