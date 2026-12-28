"use client";

import { useNavigate } from "@tanstack/react-router";
import { Cpu, Palette, RefreshCw, SlidersHorizontal, Sparkles, Wrench } from "lucide-react";
import { useMemo } from "react";
import type { PaletteItem } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import type { PaletteGroupResult } from "./types";

const MAX_SETTINGS = 5;

interface SettingsIndexEntry {
	readonly item: PaletteItem;
	readonly keywords: readonly string[];
}

export function buildSettingsPaletteItems(
	query: string,
	onNavigate: (
		to:
			| "/settings/models"
			| "/settings/sessions"
			| "/settings/personas"
			| "/settings/tools"
			| "/settings/system"
			| "/settings/appearance",
	) => void,
): PaletteItem[] {
	const entries: SettingsIndexEntry[] = [
		{
			item: {
				id: "settings:models",
				group: "settings",
				icon: <Cpu aria-hidden="true" />,
				title: m.shell_settings_models(),
				detail: m.shell_settings_group_tsukaima(),
				matched: true,
				run: () => onNavigate("/settings/models"),
			},
			keywords: [
				m.settings_models_group_decision(),
				m.settings_models_group_device(),
				m.settings_models_group_vector(),
				m.settings_models_group_providers(),
				m.settings_models_group_usage(),
				m.settings_models_plugins_title(),
			],
		},
		{
			item: {
				id: "settings:sessions",
				group: "settings",
				icon: <SlidersHorizontal aria-hidden="true" />,
				title: m.shell_settings_sessions(),
				detail: m.shell_settings_group_tsukaima(),
				matched: true,
				run: () => onNavigate("/settings/sessions"),
			},
			keywords: [m.settings_group_session()],
		},
		{
			item: {
				id: "settings:personas",
				group: "settings",
				icon: <Sparkles aria-hidden="true" />,
				title: m.shell_settings_personas(),
				detail: m.shell_settings_group_tsukaima(),
				matched: true,
				run: () => onNavigate("/settings/personas"),
			},
			keywords: [],
		},
		{
			item: {
				id: "settings:tools",
				group: "settings",
				icon: <Wrench aria-hidden="true" />,
				title: m.shell_settings_tools(),
				detail: m.shell_settings_group_tsukaima(),
				matched: true,
				run: () => onNavigate("/settings/tools"),
			},
			keywords: [],
		},
		{
			item: {
				id: "settings:system",
				group: "settings",
				icon: <RefreshCw aria-hidden="true" />,
				title: m.shell_settings_system(),
				detail: m.shell_settings_group_system(),
				matched: true,
				run: () => onNavigate("/settings/system"),
			},
			keywords: [
				m.shell_settings_logs(),
				m.hygiene_title(),
				m.hygiene_settings_title(),
				m.hygiene_runs_title(),
				m.github_title(),
				m.github_runs(),
				m.github_pulls(),
			],
		},
		{
			item: {
				id: "settings:appearance",
				group: "settings",
				icon: <Palette aria-hidden="true" />,
				title: m.shell_settings_browser(),
				detail: m.shell_settings_group_browser(),
				matched: true,
				run: () => onNavigate("/settings/appearance"),
			},
			keywords: [m.settings_appearance_label(), m.settings_group_session()],
		},
	];

	const needle = query.trim().toLowerCase();
	const filtered =
		needle.length === 0
			? entries
			: entries.filter(
					({ item, keywords }) =>
						item.title.toLowerCase().includes(needle) ||
						(item.detail?.toLowerCase().includes(needle) ?? false) ||
						keywords.some((keyword) => keyword.toLowerCase().includes(needle)),
				);
	return filtered.slice(0, MAX_SETTINGS).map((entry) => entry.item);
}

export function useSettingsPaletteProvider(query: string): PaletteGroupResult {
	const navigate = useNavigate();

	const items = useMemo<PaletteItem[]>(
		() => buildSettingsPaletteItems(query, (to) => void navigate({ to })),
		[query, navigate],
	);

	return { items, loading: false };
}
