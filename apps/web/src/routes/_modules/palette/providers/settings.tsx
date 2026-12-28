"use client";

import { useNavigate } from "@tanstack/react-router";
import { Cpu, Palette, RefreshCw, SlidersHorizontal, Sparkles, Wrench } from "lucide-react";
import { useMemo } from "react";
import type { PaletteItem } from "@tsukaima/ui";
import {
	searchSettingsPages,
	type SettingsRoutePath,
} from "../../../(system)/_modules/settings-search-index";
import type { PaletteGroupResult } from "./types";

const MAX_SETTINGS = 5;

function settingsIcon(to: SettingsRoutePath) {
	switch (to) {
		case "/settings/models":
			return <Cpu aria-hidden="true" />;
		case "/settings/sessions":
			return <SlidersHorizontal aria-hidden="true" />;
		case "/settings/personas":
			return <Sparkles aria-hidden="true" />;
		case "/settings/tools":
			return <Wrench aria-hidden="true" />;
		case "/settings/system":
			return <RefreshCw aria-hidden="true" />;
		case "/settings/appearance":
			return <Palette aria-hidden="true" />;
	}
}

export function buildSettingsPaletteItems(
	query: string,
	onNavigate: (to: SettingsRoutePath) => void,
): PaletteItem[] {
	return searchSettingsPages(query)
		.slice(0, MAX_SETTINGS)
		.map((entry) => ({
			id: entry.id,
			group: "settings" as const,
			icon: settingsIcon(entry.to),
			title: entry.title(),
			detail: entry.group(),
			matched: true,
			run: () => onNavigate(entry.to),
		}));
}

export function useSettingsPaletteProvider(query: string): PaletteGroupResult {
	const navigate = useNavigate();

	const items = useMemo<PaletteItem[]>(
		() => buildSettingsPaletteItems(query, (to) => void navigate({ to })),
		[query, navigate],
	);

	return { items, loading: false };
}
