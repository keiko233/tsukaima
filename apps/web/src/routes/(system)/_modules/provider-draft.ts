import {
	type AiProviderApiMode,
	type AiProviderKind,
	type AiProviderModel,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
import { capabilityChips, type CompactModelSummary } from "@tsukaima/sdk/ui";
import { m } from "@/paraglide/messages";

export const DEFAULT_BASE_URL_HINT: Readonly<Partial<Record<AiProviderKind, string>>> = {
	anthropic: "https://api.anthropic.com",
	gemini: "https://generativelanguage.googleapis.com",
	openai: "https://api.openai.com/v1",
};

export function providerKindLabel(kind: AiProviderKind): string {
	switch (kind) {
		case "openai":
			return m.settings_ai_providers_kind_openai();
		case "openai-compatible":
			return m.settings_ai_providers_kind_openai_compatible();
		case "anthropic":
			return m.settings_ai_providers_kind_anthropic();
		case "gemini":
			return m.settings_ai_providers_kind_gemini();
	}
}

function modelCapabilitiesForSummary(model: AiProviderModel): readonly string[] {
	const capabilities = new Set<string>(model.capabilities);
	const isChat = model.modelType === "chat" || model.modelType === "classifier";
	if (model.modelType === "classifier") capabilities.add("decision.choice");
	if (model.modelType === "embedding") capabilities.add("embedding");
	if (model.supportsTools) capabilities.add("tool-use");
	if (model.supportsReasoning) capabilities.add("reasoning");
	if (model.supportsImage) capabilities.add("vision");
	if (model.supportsVideoInput) capabilities.add("video-input");
	if (model.supportsAudio) capabilities.add("audio-input");
	if (model.supportsImageGeneration) capabilities.add("image.generate");
	if (model.supportsVideoGeneration) capabilities.add("video.generate");
	const isLiveOnly = model.capabilities.includes("audio.live_interactive") && !model.supportsTts;
	if (!isLiveOnly && (model.supportsTts || model.supportsAudioOutput))
		capabilities.add("audio.tts");
	if (!isLiveOnly && model.supportsTranscribe) capabilities.add("audio.transcribe");
	if (model.supportsSidechat && isChat) capabilities.add("chat.sidechat");
	return [...capabilities];
}

export function toCompactSummary(model: AiProviderModel): CompactModelSummary {
	return {
		apiMode: model.apiMode,
		chips: capabilityChips(modelCapabilitiesForSummary(model)),
		contextWindow: model.contextWindow,
		enabled: model.enabled,
		...(model.free === undefined ? {} : { free: model.free }),
		id: model.id,
		modelType: model.modelType,
		...(model.name === undefined ? {} : { name: model.name }),
		...(model.vendor === undefined ? {} : { vendor: model.vendor }),
	};
}

export function mergeDiscoveredModels(
	existing: readonly AiProviderModel[],
	discovered: readonly AiProviderModel[],
): AiProviderModel[] {
	const existingById = new Map(existing.map((model) => [model.id, model]));
	const merged: AiProviderModel[] = [];
	for (const upstream of discovered) {
		const previous = existingById.get(upstream.id);
		if (previous === undefined) {
			merged.push(upstream);
			continue;
		}
		merged.push({
			...upstream,
			capabilities: [...previous.capabilities],
			enabled: previous.enabled,
			...(previous.requestTimeoutMs === undefined
				? {}
				: { requestTimeoutMs: previous.requestTimeoutMs }),
			...(previous.stop === undefined ? {} : { stop: [...previous.stop] }),
			supportsSidechat: previous.supportsSidechat,
			...(previous.temperature === undefined ? {} : { temperature: previous.temperature }),
			...(previous.topP === undefined ? {} : { topP: previous.topP }),
		});
	}
	return merged;
}

export interface DraftState {
	readonly apiKeyInput: string;
	readonly apiMode: AiProviderApiMode;
	readonly baseUrl: string;
	readonly clearStoredKey: boolean;
	readonly enabled: boolean;
	readonly id: string;
	readonly kind: AiProviderKind;
	readonly models: readonly AiProviderModel[];
	readonly name: string;
}

export function draftFromProfile(
	profile?: AiProviderProfilePublic,
	defaultKind: AiProviderKind = "openai",
): DraftState {
	if (profile === undefined) {
		return {
			apiKeyInput: "",
			apiMode: "inherit",
			baseUrl: "",
			clearStoredKey: false,
			enabled: true,
			id: "default",
			kind: defaultKind,
			models: [],
			name: "",
		};
	}
	return {
		apiKeyInput: "",
		apiMode: profile.apiMode,
		baseUrl: profile.baseUrl ?? "",
		clearStoredKey: false,
		enabled: profile.enabled,
		id: profile.id,
		kind: profile.kind,
		models: profile.models,
		name: profile.name ?? "",
	};
}
