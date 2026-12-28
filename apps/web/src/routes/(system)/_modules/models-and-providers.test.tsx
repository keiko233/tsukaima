import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiProviderProfilePublic, ModelCatalogEntry, ModelRoleRouting } from "@tsukaima/contracts";

const mockMessages: Record<string, (...args: never[]) => string> = {
		cancel: () => "Cancel",
		close: () => "Close",
		effort_default: () => "Default",
		effort_high: () => "High",
		effort_low: () => "Low",
		effort_max: () => "Max",
		effort_medium: () => "Medium",
		effort_minimal: () => "Minimal",
		effort_off: () => "Off",
		effort_xhigh: () => "Extra high",
		github_pulls: () => "Pull requests",
		github_runs: () => "GitHub runs",
		github_title: () => "GitHub",
		hygiene_runs_title: () => "Hygiene runs",
		hygiene_settings_title: () => "Hygiene schedule",
		hygiene_title: () => "Data hygiene",
		settings_ai_providers_api_key: () => "密钥",
		settings_ai_providers_api_key_cleared: () => "Key will be cleared on save",
		settings_ai_providers_api_key_empty_placeholder: () => "Enter API key",
		settings_ai_providers_api_key_env_placeholder: () => "Using environment variable",
		settings_ai_providers_api_key_keep: () => "Keep current key",
		settings_ai_providers_cancel: () => "Cancel",
		settings_ai_providers_enabled_models_count: ({ count }: Record<string, string>) =>
			`${count} enabled`,
		settings_ai_providers_status_disabled: () => "Disabled",
		settings_ai_providers_status_missing_key: () => "API Key Missing",
		settings_ai_providers_status_no_enabled_models: () => "No models enabled",
		settings_appearance_label: () => "Appearance",
		settings_browser_account: () => "Account",
		settings_browser_run_detail: () => "Run detail",
		settings_chat_effort_label: () => "Chat reasoning effort",
		settings_gate_model_label: () => "Conversation gate model",
		settings_group_session: () => "Conversations",
		settings_hygiene_model_label: () => "Data hygiene model",
		settings_language_label: () => "Language",
		settings_log_level_label: () => "Log level",
		settings_memory_model_label: () => "Memory consolidation model",
		settings_models_add_fallback: () => "Add fallback",
		settings_models_calls_one: ({ count }: Record<string, string>) => `${count} call`,
		settings_models_calls_other: ({ count }: Record<string, string>) => `${count} calls`,
		settings_models_default_with_model: ({ model }: Record<string, string>) => `Default (${model})`,
		settings_models_fallback_more: ({ count, first }: Record<string, string>) =>
			`${first} +${count}`,
		settings_models_fast_not_vision: () => "The resolved model is not vision-capable.",
		settings_models_group_background: () => "Background decisions",
		settings_models_group_decision: () => "Decision & background",
		settings_models_group_device: () => "Device control",
		settings_models_group_media: () => "Images, voice and more",
		settings_models_group_providers: () => "Providers",
		settings_models_group_talking: () => "Talking and working",
		settings_models_group_usage: () => "Usage",
		settings_models_group_vector: () => "Vector & multimodal",
		settings_models_matching_only: () => "Matching only",
		settings_models_move_down: () => "Move down",
		settings_models_move_up: () => "Move up",
		settings_models_none: () => "—",
		settings_models_panel_effort: () => "Reasoning effort",
		settings_models_panel_effort_high: () => "High",
		settings_models_panel_effort_hint: () => "Higher effort is slower and costs more.",
		settings_models_panel_effort_low: () => "Low",
		settings_models_panel_effort_medium: () => "Medium",
		settings_models_panel_effort_off: () => "Off",
		settings_models_panel_empty: () => "Select a row",
		settings_models_panel_order: () => "Tried in order",
		settings_models_panel_source: () => "Source",
		settings_models_panel_usage_cached: () => "Cached input",
		settings_models_panel_usage_calls: () => "Calls",
		settings_models_panel_usage_cost: () => "Estimated cost",
		settings_models_panel_usage_input: () => "Input tokens",
		settings_models_panel_usage_output: () => "Output tokens",
		settings_models_panel_use_default: () => "Use default",
		settings_models_plugins_section: () => "From plugins",
		settings_models_plugins_title: () => "Plugin models",
		settings_models_provider_disabled: () => "Disabled",
		settings_models_provider_no_key: () => "No key",
		settings_models_provider_no_models: () => "No models on",
		settings_models_provider_ready: () => "Ready",
		settings_models_remove_fallback: () => "Remove fallback",
		settings_models_role_chat: () => "Chat",
		settings_models_role_decision_fast: () => "Device Fast-Path vision model",
		settings_models_role_embedding: () => "Embedding model",
		settings_models_role_media_understand: () => "Media understanding",
		settings_models_role_workspace: () => "Workspace",
		settings_models_show_all: () => "Show all models",
		settings_models_source_active: () => "active conversation model",
		settings_models_source_catalog: () => "first catalog match",
		settings_models_source_native: () => "native decision backend",
		settings_models_source_policy: () => "from routing policy",
		settings_models_source_policy_fallback: () => "from a policy fallback",
		settings_models_source_runtime_setting: () => "from the runtime setting",
		settings_models_unavailable: () => "not offered for this role",
		settings_models_unresolved: () => "No model resolves for this role yet",
		settings_provider_endpoint_changed_key: () => "The address changed; enter the key again",
		settings_provider_key_clear: () => "Clear",
		settings_provider_key_note: () => "Stored on the server only; it is never shown again.",
		settings_provider_key_replace: () => "Replace",
		settings_provider_key_saved: () => "Saved",
		settings_provider_checked_just_now: () => "Connected, checked just now",
		settings_provider_checked_minutes_one: ({ count }: Record<string, string>) =>
			`Connected, checked ${count} min ago`,
		settings_provider_checked_minutes_other: ({ count }: Record<string, string>) =>
			`Connected, checked ${count} min ago`,
		settings_provider_test_connection: () => "Test connection",
		settings_sidechat_model_label: () => "Sidechat model",
		settings_theme_label: () => "Theme",
		shell_settings_browser: () => "Appearance and language",
		shell_settings_group_browser: () => "This browser",
		shell_settings_group_system: () => "System",
		shell_settings_group_tsukaima: () => "Tsukaima",
		shell_settings_logs: () => "Logs",
		shell_settings_models: () => "Models",
		shell_settings_personas: () => "Personas and prompts",
		shell_settings_sessions: () => "Session defaults",
		shell_settings_system: () => "Updates and maintenance",
		shell_settings_tools: () => "Tools and compression",
		ui_status_bad: () => "Failed",
		ui_status_off: () => "Cancelled",
		ui_status_ok: () => "Done",
		ui_status_on: () => "Connected",
		ui_status_pause: () => "Paused",
		ui_status_plan: () => "Scheduled",
		ui_status_queue: () => "Queued",
		ui_status_run: () => "Running",
		ui_status_unknown: () => "Uncertain",
		policy_quiet_hours: () => "免打扰",
		ui_status_wait: () => "Needs you",
	};

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(mockMessages, {
		get: (target, key: string) => target[key] ?? (() => key),
	}),
}));

