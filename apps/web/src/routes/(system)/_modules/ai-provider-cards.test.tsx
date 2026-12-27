import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiProviderProfilePublic } from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: {
		settings_ai_providers_add: () => "Add provider",
		settings_ai_providers_add_model: () => "Add",
		settings_ai_providers_api_key: () => "API Key",
		settings_ai_providers_api_key_clear: () => "Clear stored key",
		settings_ai_providers_api_key_cleared: () => "Key will be cleared on save",
		settings_ai_providers_api_key_empty_placeholder: () => "Enter API key",
		settings_ai_providers_api_key_env_placeholder: () =>
			"Using environment variable — enter key to override",
		settings_ai_providers_api_key_keep: () => "Keep current key",
		settings_ai_providers_api_key_stored_placeholder: () =>
			"Stored key is set — leave blank to keep",
		settings_ai_providers_api_mode: () => "API mode",
		settings_ai_providers_api_mode_completions: () => "Chat Completions (/chat/completions)",
		settings_ai_providers_api_mode_inherit: () => "Inherit profile default",
		settings_ai_providers_api_mode_responses: () => "Responses API (/responses)",
		settings_ai_providers_base_url: () => "Base URL",
		settings_ai_providers_base_url_optional: () => "Optional custom endpoint override",
		settings_ai_providers_base_url_required: () =>
			"Required endpoint base URL (e.g. https://api.example.com/v1)",
		settings_ai_providers_cancel: () => "Cancel",
		cancel: () => "Cancel",
		close: () => "Close",
		policy_reset_draft: () => "Discard",
		save: () => "Save",
		settings_unsaved_changes: () => "Unsaved changes",
		settings_ai_providers_cap_image: () => "Image input",
		settings_ai_providers_cap_reasoning: () => "Reasoning",
		settings_ai_providers_cap_sidechat: () => "Sidechat",
		settings_ai_providers_cap_tools: () => "Tools",
		settings_ai_providers_collapse: () => "Collapse",
		settings_ai_providers_collapse_all: () => "Collapse all",
		settings_ai_providers_delete: () => "Delete",
		settings_ai_providers_delete_confirm: ({ name }: Record<string, string>) =>
			`Delete ${name}?`,
		settings_ai_providers_description: () => "Configure AI providers",
		settings_ai_providers_deselect_all: () => "Deselect all filtered",
		settings_ai_providers_discover: () => "Discover models",
		settings_ai_providers_discover_failed: () => "Model discovery failed",
		settings_ai_providers_discover_success: ({ count }: Record<string, string>) =>
			`Discovered ${count} models`,
		settings_ai_providers_discovering: () => "Discovering…",
		settings_ai_providers_edit: () => "Configure",
		settings_ai_providers_empty: () => "No AI providers configured yet.",
		settings_ai_providers_enabled: () => "Enabled",
		settings_ai_providers_enabled_models_count: ({ count }: Record<string, string>) =>
			`${count} enabled`,
		settings_ai_providers_error: () => "Could not load AI providers",
		settings_ai_providers_expand_all: () => "Expand all",
		settings_ai_providers_filter_all: () => "All",
		settings_ai_providers_filter_audio: () => "Audio",
		settings_ai_providers_filter_chat: () => "Chat",
		settings_ai_providers_filter_decision: () => "Decision",
		settings_ai_providers_filter_embedding: () => "Embedding",
		settings_ai_providers_filter_enabled: () => "Enabled only",
		settings_ai_providers_filter_image: () => "Image",
		settings_ai_providers_filter_multimodal: () => "Multimodal",
		settings_ai_providers_filter_reasoning: () => "Reasoning",
		settings_ai_providers_filter_video: () => "Video",
		settings_models_group_providers: () => "Providers",
		settings_ai_providers_group_none: () => "Flat",
		settings_ai_providers_group_type: () => "By type",
		settings_ai_providers_group_vendor: () => "By vendor",
		settings_ai_providers_kind: () => "Provider kind",
		settings_ai_providers_kind_anthropic: () => "Anthropic",
		settings_ai_providers_kind_gemini: () => "Google Gemini",
		settings_ai_providers_kind_openai: () => "OpenAI",
		settings_ai_providers_kind_openai_compatible: () => "OpenAI Compatible",
		settings_ai_providers_manage: () => "Manage",
		settings_ai_providers_manual_model: () => "Add model manually",
		settings_ai_providers_manual_model_placeholder: () =>
			"Model ID (e.g. gpt-4o, claude-sonnet-4-5)",
		settings_ai_providers_model_default: () => "Default",
		settings_ai_providers_model_details: () => "Details",
		settings_ai_providers_model_enabled: () => "Enable model",
		settings_ai_providers_model_hide_details: () => "Hide details",
		settings_ai_providers_model_remove: () => "Remove model",
		settings_ai_providers_model_type: () => "Model type",
		settings_ai_providers_models_empty: () => "No models yet.",
		settings_ai_providers_models_heading: () => "Models",
		settings_ai_providers_no_matches: () => "No models match the current filter.",
		settings_ai_providers_other_group: () => "Other",
		settings_ai_providers_profile_id: () => "Profile ID",
		settings_ai_providers_profile_name: () => "Display name",
		settings_ai_providers_profile_name_placeholder: () => "Optional friendly name",
		settings_ai_providers_save: () => "Save provider",
		settings_ai_providers_saving: () => "Saving…",
		settings_ai_providers_search_placeholder: () => "Filter models…",
		settings_ai_providers_select_all: () => "Select all filtered",
		settings_ai_providers_status_configured: () => "Configured",
		settings_ai_providers_status_disabled: () => "Disabled",
		settings_ai_providers_status_missing_key: () => "API Key Missing",
		settings_ai_providers_status_no_enabled_models: () => "No models enabled",
		settings_ai_providers_title: () => "AI Providers",
		settings_ai_providers_validation_base_url: () => "Invalid Base URL",
		settings_ai_providers_validation_id: () => "Invalid Profile ID",
		toast_settings_save_failed: () => "Could not save settings",
		toast_settings_saved: () => "Settings saved",
	},
}));

