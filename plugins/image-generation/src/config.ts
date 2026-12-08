import { isPlainObject } from "es-toolkit";

export type ImageGenerationMode = "auto" | "api" | "acp";

export const IMAGE_GENERATION_MODES: readonly ImageGenerationMode[] = ["auto", "api", "acp"];

export const DEFAULT_IMAGE_TOOL_DESCRIPTION =
	"Generate or edit an image from a text prompt (and optional reference media IDs) using a configured image-generation model (including ACP providers such as acp:antigravity and acp:codex), store it, and deliver it to the current chat. Keywords: draw, paint, picture, photo, illustration, edit image, 画图, 生图, 生成图片, 图片编辑.";

export const MAX_IMAGE_COUNT_LIMIT = 4;
export const DEFAULT_MAX_IMAGE_COUNT = 4;

export interface ImageGenerationConfig {
	readonly defaultAspectRatio: string | undefined;
	readonly defaultSize: string | undefined;
	readonly editModelId: string | undefined;
	readonly editProviderId: string | undefined;
	readonly enabled: boolean;
	readonly maxCount: number;
	readonly mode: ImageGenerationMode;
	readonly modelId: string | undefined;
	readonly promptConstraints: string | undefined;
	readonly providerId: string | undefined;
	readonly toolDescription: string;
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionalMultiline(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function mode(value: unknown): ImageGenerationMode {
	return IMAGE_GENERATION_MODES.includes(value as ImageGenerationMode)
		? (value as ImageGenerationMode)
		: "auto";
}

function maxCount(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_IMAGE_COUNT;
	return Math.min(MAX_IMAGE_COUNT_LIMIT, Math.max(1, Math.floor(value)));
}

/**
 * Reads the plugin config defensively: a malformed key falls back to its default instead of
 * failing setup, because the plugin must stay alive to report a useful status.
 */
export function parseImageGenerationConfig(raw: unknown): ImageGenerationConfig {
	const value = isPlainObject(raw) ? raw : {};
	return {
		defaultAspectRatio: optionalText(value.defaultAspectRatio),
		defaultSize: optionalText(value.defaultSize),
		editModelId: optionalText(value.editModelId),
		editProviderId: optionalText(value.editProviderId),
		enabled: value.enabled !== false,
		maxCount: maxCount(value.maxCount),
		mode: mode(value.mode),
		modelId: optionalText(value.modelId),
		promptConstraints: optionalMultiline(value.promptConstraints),
		providerId: optionalText(value.providerId),
		toolDescription: optionalText(value.toolDescription) ?? DEFAULT_IMAGE_TOOL_DESCRIPTION,
	};
}

/**
 * Appends configured guardrails to a model-supplied prompt without mutating the original
 * wording, so a constraint can never silently replace what the user asked for.
 */
export function applyPromptConstraints(prompt: string, constraints: string | undefined): string {
	const trimmedPrompt = prompt.trim();
	const trimmedConstraints = constraints?.trim();
	if (trimmedConstraints === undefined || trimmedConstraints.length === 0) return trimmedPrompt;
	if (trimmedPrompt.length === 0) return trimmedConstraints;
	return `${trimmedPrompt}\n\n${trimmedConstraints}`;
}

/** True when a provider id belongs to the ACP (agent) provider family. */
export function isAcpProviderId(providerId: string): boolean {
	return providerId.startsWith("acp:");
}

/** True when a provider id belongs to the OpenAI-compatible API provider family. */
export function isApiProviderId(providerId: string): boolean {
	return !isAcpProviderId(providerId);
}

/** True when a provider id is allowed by the configured mode. */
export function providerMatchesMode(providerId: string, configured: ImageGenerationMode): boolean {
	if (configured === "auto") return true;
	return configured === "acp" ? isAcpProviderId(providerId) : isApiProviderId(providerId);
}
