import {
	type AiProviderApiMode,
	type AiProviderKind,
	type AiProviderModel,
	type AiProviderProfile,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
import { capabilityChips, type CompactModelSummary } from "@tsukaima/sdk/ui";
import { m } from "@/paraglide/messages";

export const DEFAULT_BASE_URL_HINT: Readonly<Partial<Record<AiProviderKind, string>>> = {
	anthropic: "https://api.anthropic.com",
	gemini: "https://generativelanguage.googleapis.com",
	openai: "https://api.openai.com/v1",
};

/** Normalizes endpoint URLs identically to the server so cosmetic differences do not trigger key reset. */
export function normalizeEndpointUrl(baseUrl: string | undefined): string {
	if (baseUrl === undefined) return "";
	const trimmed = baseUrl.trim().replace(/\/+$/u, "");
	if (trimmed.length === 0) return "";
	try {
		const parsed = new URL(trimmed);
		parsed.pathname = parsed.pathname.replace(/\/+$/u, "");
		if (
			(parsed.protocol === "https:" && parsed.port === "443") ||
			(parsed.protocol === "http:" && parsed.port === "80")
		) {
			parsed.port = "";
		}
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString().replace(/\/+$/u, "");
	} catch {
		return trimmed;
	}
}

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

export function countDraftChanges(draft: DraftState, baseline: DraftState, isNew: boolean): number {
	if (isNew) return 1;
	let count = 0;
	if (draft.name !== baseline.name) count += 1;
	if (draft.kind !== baseline.kind) count += 1;
	if (draft.baseUrl !== baseline.baseUrl) count += 1;
	if (draft.apiMode !== baseline.apiMode) count += 1;
	if (draft.apiKeyInput.trim().length > 0 || draft.clearStoredKey) count += 1;
	if (JSON.stringify(draft.models) !== JSON.stringify(baseline.models)) count += 1;
	return count;
}

export function profileToPersistedInput(
	profile: AiProviderProfilePublic,
	enabled: boolean,
): AiProviderProfile {
	return {
		apiMode: profile.apiMode,
		...(profile.baseUrl === undefined ? {} : { baseUrl: profile.baseUrl }),
		...(profile.defaultHeaders === undefined ? {} : { defaultHeaders: profile.defaultHeaders }),
		enabled,
		id: profile.id,
		kind: profile.kind,
		models: [...profile.models],
		...(profile.name === undefined ? {} : { name: profile.name }),
	};
}

export function isStoredKeyEndpointChanged(
	isNew: boolean,
	profile: AiProviderProfilePublic | undefined,
	draft: DraftState,
): boolean {
	if (isNew || profile === undefined || profile.apiKeySource !== "stored") return false;
	const savedNormalizedUrl = normalizeEndpointUrl(
		profile.baseUrl ?? DEFAULT_BASE_URL_HINT[profile.kind],
	);
	const trimmedBaseUrl = draft.baseUrl.trim();
	const draftNormalizedUrl = normalizeEndpointUrl(
		trimmedBaseUrl.length > 0 ? trimmedBaseUrl : DEFAULT_BASE_URL_HINT[draft.kind],
	);
	return draft.kind !== profile.kind || draftNormalizedUrl !== savedNormalizedUrl;
}

export function formatCheckedAgo(checkedAtMs: number, nowMs: number = Date.now()): string {
	const minutes = Math.max(0, Math.floor((nowMs - checkedAtMs) / 60_000));
	if (minutes < 1) return m.settings_provider_checked_just_now();
	return minutes === 1
		? m.settings_provider_checked_minutes_one({ count: "1" })
		: m.settings_provider_checked_minutes_other({ count: String(minutes) });
}
