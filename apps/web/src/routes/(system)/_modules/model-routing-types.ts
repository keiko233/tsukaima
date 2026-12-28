import type {
	AiProviderProfilePublic,
	ModelCatalogEntry,
	ModelRoleRouting,
	ModelRoutingSource,
	ModelSelection,
	ThinkingLevel,
} from "@tsukaima/contracts";
import type { StatusKey } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export type ModelUseGroupId = "talking" | "background" | "media";

export type SettingsFieldKey =
	| "chatModel"
	| "workspaceModel"
	| "gateModelId"
	| "sidechatModelId"
	| "memoryModelId"
	| "hygieneModel";

export interface SavedModelPolicyMeta {
	readonly capability: string;
	readonly thinking?: "off" | "low" | "medium" | "high";
	readonly maxOutputTokens?: number;
}

export type ModelUseRow =
	| {
			readonly kind: "settings-selection";
			readonly id: "chat" | "workspace" | "hygiene";
			readonly group: ModelUseGroupId;
			readonly label: string;
			readonly hint: string;
			readonly value: ModelSelection | undefined;
			readonly thinking?: ThinkingLevel | undefined;
			readonly hasThinking: boolean;
			readonly field: "chatModel" | "workspaceModel" | "hygieneModel";
			readonly thinkingField?: "chatThinking" | "workspaceThinking";
			readonly noneLabel: string;
			readonly unavailableLabel: string;
			readonly options: readonly ModelCatalogEntry[];
	  }
	| {
			readonly kind: "settings-id";
			readonly id: "gate" | "sidechat" | "memory";
			readonly group: ModelUseGroupId;
			readonly label: string;
			readonly hint: string;
			readonly value: string | undefined;
			readonly field: "gateModelId" | "sidechatModelId" | "memoryModelId";
			readonly noneLabel: string;
			readonly unavailableLabel: string;
			readonly options: readonly { readonly value: string; readonly label: string }[];
	  }
	| {
			readonly kind: "role";
			readonly id: string;
			readonly group: ModelUseGroupId;
			readonly label: string;
			readonly hint: string;
			readonly capability: string;
			readonly role: ModelRoleRouting;
			readonly policyMeta?: SavedModelPolicyMeta | undefined;
	  };

export interface ProviderCardStatus {
	readonly state: StatusKey;
	readonly badgeLabel: string;
	readonly line: string;
}

/**
 * Configuration-only status mapping (P-SE-03): never claims live connectivity or probe times.
 */
export function providerCardStatus(profile: AiProviderProfilePublic): ProviderCardStatus {
	if (!profile.enabled) {
		return {
			state: "off",
			badgeLabel: m.settings_models_provider_disabled(),
			line: m.settings_ai_providers_status_disabled(),
		};
	}
	if (!profile.configured) {
		if (!profile.hasApiKey) {
			return {
				state: "bad",
				badgeLabel: m.settings_models_provider_no_key(),
				line: m.settings_ai_providers_status_missing_key(),
			};
		}
		return {
			state: "wait",
			badgeLabel: m.settings_models_provider_no_models(),
			line: m.settings_ai_providers_status_no_enabled_models(),
		};
	}
	return {
		state: "on",
		badgeLabel: m.settings_models_provider_ready(),
		line: m.settings_ai_providers_enabled_models_count({
			count: String(profile.enabledModelCount),
		}),
	};
}

export function formatCallsCount(calls: number): string {
	return calls === 1
		? m.settings_models_calls_one({ count: String(calls) })
		: m.settings_models_calls_other({ count: String(calls) });
}

export function formatFallbackSummary(
	fallbacks: readonly { readonly providerId: string; readonly modelId: string }[],
): string {
	const first = fallbacks[0];
	if (first === undefined) return m.settings_models_none();
	if (fallbacks.length === 1) return first.modelId;
	return m.settings_models_fallback_more({
		first: first.modelId,
		count: String(fallbacks.length - 1),
	});
}