mock.module("@/lib/api", () => {
	const procedure = {
		key: () => ["admin"],
		mutationOptions: () => ({ mutationFn: async () => undefined, mutationKey: ["admin"] }),
		queryOptions: () => ({ queryFn: async () => undefined, queryKey: ["admin"] }),
	};
	return {
		client: {},
		orpc: {
			admin: {
				aiProviders: {
					delete: procedure,
					discoverModels: procedure,
					list: procedure,
					upsert: procedure,
				},
				key: () => ["admin"],
				modelRouting: { get: procedure },
				settings: { get: procedure },
			},
		},
	};
});

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useOptionalToast: () => null,
	useToast: () => ({
		dismiss: () => {},
		error: () => "",
		info: () => "",
		loading: () => "",
		success: () => "",
		warning: () => "",
	}),
}));

const { ProviderRow, providerProblem } = await import("./ai-provider-cards.tsx");
const { ProviderEditor } = await import("./provider-editor.tsx");

function makeProfile(overrides: Partial<AiProviderProfilePublic> = {}): AiProviderProfilePublic {
	return {
		apiKeySource: "stored",
		apiMode: "inherit",
		configured: true,
		enabled: true,
		enabledModelCount: 1,
		hasApiKey: true,
		id: "default",
		kind: "openai",
		models: [
			{
				apiMode: "inherit",
				capabilities: [],
				classifierApi: "chat",
				contextWindow: 128_000,
				defaultReasoningLevel: "medium",
				enabled: true,
				id: "gpt-4o",
				maxOutputTokens: 4_096,
				modelType: "chat",
				reasoningLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
				supportsAudio: false,
				supportsAudioOutput: false,
				supportsImage: true,
				supportsImageGeneration: false,
				supportsReasoning: false,
				supportsSidechat: true,
				supportsTools: true,
				supportsTranscribe: false,
				supportsTts: false,
				supportsVideoGeneration: false,
				supportsVideoInput: false,
			},
		],
		providerId: "openai",
		...overrides,
	};
}