const {
	formatCallsCount,
	formatFallbackSummary,
	isFastNotVision,
	providerCardStatus,
} = await import("./model-routing-types.ts");
const {
	isStoredKeyEndpointChanged,
	draftFromProfile,
	formatCheckedAgo,
	normalizeEndpointUrl,
} = await import("./provider-draft.ts");
const { matchesProviderFilter, resolveDefaultProviderFilter } = await import(
	"./provider-model-table.tsx"
);
const { ProviderKeyField } = await import("./provider-key-field.tsx");
const { ModelUseInspector } = await import("./model-use-inspector.tsx");
const { searchSettingsEntries, searchSettingsPages } = await import("./settings-search-index.ts");
const { friendlyProviderName, modelOptionLabel } = await import(
	"../../_modules/policy/conversation-policy-fields.tsx"
);

function makeProfile(overrides: Partial<AiProviderProfilePublic> = {}): AiProviderProfilePublic {
	return {
		apiKeySource: "stored",
		apiMode: "inherit",
		configured: true,
		enabled: true,
		enabledModelCount: 3,
		hasApiKey: true,
		id: "default",
		kind: "openai",
		models: [],
		providerId: "openai",
		...overrides,
	};
}

describe("settings models helpers", () => {
	test("maps provider configuration states without claiming live connectivity (P-SE-03)", () => {
		expect(providerCardStatus(makeProfile())).toEqual({
			state: "on",
			badgeLabel: "Ready",
			line: "3 enabled",
		});
		expect(providerCardStatus(makeProfile({ enabled: false }))).toEqual({
			state: "off",
			badgeLabel: "Disabled",
			line: "Disabled",
		});
		expect(providerCardStatus(makeProfile({ configured: false, hasApiKey: false }))).toEqual({
			state: "bad",
			badgeLabel: "No key",
			line: "API Key Missing",
		});
		expect(providerCardStatus(makeProfile({ configured: false, hasApiKey: true }))).toEqual({
			state: "wait",
			badgeLabel: "No models on",
			line: "No models enabled",
		});
	});

	test("formats fallback summaries and call counts with _one plural", () => {
		expect(formatFallbackSummary([])).toBe("—");
		expect(formatFallbackSummary([{ providerId: "a", modelId: "m1" }])).toBe("m1");
		expect(
			formatFallbackSummary([
				{ providerId: "a", modelId: "m1" },
				{ providerId: "b", modelId: "m2" },
				{ providerId: "c", modelId: "m3" },
			]),
		).toBe("m1 +2");
		expect(formatCallsCount(1)).toBe("1 call");
		expect(formatCallsCount(42)).toBe("42 calls");
	});

	test("detects non-vision models on decision.fast", () => {
		const base: ModelRoleRouting = {
			capability: "decision.fast",
			eligible: [],
			fallbacks: [],
			unavailable: false,
			usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
		};
		expect(
			isFastNotVision({
				...base,
				resolved: { modelId: "m1", providerId: "p1", source: "active", visionCapable: false },
			}),
		).toBe(true);
		expect(
			isFastNotVision({
				...base,
				resolved: { modelId: "m1", providerId: "p1", source: "catalog", visionCapable: true },
			}),
		).toBe(false);
	});
});