export function modelRoutingSourceLabel(source: ModelRoutingSource): string {
	switch (source) {
		case "policy":
			return m.settings_models_source_policy();
		case "policy-fallback":
			return m.settings_models_source_policy_fallback();
		case "runtime-setting":
			return m.settings_models_source_runtime_setting();
		case "catalog":
			return m.settings_models_source_catalog();
		case "active":
			return m.settings_models_source_active();
		case "native":
			return m.settings_models_source_native();
		default:
			return m.settings_models_unresolved();
	}
}

export function isFastNotVision(role: ModelRoleRouting): boolean {
	if (role.capability !== "decision.fast") return false;
	const resolved = role.resolved;
	if (resolved === undefined) return false;
	return (
		resolved.visionCapable === false ||
		(resolved.source === "active" && resolved.visionCapable !== true)
	);
}

export const ROLE_THINKING_LEVELS: readonly ("off" | "low" | "medium" | "high")[] = [
	"off",
	"low",
	"medium",
	"high",
];

export const TALKING_ROLE_CAPABILITIES = [] as const;
export const BACKGROUND_ROLE_CAPABILITIES = [
	"decision.choice",
	"decision.fast",
	"chat.sidechat",
	"memory.extract",
] as const;
export const MEDIA_ROLE_CAPABILITIES = [
	"embedding",
	"image.generate",
	"image.edit",
	"video.generate",
	"video.image2video",
	"audio.transcribe",
	"audio.tts",
	"audio.live_interactive",
	"media.understand",
] as const;

export function roleMeta(capability: string): {
	readonly label: string;
	readonly hint: string;
	readonly group: ModelUseGroupId;
} {
	switch (capability) {
		case "decision.choice":
			return {
				label: m.settings_models_role_decision(),
				hint: m.settings_models_hint_decision_choice(),
				group: "background",
			};
		case "decision.fast":
			return {
				label: m.settings_models_role_decision_fast(),
				hint: m.settings_models_hint_decision_fast(),
				group: "background",
			};
		case "chat.sidechat":
			return {
				label: m.settings_models_role_sidechat(),
				hint: m.settings_models_hint_chat_sidechat(),
				group: "background",
			};
		case "memory.extract":
			return {
				label: m.settings_models_role_memory(),
				hint: m.settings_models_hint_memory_extract(),
				group: "background",
			};
		case "embedding":
			return {
				label: m.settings_models_role_embedding(),
				hint: m.settings_models_hint_embedding(),
				group: "media",
			};
		case "image.generate":
			return {
				label: m.settings_models_role_image_generate(),
				hint: m.settings_models_hint_image_generate(),
				group: "media",
			};
		case "image.edit":
			return {
				label: m.settings_models_role_image_edit(),
				hint: m.settings_models_hint_image_edit(),
				group: "media",
			};
		case "video.generate":
			return {
				label: m.settings_models_role_video_generate(),
				hint: m.settings_models_hint_video_generate(),
				group: "media",
			};
		case "video.image2video":
			return {
				label: m.settings_models_role_video_image2video(),
				hint: m.settings_models_hint_video_image2video(),
				group: "media",
			};
		case "audio.transcribe":
			return {
				label: m.settings_models_role_audio_transcribe(),
				hint: m.settings_models_hint_audio_transcribe(),
				group: "media",
			};
		case "audio.tts":
			return {
				label: m.settings_models_role_audio_tts(),
				hint: m.settings_models_hint_audio_tts(),
				group: "media",
			};
		case "audio.live_interactive":
			return {
				label: m.settings_models_role_audio_live_interactive(),
				hint: m.settings_models_hint_audio_live(),
				group: "media",
			};
		case "media.understand":
		default:
			return {
				label: m.settings_models_role_media_understand(),
				hint: m.settings_models_hint_media_understand(),
				group: "media",
			};
	}
}
