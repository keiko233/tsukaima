import { pluginManifestSchema, type PluginManifest } from "@tsukaima/sdk/manifest";

export const VIDEO_GENERATION_PLUGIN_ID = "video-generation";
export const VIDEO_GENERATION_RPC_PREFIX = `${VIDEO_GENERATION_PLUGIN_ID}.`;
export const VIDEO_GENERATION_TOOL = `${VIDEO_GENERATION_PLUGIN_ID}.generate_video`;
export const VIDEO_JOB_STATUS_TOOL = `${VIDEO_GENERATION_PLUGIN_ID}.video_job_status`;
/**
 * Model-facing names kept stable across the move from the host extension to a plugin, so
 * existing chats, tool-compression overrides, and per-conversation allowlists keep working.
 */
export const VIDEO_GENERATION_MODEL_NAME = "generate_video";
export const VIDEO_JOB_STATUS_MODEL_NAME = "video_job_status";
export const VIDEO_GENERATION_RPC_LIST_MODELS = "models.list";
export const VIDEO_GENERATION_RPC_LIST_TASKS = "tasks.list";
export const VIDEO_GENERATION_RPC_CANCEL_TASK = "tasks.cancel";
export const VIDEO_POLL_TASK_KIND = "video.poll";

export const videoGenerationManifest: PluginManifest = pluginManifestSchema.parse({
	apiVersion: "1",
	configSchema: {
		properties: {
			defaultAspectRatio: {
				description:
					"Aspect ratio applied when a tool call omits one (for example '16:9', '9:16', '1:1').",
				title: "Default aspect ratio",
				type: "string",
			},
			defaultDurationSeconds: {
				description: "Target duration applied when a tool call omits one.",
				minimum: 1,
				title: "Default duration (seconds)",
				type: "integer",
			},
			defaultResolution: {
				description:
					"Resolution applied when a tool call omits one (e.g. '720p', '1080p', '1280x720').",
				title: "Default resolution",
				type: "string",
			},
			enabled: {
				default: true,
				description: "Register the video generation tools and advertise them in turn context.",
				title: "Enabled",
				type: "boolean",
			},
			generateToolDescription: {
				description:
					"Custom description for the submit tool. Leave empty to use the built-in default.",
				title: "Generate tool description",
				type: "string",
			},
			maxWaitMs: {
				default: 600000,
				description: "Give up on a video job after this many milliseconds.",
				minimum: 10000,
				title: "Maximum wait (ms)",
				type: "integer",
			},
			mode: {
				default: "auto",
				description:
					"auto follows the video.generate / video.image2video routing policies and falls back across providers; api prefers OpenAI-compatible API providers; acp prefers ACP agent providers.",
				enum: ["auto", "api", "acp"],
				title: "Provider mode",
				type: "string",
			},
			modelId: {
				description: "Optional pinned video model id.",
				title: "Model id",
				type: "string",
			},
			pollAfterMs: {
				default: 3000,
				description: "Default delay between polls when the provider does not suggest one.",
				minimum: 500,
				title: "Poll interval (ms)",
				type: "integer",
			},
			promptConstraints: {
				description: "Optional guardrails appended to every prompt before it reaches the provider.",
				title: "Prompt constraints",
				type: "string",
			},
			providerId: {
				description: "Optional pinned video provider id.",
				title: "Provider id",
				type: "string",
			},
			statusToolDescription: {
				description:
					"Custom description for the status tool. Leave empty to use the built-in default.",
				title: "Status tool description",
				type: "string",
			},
		},
		type: "object",
	},
	hooks: [],
	kind: "builtin",
	name: VIDEO_GENERATION_PLUGIN_ID,
	permissions: [
		"ui.panel",
		"tools",
		"media.read",
		"media.write",
		"channel.send",
		"audit.write",
		"settings",
		"tasks.create",
		"tasks.get",
		"tasks.list",
		"tasks.cancel",
		"tasks.watch",
	],
	secretKeys: [],
	tools: [],
	ui: [],
	version: "0.1.0",
});