describe("provider key field secret safety (P-SE-13)", () => {
	test("renders Saved indicator with Replace and Clear instead of any stored key text", () => {
		const html = renderToStaticMarkup(
			<ProviderKeyField
				id="k1"
				isNew={false}
				apiKeySource="stored"
				value=""
				replacing={false}
				clearStoredKey={false}
				busy={false}
				disconnected={false}
				discovering={false}
				testResult={null}
				onValueChange={() => {}}
				onToggleReplace={() => {}}
				onToggleClear={() => {}}
				onTestConnection={() => {}}
			/>,
		);
		expect(html).toContain("Saved");
		expect(html).toContain("Replace");
		expect(html).toContain("Clear");
		expect(html).toContain("Stored on the server only; it is never shown again.");
		expect(html).not.toContain('type="password"');
	});

	test("disables test connection and warns when stored key endpoint changes (P-SE-50)", () => {
		const profile = makeProfile({
			apiKeySource: "stored",
			kind: "openai-compatible",
			baseUrl: "https://saved.example/v1",
		});
		expect(
			isStoredKeyEndpointChanged(false, profile, {
				...draftFromProfile(profile),
				baseUrl: "https://SAVED.example:443/v1/",
			}),
		).toBe(false);
		expect(
			isStoredKeyEndpointChanged(false, profile, {
				...draftFromProfile(profile),
				baseUrl: "https://other.example/v1",
			}),
		).toBe(true);
		expect(
			normalizeEndpointUrl("https://API.example.com:443/v1/"),
		).toBe("https://api.example.com/v1");

		const html = renderToStaticMarkup(
			<ProviderKeyField
				id="k2"
				isNew={false}
				apiKeySource="stored"
				value=""
				replacing={false}
				requiresNewKey
				clearStoredKey={false}
				busy={false}
				disconnected={false}
				discovering={false}
				testResult={null}
				onValueChange={() => {}}
				onToggleReplace={() => {}}
				onToggleClear={() => {}}
				onTestConnection={() => {}}
			/>,
		);
		expect(html).toContain("The address changed; enter the key again");
		expect(html).toContain("disabled");
	});
});

