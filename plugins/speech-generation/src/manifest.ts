import { pluginManifestSchema, type PluginManifest } from "@tsukaima/sdk/manifest";

export const SPEECH_GENERATION_PLUGIN_ID = "speech-generation";
export const SPEECH_GENERATION_RPC_PREFIX = `${SPEECH_GENERATION_PLUGIN_ID}.`;

export const GENERATE_SPEECH_TOOL = `${SPEECH_GENERATION_PLUGIN_ID}.generate_speech`;
export const GENERATE_SPEECH_MODEL_NAME = "generate_speech";

export const SPEECH_REF_INGRESS_SUBPATH = "/refs/clip.wav";
export const SPEECH_STREAM_INGRESS_SUBPATH = "/stream";

export const SPEECH_SNAPSHOT_RPC = `${SPEECH_GENERATION_RPC_PREFIX}snapshot`;
export const SPEECH_TURN_CONTEXT_RPC = `${SPEECH_GENERATION_RPC_PREFIX}turnContext`;
export const SPEECH_PROFILES_LIST_RPC = `${SPEECH_GENERATION_RPC_PREFIX}profiles.list`;
export const SPEECH_PROFILES_UPSERT_RPC = `${SPEECH_GENERATION_RPC_PREFIX}profiles.upsert`;
export const SPEECH_PROFILES_DELETE_RPC = `${SPEECH_GENERATION_RPC_PREFIX}profiles.delete`;
export const SPEECH_REFS_UPLOAD_RPC = `${SPEECH_GENERATION_RPC_PREFIX}refs.uploadBase64`;
export const SPEECH_BINDINGS_LIST_RPC = `${SPEECH_GENERATION_RPC_PREFIX}bindings.listConversations`;
export const SPEECH_BINDINGS_SET_RPC = `${SPEECH_GENERATION_RPC_PREFIX}bindings.setConversation`;
export const SPEECH_BACKENDS_MODELS_RPC = `${SPEECH_GENERATION_RPC_PREFIX}backends.listModels`;
export const SPEECH_SYNTHESIZE_PREVIEW_RPC = `${SPEECH_GENERATION_RPC_PREFIX}synthesizePreview`;
export const SPEECH_TRANSCRIBE_RPC = `${SPEECH_GENERATION_RPC_PREFIX}transcribe`;
export const SPEECH_TOKENS_LIST_RPC = `${SPEECH_GENERATION_RPC_PREFIX}tokens.list`;
export const SPEECH_TOKENS_ISSUE_RPC = `${SPEECH_GENERATION_RPC_PREFIX}tokens.issue`;
export const SPEECH_TOKENS_REVOKE_RPC = `${SPEECH_GENERATION_RPC_PREFIX}tokens.revoke`;

export const speechGenerationManifest: PluginManifest = pluginManifestSchema.parse({
	apiVersion: "1",
	configEnv: {
		fishAudioApiKey: "FISH_AUDIO_API_KEY",
		openaiSpeechApiKey: "OPENAI_SPEECH_API_KEY",
	},
	configSchema: {
		properties: {
			autoReplyMode: {
				default: "off",
				descriptionKey: "config_auto_reply_mode_hint",
				enum: ["off", "mirror-audio", "always"],
				titleKey: "config_auto_reply_mode",
				type: "string",
			},
			backendsJson: {
				default: "[]",
				descriptionKey: "config_backends_json_hint",
				titleKey: "config_backends_json",
				type: "string",
			},
			defaultBackendId: {
				default: "host-models",
				descriptionKey: "config_default_backend_hint",
				titleKey: "config_default_backend",
				type: "string",
			},
			defaultFormat: {
				default: "mp3",
				descriptionKey: "config_default_format_hint",
				enum: ["mp3", "wav", "opus", "ogg", "aac"],
				titleKey: "config_default_format",
				type: "string",
			},
			defaultVoiceProfileId: {
				default: "",
				descriptionKey: "config_default_voice_profile_hint",
				titleKey: "config_default_voice_profile",
				type: "string",
			},
			enabled: {
				default: true,
				descriptionKey: "config_enabled_hint",
				titleKey: "config_enabled",
				type: "boolean",
			},
			fishAudioApiKey: {
				default: "",
				descriptionKey: "config_fish_api_key_hint",
				titleKey: "config_fish_api_key",
				type: "string",
			},
			maxAutoReplyChars: {
				default: 600,
				descriptionKey: "config_max_auto_chars_hint",
				maximum: 2_500,
				minimum: 40,
				titleKey: "config_max_auto_chars",
				type: "integer",
			},
			maxToolChars: {
				default: 2_500,
				descriptionKey: "config_max_tool_chars_hint",
				maximum: 10_000,
				minimum: 100,
				titleKey: "config_max_tool_chars",
				type: "integer",
			},
			openaiSpeechApiKey: {
				default: "",
				descriptionKey: "config_openai_speech_api_key_hint",
				titleKey: "config_openai_speech_api_key",
				type: "string",
			},
			refUrlTtlSeconds: {
				default: 30,
				descriptionKey: "config_ref_url_ttl_hint",
				maximum: 300,
				minimum: 5,
				titleKey: "config_ref_url_ttl",
				type: "integer",
			},
		},
		type: "object",
	},
	hooks: [{ name: "after.reply" }],
	kind: "builtin",
	migrations: { directory: "migrations" },
	name: SPEECH_GENERATION_PLUGIN_ID,
	permissions: [
		"ui.panel",
		"tools",
		"media.read",
		"media.write",
		"conversation.read",
		"channel.send",
		"storage.global",
		"audit.write",
		"ingress.http",
		"ingress.public",
		"ingress.ws",
		"ingress.tokens",
	],
	secretKeys: ["fishAudioApiKey", "openaiSpeechApiKey"],
	tools: [],
	ui: [],
	version: "0.1.0",
});
