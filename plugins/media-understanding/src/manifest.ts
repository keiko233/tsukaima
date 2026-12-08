import { pluginManifestSchema, type PluginManifest } from "@tsukaima/sdk/manifest";

export const MEDIA_UNDERSTANDING_PLUGIN_ID = "media-understanding";
export const MEDIA_UNDERSTANDING_RPC_PREFIX = `${MEDIA_UNDERSTANDING_PLUGIN_ID}.`;
export const MEDIA_UNDERSTANDING_TOOL = `${MEDIA_UNDERSTANDING_PLUGIN_ID}.inspect`;
export const MEDIA_UNDERSTANDING_MODEL_NAME = "understand_media";
/** Routing-policy capability consulted when no explicit model is configured. */
export const MEDIA_UNDERSTANDING_ROUTING_CAPABILITY = "media.understand";

/** Host bindings the plugin reads; third-party plugins never receive them. */
export const MEDIA_UNDERSTANDING_ROUTING_POLICIES_BINDING = "media.routingPolicies";
export const MEDIA_UNDERSTANDING_VIDEO_FRAMES_BINDING = "media.videoFrames";

const modalitySchema = {
	properties: {
		activation: {
			default: "when_unsupported",
			descriptionKey: "config_modality_activation_hint",
			enum: ["when_unsupported", "always"],
			enumLabels: {
				always: "config_activation_always",
				when_unsupported: "config_activation_when_unsupported",
			},
			titleKey: "config_modality_activation",
			type: "string",
		},
		enabled: {
			default: true,
			descriptionKey: "config_modality_enabled_hint",
			titleKey: "config_modality_enabled",
			type: "boolean",
		},
		modelId: {
			descriptionKey: "config_modality_model_hint",
			titleKey: "config_modality_model",
			type: "string",
		},
		providerId: {
			descriptionKey: "config_modality_provider_hint",
			titleKey: "config_modality_provider",
			type: "string",
		},
	},
	type: "object",
} as const;

export const mediaUnderstandingManifest: PluginManifest = pluginManifestSchema.parse({
	apiVersion: "1",
	configSchema: {
		properties: {
			cacheResults: {
				default: true,
				descriptionKey: "config_cache_results_hint",
				titleKey: "config_cache_results",
				type: "boolean",
			},
			enabled: {
				default: true,
				descriptionKey: "config_enabled_hint",
				titleKey: "config_enabled",
				type: "boolean",
			},
			maxVideoFrames: {
				default: 4,
				descriptionKey: "config_max_video_frames_hint",
				maximum: 16,
				minimum: 1,
				titleKey: "config_max_video_frames",
				type: "integer",
			},
			modalities: {
				descriptionKey: "config_modalities_hint",
				properties: {
					audio: modalitySchema,
					image: modalitySchema,
					video: modalitySchema,
				},
				titleKey: "config_modalities",
				type: "object",
			},
			promptConstraints: {
				descriptionKey: "config_prompt_constraints_hint",
				titleKey: "config_prompt_constraints",
				type: "string",
			},
			toolDescription: {
				descriptionKey: "config_tool_description_hint",
				titleKey: "config_tool_description",
				type: "string",
			},
		},
		type: "object",
	},
	hooks: [],
	kind: "builtin",
	name: MEDIA_UNDERSTANDING_PLUGIN_ID,
	permissions: [
		"ui.panel",
		"tools",
		"media.read",
		"conversation.read",
		"model.call",
		"storage.global",
		"audit.write",
	],
	secretKeys: [],
	tools: [],
	ui: [],
	version: "0.1.0",
});
