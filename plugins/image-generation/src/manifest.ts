import { pluginManifestSchema, type PluginManifest } from "@tsukaima/sdk/manifest";

export const IMAGE_GENERATION_PLUGIN_ID = "image-generation";
export const IMAGE_GENERATION_RPC_PREFIX = `${IMAGE_GENERATION_PLUGIN_ID}.`;
export const IMAGE_GENERATION_TOOL = `${IMAGE_GENERATION_PLUGIN_ID}.generate_image`;
/**
 * Model-facing name kept stable across the move from the host extension to a plugin, so
 * existing chats, tool-compression overrides, and per-conversation allowlists keep working.
 */
export const IMAGE_GENERATION_MODEL_NAME = "generate_image";
export const IMAGE_GENERATION_RPC_LIST_MODELS = "models.list";

export const imageGenerationManifest: PluginManifest = pluginManifestSchema.parse({
	apiVersion: "1",
	configSchema: {
		properties: {
			defaultAspectRatio: {
				description:
					"Aspect ratio applied when a tool call omits one (for example '1:1', '16:9', '9:16').",
				title: "Default aspect ratio",
				type: "string",
			},
			defaultSize: {
				description: "Pixel dimensions applied when a tool call omits them (e.g. '1024x1024').",
				title: "Default size",
				type: "string",
			},
			editModelId: {
				description: "Optional model id used for image editing (reference images present).",
				title: "Edit model id",
				type: "string",
			},
			editProviderId: {
				description: "Optional provider id used for image editing (reference images present).",
				title: "Edit provider id",
				type: "string",
			},
			enabled: {
				default: true,
				description: "Register the image generation tool and advertise it in turn context.",
				title: "Enabled",
				type: "boolean",
			},
			maxCount: {
				default: 4,
				description: "Upper bound for images requested by a single tool call.",
				maximum: 4,
				minimum: 1,
				title: "Maximum images per call",
				type: "integer",
			},
			mode: {
				default: "auto",
				description:
					"auto follows the image.generate / image.edit routing policies and falls back across providers; api prefers OpenAI-compatible API providers; acp prefers ACP agent providers.",
				enum: ["auto", "api", "acp"],
				title: "Provider mode",
				type: "string",
			},
			modelId: {
				description: "Optional pinned model id for text-to-image generation.",
				title: "Model id",
				type: "string",
			},
			promptConstraints: {
				description: "Optional guardrails appended to every prompt before it reaches the provider.",
				title: "Prompt constraints",
				type: "string",
			},
			providerId: {
				description: "Optional pinned provider id for text-to-image generation.",
				title: "Provider id",
				type: "string",
			},
			toolDescription: {
				description:
					"Custom tool description shown to the model. Leave empty to use the built-in default.",
				title: "Tool description",
				type: "string",
			},
		},
		type: "object",
	},
	hooks: [],
	kind: "builtin",
	name: IMAGE_GENERATION_PLUGIN_ID,
	permissions: [
		"ui.panel",
		"tools",
		"media.read",
		"media.write",
		"channel.send",
		"audit.write",
		"settings",
	],
	secretKeys: [],
	tools: [],
	ui: [],
	version: "0.1.0",
});
