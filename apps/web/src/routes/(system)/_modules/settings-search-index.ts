import { m } from "@/paraglide/messages";

export type SettingsRoutePath =
	| "/settings/models"
	| "/settings/sessions"
	| "/settings/personas"
	| "/settings/tools"
	| "/settings/system"
	| "/settings/appearance";

export interface SettingsSearchEntry {
	readonly id: string;
	readonly to: SettingsRoutePath;
	readonly title: () => string;
	readonly group: () => string;
	readonly field?: string;
	readonly matchText: () => readonly string[];
}

/**
 * Static index of settings pages, group titles, and field labels shared between
 * the Settings sidebar search (P-SE-01) and the command palette (P-SH-12).
 */
export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
	{
		id: "settings:models",
		to: "/settings/models",
		title: () => m.shell_settings_models(),
		group: () => m.shell_settings_group_tsukaima(),
		matchText: () => [
			m.settings_models_group_providers(),
			m.settings_models_group_talking(),
			m.settings_models_group_background(),
			m.settings_models_group_media(),
			m.settings_models_group_decision(),
			m.settings_models_group_device(),
			m.settings_models_group_vector(),
			m.settings_models_group_usage(),
			m.settings_models_plugins_title(),
			m.settings_models_plugins_section(),
		],
	},
	{
		id: "settings:models:chat",
		to: "/settings/models",
		title: () => m.settings_models_role_chat(),
		group: () => m.shell_settings_models(),
		field: "chat",
		matchText: () => [m.settings_chat_effort_label(), m.settings_models_role_workspace()],
	},
	{
		id: "settings:models:gate",
		to: "/settings/models",
		title: () => m.settings_gate_model_label(),
		group: () => m.shell_settings_models(),
		field: "gate",
		matchText: () => [
			m.settings_sidechat_model_label(),
			m.settings_memory_model_label(),
			m.settings_hygiene_model_label(),
		],
	},
	{
		id: "settings:models:decision-fast",
		to: "/settings/models",
		title: () => m.settings_models_role_decision_fast(),
		group: () => m.shell_settings_models(),
		field: "decision.fast",
		matchText: () => [
			m.settings_models_role_embedding(),
			m.settings_models_role_media_understand(),
		],
	},
	{
		id: "settings:sessions",
		to: "/settings/sessions",
		title: () => m.shell_settings_sessions(),
		group: () => m.shell_settings_group_tsukaima(),
		matchText: () => [m.settings_group_session()],
	},
	{
		id: "settings:personas",
		to: "/settings/personas",
		title: () => m.shell_settings_personas(),
		group: () => m.shell_settings_group_tsukaima(),
		matchText: () => [],
	},
	{
		id: "settings:tools",
		to: "/settings/tools",
		title: () => m.shell_settings_tools(),
		group: () => m.shell_settings_group_tsukaima(),
		matchText: () => [],
	},
	{
		id: "settings:system",
		to: "/settings/system",
		title: () => m.shell_settings_system(),
		group: () => m.shell_settings_group_system(),
		matchText: () => [
			m.shell_settings_logs(),
			m.settings_log_level_label(),
			m.hygiene_title(),
			m.hygiene_settings_title(),
			m.hygiene_runs_title(),
			m.github_title(),
			m.github_runs(),
			m.github_pulls(),
		],
	},
	{
		id: "settings:appearance",
		to: "/settings/appearance",
		title: () => m.shell_settings_browser(),
		group: () => m.shell_settings_group_browser(),
		matchText: () => [
			m.settings_appearance_label(),
			m.settings_theme_label(),
			m.settings_language_label(),
			m.settings_browser_run_detail(),
			m.settings_browser_account(),
			m.settings_group_session(),
		],
	},
];

export function searchSettingsEntries(query: string): readonly SettingsSearchEntry[] {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return [];
	return SETTINGS_SEARCH_INDEX.filter((entry) => {
		if (entry.title().toLowerCase().includes(needle)) return true;
		if (entry.group().toLowerCase().includes(needle)) return true;
		return entry.matchText().some((text) => text.toLowerCase().includes(needle));
	});
}

export function searchSettingsPages(query: string): readonly SettingsSearchEntry[] {
	const needle = query.trim().toLowerCase();
	const pages = SETTINGS_SEARCH_INDEX.filter((entry) => entry.field === undefined);
	if (needle.length === 0) return pages;
	return pages.filter((entry) => {
		if (entry.title().toLowerCase().includes(needle)) return true;
		if (entry.group().toLowerCase().includes(needle)) return true;
		return entry.matchText().some((text) => text.toLowerCase().includes(needle));
	});
}
