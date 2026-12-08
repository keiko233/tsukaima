import { isPlainObject } from "es-toolkit";

/** Modalities this plugin can delegate to a capable model. */
export const MEDIA_MODALITIES = ["video", "audio", "image"] as const;

export type MediaModality = (typeof MEDIA_MODALITIES)[number];

/** When the tool is advertised for one modality. */
export const MEDIA_ACTIVATIONS = ["when_unsupported", "always"] as const;

export type MediaActivation = (typeof MEDIA_ACTIVATIONS)[number];

export const DEFAULT_TOOL_DESCRIPTION =
	"Analyze a video, audio clip, or image that this conversation's model cannot read directly. Pass the mediaId from the message text (for example `[video mediaId=…]`).";

export const DEFAULT_PROMPT_CONSTRAINTS =
	"Describe only what the media actually shows or says. Be concise and factual, and state plainly when something cannot be determined instead of guessing.";

export const DEFAULT_MAX_VIDEO_FRAMES = 4;
export const MIN_MAX_VIDEO_FRAMES = 1;
export const MAX_MAX_VIDEO_FRAMES = 16;

/** Bytes one analysis may read from the media store. */
export const MAX_MEDIA_BYTES = 64 * 1024 * 1024;

export interface ModalityConfig {
	readonly activation: MediaActivation;
	readonly enabled: boolean;
	readonly modelId?: string;
	readonly providerId?: string;
}

export interface MediaUnderstandingConfig {
	readonly cacheResults: boolean;
	readonly enabled: boolean;
	readonly maxVideoFrames: number;
	readonly modalities: Readonly<Record<MediaModality, ModalityConfig>>;
	readonly promptConstraints: string;
	readonly toolDescription: string;
}

function textValue(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length === 0 ? undefined : trimmed.slice(0, max);
}

function clampedInteger(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(value)));
}

function parseModality(raw: unknown): ModalityConfig {
	const value = isPlainObject(raw) ? raw : {};
	const activation: MediaActivation = value.activation === "always" ? "always" : "when_unsupported";
	const providerId = textValue(value.providerId, 128);
	const modelId = textValue(value.modelId, 256);
	return {
		activation,
		enabled: value.enabled !== false,
		...(modelId === undefined ? {} : { modelId }),
		...(providerId === undefined ? {} : { providerId }),
	};
}

/**
 * Reads the plugin config defensively. An invalid or missing key falls back to its default so a
 * settings mistake never stops the plugin from starting and reporting a useful status.
 */
export function parseMediaUnderstandingConfig(raw: unknown): MediaUnderstandingConfig {
	const config = isPlainObject(raw) ? raw : {};
	const modalitiesRaw = isPlainObject(config.modalities) ? config.modalities : {};
	return {
		cacheResults: config.cacheResults !== false,
		enabled: config.enabled !== false,
		maxVideoFrames: clampedInteger(
			config.maxVideoFrames,
			MIN_MAX_VIDEO_FRAMES,
			MAX_MAX_VIDEO_FRAMES,
			DEFAULT_MAX_VIDEO_FRAMES,
		),
		modalities: {
			audio: parseModality(modalitiesRaw.audio),
			image: parseModality(modalitiesRaw.image),
			video: parseModality(modalitiesRaw.video),
		},
		promptConstraints: textValue(config.promptConstraints, 4_000) ?? DEFAULT_PROMPT_CONSTRAINTS,
		toolDescription: textValue(config.toolDescription, 2_000) ?? DEFAULT_TOOL_DESCRIPTION,
	};
}

/** True when a modality is enabled and should be offered for the active model's inputs. */
export function modalityActive(
	config: MediaUnderstandingConfig,
	modality: MediaModality,
	modelSupportsModality: boolean,
): boolean {
	if (!config.enabled) return false;
	const modalityConfig = config.modalities[modality];
	if (!modalityConfig.enabled) return false;
	if (modalityConfig.activation === "always") return true;
	return !modelSupportsModality;
}

/** Media kind a stored record must have for the requested modality. */
export function modalityMatchesKind(modality: MediaModality, kind: string): boolean {
	if (modality === "image") return kind === "image" || kind === "sticker";
	return kind === modality;
}
