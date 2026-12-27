"use client";

import { useNavigate } from "@tanstack/react-router";
import { Cpu, Palette, RefreshCw, SlidersHorizontal, Sparkles, Wrench } from "lucide-react";
import { useMemo } from "react";
import type { PaletteItem } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import type { PaletteGroupResult } from "./types";

const MAX_SETTINGS = 5;

export function useSettingsPaletteProvider(debouncedQuery: string): PaletteGroupResult {
	const navigate = useNavigate();

	const items = useMemo<PaletteItem[]>(() => {
		const entries: PaletteItem[] = [
			{
				id: "settings:models",
				group: "settings",
				icon: <Cpu aria-hidden="true" />,
				title: m.shell_settings_models(),
				detail: m.shell_settings_group_tsukaima(),
				run: () => void navigate({ to: "/settings/models" }),
			},
			{
				id: "settings:sessions",
				group: "settings",
				icon: <SlidersHorizontal aria-hidden="true" />,
				title: m.shell_settings_sessions(),
				detail: m.shell_settings_group_tsukaima(),
				run: () => void navigate({ to: "/settings/sessions" }),
			},
			{
				id: "settings:personas",
				group: "settings",
				icon: <Sparkles aria-hidden="true" />,
				title: m.shell_settings_personas(),
				detail: m.shell_settings_group_tsukaima(),
				run: () => void navigate({ to: "/settings/personas" }),
			},
			{
				id: "settings:tools",
				group: "settings",
				icon: <Wrench aria-hidden="true" />,
				title: m.shell_settings_tools(),
				detail: m.shell_settings_group_tsukaima(),
				run: () => void navigate({ to: "/settings/tools" }),
			},
			{
				id: "settings:system",
				group: "settings",
				icon: <RefreshCw aria-hidden="true" />,
				title: m.shell_settings_system(),
				detail: m.shell_settings_group_system(),
				run: () => void navigate({ to: "/settings/system" }),
			},
			{
				id: "settings:appearance",
				group: "settings",
				icon: <Palette aria-hidden="true" />,
				title: m.shell_settings_browser(),
				detail: m.shell_settings_group_browser(),
				run: () => void navigate({ to: "/settings/appearance" }),
			},
		];

		const needle = debouncedQuery.trim().toLowerCase();
		const filtered =
			needle.length === 0
				? entries
				: entries.filter(
						(entry) =>
							entry.title.toLowerCase().includes(needle) ||
							(entry.detail?.toLowerCase().includes(needle) ?? false),
					);
		return filtered.slice(0, MAX_SETTINGS);
	}, [debouncedQuery, navigate]);

	return { items, loading: false };
}
