import type { ModelCatalogEntry, ModelSelection, ThinkingLevel } from "@tsukaima/contracts";
import { m } from "@/paraglide/messages";

/** Human-friendly fallback name when a provider profile has no display name (P-SE-48). */
export function friendlyProviderName(
	providerId: string,
	providerNames?: ReadonlyMap<string, string>,
): string {
	const mapped = providerNames?.get(providerId);
	if (mapped !== undefined && mapped.trim().length > 0) return mapped.trim();
	const colonIndex = providerId.indexOf(":");
	const kind = colonIndex >= 0 ? providerId.slice(0, colonIndex) : providerId;
	const profile = colonIndex >= 0 ? providerId.slice(colonIndex + 1) : "";
	const kindLabel =
		kind === "openai-compatible"
			? "OpenAI"
			: kind === "openai"
				? "OpenAI"
				: kind === "anthropic"
					? "Anthropic"
					: kind === "gemini"
						? "Gemini"
						: kind;
	return profile.length > 0 && profile !== "default" ? `${kindLabel} (${profile})` : kindLabel;
}

/**
 * Label for a model in a select: "{model name} · {provider name}" (P-SE-48).
 * Never exposes raw `openai-compatible:...` identifiers.
 */
export function modelOptionLabel(
	model: ModelCatalogEntry,
	providerNames?: ReadonlyMap<string, string>,
): string {
	const modelName =
		model.name !== undefined && model.name.trim().length > 0 ? model.name.trim() : model.id;
	const providerName = friendlyProviderName(model.providerId, providerNames);
	return `${modelName} · ${providerName}`;
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export function thinkingLevelLabel(level: ThinkingLevel): string {
	switch (level) {
		case "off":
			return m.effort_off();
		case "minimal":
			return m.effort_minimal();
		case "low":
			return m.effort_low();
		case "medium":
			return m.effort_medium();
		case "high":
			return m.effort_high();
		case "xhigh":
			return m.effort_xhigh();
		case "max":
			return m.effort_max();
	}
}

/** Stable select value for a provider-scoped model. */
export function modelSelectionKey(model: ModelSelection): string {
	return JSON.stringify([model.providerId, model.modelId]);
}

export function parseModelSelectionKey(value: string): ModelSelection | undefined {
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string"
		) {
			return { modelId: parsed[1], providerId: parsed[0] };
		}
	} catch {}
	return undefined;
}
