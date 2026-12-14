import {
	speechAutoReplyModeSchema,
	speechDriverKindSchema,
	speechOutputFormatSchema,
	type SpeechAutoReplyMode,
	type SpeechDriverKind,
	type SpeechOutputFormat,
} from "@tsukaima/contracts";
import { z } from "zod";

export const HOST_MODELS_BACKEND_ID = "host-models";

export const speechBackendConfigSchema = z
	.object({
		apiKey: z.string().trim().max(500).optional(),
		baseUrl: z.string().trim().max(500).optional(),
		defaultModel: z.string().trim().max(200).optional(),
		defaultVoice: z.string().trim().max(200).optional(),
		dialect: z.enum(["standard", "siliconflow"]).optional(),
		driver: speechDriverKindSchema,
		enabled: z.boolean().default(true),
		endpointPath: z.string().trim().max(200).optional(),
		fishModel: z.enum(["s3-pro", "s2-pro"]).optional(),
		format: speechOutputFormatSchema.optional(),
		id: z.string().trim().min(1).max(120),
		name: z.string().trim().min(1).max(120),
		sharedRefMode: z.enum(["ingress-url", "local-stage", "inline"]).optional(),
		timeoutMs: z.number().int().min(1_000).max(180_000).default(45_000),
	})
	.strict();

export type SpeechBackendConfig = z.infer<typeof speechBackendConfigSchema>;

export interface SpeechBackendPublicSummary {
	readonly baseUrl?: string | undefined;
	readonly defaultModel?: string | undefined;
	readonly defaultVoice?: string | undefined;
	readonly dialect?: "standard" | "siliconflow" | undefined;
	readonly driver: SpeechDriverKind;
	readonly enabled: boolean;
	readonly fishModel?: "s3-pro" | "s2-pro" | undefined;
	readonly hasApiKey: boolean;
	readonly id: string;
	readonly name: string;
	readonly sharedRefMode?: "ingress-url" | "local-stage" | "inline" | undefined;
	readonly timeoutMs: number;
}

export interface SpeechGenerationConfig {
	readonly autoReplyMode: SpeechAutoReplyMode;
	readonly backends: readonly SpeechBackendConfig[];
	readonly defaultBackendId: string;
	readonly defaultFormat: SpeechOutputFormat;
	readonly defaultVoiceProfileId: string;
	readonly enabled: boolean;
	readonly fishAudioApiKey: string;
	readonly maxAutoReplyChars: number;
	readonly maxToolChars: number;
	readonly openaiSpeechApiKey: string;
	readonly refUrlTtlSeconds: number;
}

export const BUILTIN_HOST_MODELS_BACKEND: SpeechBackendConfig = {
	driver: "model-registry",
	enabled: true,
	id: HOST_MODELS_BACKEND_ID,
	name: "Tsukaima Routed TTS Models",
	timeoutMs: 45_000,
};

function parseBackendsJson(raw: unknown): SpeechBackendConfig[] {
	if (Array.isArray(raw)) {
		return raw.flatMap((entry) => {
			const parsed = speechBackendConfigSchema.safeParse(entry);
			return parsed.success ? [parsed.data] : [];
		});
	}
	if (typeof raw !== "string" || raw.trim().length === 0) return [];
	try {
		const decoded: unknown = JSON.parse(raw);
		if (!Array.isArray(decoded)) return [];
		return decoded.flatMap((entry) => {
			const parsed = speechBackendConfigSchema.safeParse(entry);
			return parsed.success ? [parsed.data] : [];
		});
	} catch {
		return [];
	}
}

export function parseSpeechGenerationConfig(raw: unknown): SpeechGenerationConfig {
	const record =
		typeof raw === "object" && raw !== null && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const enabled = typeof record.enabled === "boolean" ? record.enabled : true;
	const autoModeParsed = speechAutoReplyModeSchema.safeParse(record.autoReplyMode);
	const autoReplyMode: SpeechAutoReplyMode = autoModeParsed.success ? autoModeParsed.data : "off";
	const formatParsed = speechOutputFormatSchema.safeParse(record.defaultFormat);
	const defaultFormat: SpeechOutputFormat = formatParsed.success ? formatParsed.data : "mp3";
	const defaultVoiceProfileId =
		typeof record.defaultVoiceProfileId === "string" ? record.defaultVoiceProfileId.trim() : "";
	const defaultBackendId =
		typeof record.defaultBackendId === "string" && record.defaultBackendId.trim().length > 0
			? record.defaultBackendId.trim()
			: HOST_MODELS_BACKEND_ID;
	const maxAutoReplyChars =
		typeof record.maxAutoReplyChars === "number" && Number.isFinite(record.maxAutoReplyChars)
			? Math.min(2_500, Math.max(40, Math.trunc(record.maxAutoReplyChars)))
			: 600;
	const maxToolChars =
		typeof record.maxToolChars === "number" && Number.isFinite(record.maxToolChars)
			? Math.min(10_000, Math.max(100, Math.trunc(record.maxToolChars)))
			: 2_500;
	const refUrlTtlSeconds =
		typeof record.refUrlTtlSeconds === "number" && Number.isFinite(record.refUrlTtlSeconds)
			? Math.min(300, Math.max(5, Math.trunc(record.refUrlTtlSeconds)))
			: 30;
	const fishAudioApiKey =
		typeof record.fishAudioApiKey === "string" ? record.fishAudioApiKey.trim() : "";
	const openaiSpeechApiKey =
		typeof record.openaiSpeechApiKey === "string" ? record.openaiSpeechApiKey.trim() : "";

	const customBackends = parseBackendsJson(record.backends ?? record.backendsJson);
	const hasHostOverride = customBackends.some((backend) => backend.id === HOST_MODELS_BACKEND_ID);
	const backends = hasHostOverride
		? customBackends
		: [BUILTIN_HOST_MODELS_BACKEND, ...customBackends];

	return {
		autoReplyMode,
		backends,
		defaultBackendId,
		defaultFormat,
		defaultVoiceProfileId,
		enabled,
		fishAudioApiKey,
		maxAutoReplyChars,
		maxToolChars,
		openaiSpeechApiKey,
		refUrlTtlSeconds,
	};
}

export function toPublicSpeechBackend(
	backend: SpeechBackendConfig,
	config: SpeechGenerationConfig,
): SpeechBackendPublicSummary {
	const hasKey =
		(backend.apiKey !== undefined && backend.apiKey.trim().length > 0) ||
		(backend.driver === "fish-audio" && config.fishAudioApiKey.length > 0) ||
		(backend.driver === "openai-compatible" && config.openaiSpeechApiKey.length > 0);
	return {
		...(backend.baseUrl === undefined ? {} : { baseUrl: backend.baseUrl }),
		...(backend.defaultModel === undefined ? {} : { defaultModel: backend.defaultModel }),
		...(backend.defaultVoice === undefined ? {} : { defaultVoice: backend.defaultVoice }),
		...(backend.dialect === undefined ? {} : { dialect: backend.dialect }),
		driver: backend.driver,
		enabled: backend.enabled,
		...(backend.fishModel === undefined ? {} : { fishModel: backend.fishModel }),
		hasApiKey: hasKey,
		id: backend.id,
		name: backend.name,
		...(backend.sharedRefMode === undefined ? {} : { sharedRefMode: backend.sharedRefMode }),
		timeoutMs: backend.timeoutMs,
	};
}