describe("model use inspector", () => {
	test("renders ordered chain, reorder buttons, effort control, usage, source, and use default", () => {
		const catalog: ModelCatalogEntry[] = [
			{ capabilities: ["embedding"], id: "embed-1", name: "Embed 1", providerId: "p1" },
			{ capabilities: ["embedding"], id: "embed-2", name: "Embed 2", providerId: "p2" },
		];
		const html = renderToStaticMarkup(
			<ModelUseInspector
				catalog={catalog}
				disabled={false}
				row={{
					kind: "role",
					id: "embedding",
					group: "media",
					label: "Embedding model",
					hint: "Vectors",
					capability: "embedding",
					role: {
						capability: "embedding",
						eligible: catalog,
						primary: { providerId: "p1", modelId: "embed-1" },
						fallbacks: [{ providerId: "p2", modelId: "embed-2" }],
						resolved: { providerId: "p1", modelId: "embed-1", source: "policy" },
						unavailable: false,
						usage: { calls: 5, inputTokens: 1000, outputTokens: 20, costUsd: 0.42 },
					},
					policyMeta: { capability: "embedding", thinking: "low" },
				}}
				onUpdateSettingsThinking={() => {}}
				onSaveRolePolicy={() => {}}
				onClearRole={() => {}}
			/>,
		);
		expect(html).toContain("Tried in order");
		expect(html).toContain("Embed 1");
		expect(html).toContain("Embed 2");
		expect(html).toContain("Move up");
		expect(html).toContain("Move down");
		expect(html).toContain("Reasoning effort");
		expect(html).toContain("from routing policy");
		expect(html).toContain("$0.42");
		expect(html).toContain("Use default");
	});
});

describe("settings search index", () => {
	test("matches page names, group titles, and field labels (P-SE-01, S10)", () => {
		expect(searchSettingsEntries("gate").map((e) => e.id)).toContain("settings:models:gate");
		expect(searchSettingsEntries("密钥").map((e) => e.id)).toContain("settings:models:api-key");
		expect(searchSettingsEntries("免打扰").map((e) => e.id)).toContain(
			"settings:sessions:quiet-hours",
		);
		expect(searchSettingsPages("providers").map((e) => e.id)).toEqual(["settings:models"]);
		expect(searchSettingsEntries("nonexistent-xyz-123")).toEqual([]);
	});

	test("formats model labels as model name · provider name without raw provider ids (P-SE-48, S7)", () => {
		const names = new Map([["openai-compatible:primary", "主力提供商"]]);
		expect(
			modelOptionLabel(
				{ capabilities: [], id: "gpt-x", name: "主力模型", providerId: "openai-compatible:primary" },
				names,
			),
		).toBe("主力模型 · 主力提供商");
		expect(friendlyProviderName("openai-compatible:backup")).toBe("OpenAI (backup)");
		expect(friendlyProviderName("openai-compatible:backup")).not.toContain("openai-compatible:");
	});

	test("defaults provider filter to enabled and falls back to all when none enabled", () => {
		const baseModel = {
			apiMode: "inherit" as const,
			capabilities: [] as string[],
			contextWindow: 128_000,
			defaultReasoningLevel: "off" as const,
			enabled: false,
			id: "m-1",
			maxOutputTokens: 4_096,
			modelType: "chat" as const,
			reasoningLevels: ["off"] as const,
			supportsAudio: false,
			supportsAudioOutput: false,
			supportsImage: false,
			supportsImageGeneration: false,
			supportsReasoning: false,
			supportsSidechat: false,
			supportsTools: false,
			supportsTranscribe: false,
			supportsTts: false,
			supportsVideoGeneration: false,
			supportsVideoInput: false,
		};
		expect(resolveDefaultProviderFilter([baseModel])).toBe("all");
		expect(resolveDefaultProviderFilter([baseModel, { ...baseModel, id: "m-2", enabled: true }])).toBe(
			"enabled",
		);
		expect(matchesProviderFilter({ ...baseModel, supportsTools: true }, "tools")).toBe(true);
		expect(matchesProviderFilter({ ...baseModel, supportsTools: false }, "tools")).toBe(false);
		expect(matchesProviderFilter({ ...baseModel, supportsImage: true }, "vision")).toBe(true);
		expect(matchesProviderFilter({ ...baseModel, supportsImageGeneration: true }, "image-gen")).toBe(
			true,
		);
		expect(matchesProviderFilter({ ...baseModel, modelType: "embedding" }, "embedding")).toBe(true);
		expect(formatCheckedAgo(100_000, 110_000)).toBe("Connected, checked just now");
		expect(formatCheckedAgo(0, 60_000)).toBe("Connected, checked 1 min ago");
		expect(formatCheckedAgo(0, 180_000)).toBe("Connected, checked 3 min ago");
	});
});
