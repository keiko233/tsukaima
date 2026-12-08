import { isPlainObject } from "es-toolkit";

export type VideoGenerationMode = "auto" | "api" | "acp";

export const VIDEO_GENERATION_MODES: readonly VideoGenerationMode[] = ["auto", "api", "acp"];

export const DEFAULT_VIDEO_GENERATE_TOOL_DESCRIPTION =
	"Submit an asynchronous video generation job from a prompt (and optional reference image media IDs) using a configured video-generation model (such as acp:antigravity). Returns immediately with a taskId; the completed video is delivered to the chat automatically. Keywords: video, clip, animation, image-to-video, 生视频, 生成视频, 图生视频.";

export const DEFAULT_VIDEO_STATUS_TOOL_DESCRIPTION =
	"Check the durable status and outcome of a submitted video generation task.";

export const DEFAULT_POLL_AFTER_MS = 3_000;
export const MIN_POLL_AFTER_MS = 500;
export const DEFAULT_MAX_WAIT_MS = 600_000;
export const MIN_MAX_WAIT_MS = 10_000;
export const MAX_POLL_ATTEMPTS = 120;

export interface VideoGenerationConfig {
	readonly defaultAspectRatio: string | undefined;
	readonly defaultDurationSeconds: number | undefined;
	readonly defaultResolution: string | undefined;
	readonly enabled: boolean;
	readonly generateToolDescription: string;
	readonly maxWaitMs: number;
	readonly mode: VideoGenerationMode;
	readonly modelId: string | undefined;
	readonly pollAfterMs: number;
	readonly promptConstraints: string | undefined;
	readonly providerId: string | undefined;
	readonly statusToolDescription: string;
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionalMultiline(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function mode(value: unknown): VideoGenerationMode {
	return VIDEO_GENERATION_MODES.includes(value as VideoGenerationMode)
		? (value as VideoGenerationMode)
		: "auto";
}

function clampedInteger(value: unknown, min: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.floor(value));
}

function optionalPositiveInteger(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const truncated = Math.floor(value);
	return truncated >= 1 ? truncated : undefined;
}

/**
 * Reads the plugin config defensively: a malformed key falls back to its default instead of
 * failing setup, because the plugin must stay alive to report a useful status.
 */
export function parseVideoGenerationConfig(raw: unknown): VideoGenerationConfig {
	const value = isPlainObject(raw) ? raw : {};
	return {
		defaultAspectRatio: optionalText(value.defaultAspectRatio),
		defaultDurationSeconds: optionalPositiveInteger(value.defaultDurationSeconds),
		defaultResolution: optionalText(value.defaultResolution),
		enabled: value.enabled !== false,
		generateToolDescription:
			optionalText(value.generateToolDescription) ?? DEFAULT_VIDEO_GENERATE_TOOL_DESCRIPTION,
		maxWaitMs: clampedInteger(value.maxWaitMs, MIN_MAX_WAIT_MS, DEFAULT_MAX_WAIT_MS),
		mode: mode(value.mode),
		modelId: optionalText(value.modelId),
		pollAfterMs: clampedInteger(value.pollAfterMs, MIN_POLL_AFTER_MS, DEFAULT_POLL_AFTER_MS),
		promptConstraints: optionalMultiline(value.promptConstraints),
		providerId: optionalText(value.providerId),
		statusToolDescription:
			optionalText(value.statusToolDescription) ?? DEFAULT_VIDEO_STATUS_TOOL_DESCRIPTION,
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
export function providerMatchesMode(providerId: string, configured: VideoGenerationMode): boolean {
	if (configured === "auto") return true;
	return configured === "acp" ? isAcpProviderId(providerId) : isApiProviderId(providerId);
}