describe("ai provider cards", () => {
	test("reports only unhealthy provider states", () => {
		expect(providerProblem({ configured: true, enabled: true, hasApiKey: true })).toBeNull();
		expect(providerProblem({ configured: false, enabled: true, hasApiKey: false })).toEqual({
			label: "API Key Missing",
			tone: "terra",
		});
		expect(providerProblem({ configured: false, enabled: true, hasApiKey: true })).toEqual({
			label: "No models enabled",
			tone: "amber",
		});
		expect(providerProblem({ configured: false, enabled: false, hasApiKey: true })?.label).toBe(
			"Disabled",
		);
	});

	test("renders a provider row with name, model count, and a manage button", () => {
		const healthy = renderToStaticMarkup(
			<ProviderRow
				disabled={false}
				profile={makeProfile({ name: "Gateway" })}
				onManage={() => {}}
			/>,
		);
		expect(healthy).toContain("Gateway");
		expect(healthy).toContain("1 enabled");
		expect(healthy).toContain("Manage");
		expect(healthy).not.toContain("Configured");
		const broken = renderToStaticMarkup(
			<ProviderRow
				disabled={false}
				profile={makeProfile({ configured: false, hasApiKey: false, kind: "gemini" })}
				onManage={() => {}}
			/>,
		);
		expect(broken).toContain("Google Gemini");
		expect(broken).toContain("API Key Missing");
		expect(broken).toContain("text-destructive");
	});

	test("renders the OpenAI-compatible profile editor with API mode and model list", () => {
		const html = renderToStaticMarkup(
			<ProviderEditor
				busy={false}
				profile={makeProfile({
					apiKeySource: "env",
					apiMode: "openai-responses",
					baseUrl: "https://gateway.example/v1",
					kind: "openai-compatible",
					name: "Gateway",
					providerId: "openai-compatible",
				})}
				onDiscover={async () => ({ models: [], skippedCount: 0, warnings: [] })}
				onSave={async () => {}}
			/>,
		);
		expect(html).toContain("Gateway");
		expect(html).toContain("openai-compatible");
		expect(html).toContain("API mode");
		expect(html).toContain("Discover models");
		expect(html).toContain("gpt-4o");
		expect(html).not.toContain("Save provider");
		expect(html).toContain("Using environment variable — enter key to override");
	});

	test("shows SaveBar with save action for a dirty or new provider profile", () => {
		const html = renderToStaticMarkup(
			<ProviderEditor
				busy={false}
				isNew
				profile={makeProfile({
					kind: "openai-compatible",
					name: "Gateway",
					providerId: "openai-compatible",
				})}
				onDiscover={async () => ({ models: [], skippedCount: 0, warnings: [] })}
				onSave={async () => {}}
			/>,
		);
		expect(html).toContain('data-slot="save-bar"');
		expect(html).toContain("Save provider");
		expect(html).toContain("Discard");
	});

	test("omits OpenAI API mode selector for Anthropic and Gemini profiles", () => {
		const html = renderToStaticMarkup(
			<ProviderEditor
				busy={false}
				profile={makeProfile({
					kind: "anthropic",
					providerId: "anthropic",
				})}
				onDiscover={async () => ({ models: [], skippedCount: 0, warnings: [] })}
				onSave={async () => {}}
			/>,
		);
		expect(html).toContain("Anthropic");
		expect(html).not.toContain("API mode");
		expect(html).toContain("Stored key is set — leave blank to keep");
	});
});
