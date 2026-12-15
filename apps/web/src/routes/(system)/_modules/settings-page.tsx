"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import {
	EditorialGroup,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	PreferenceRow,
	SegmentedControl,
} from "@tsukaima/ui";
import { Moon, Sun } from "lucide-react";
import { logLevels as LOG_LEVELS, orpc, type LogLevel } from "@/lib/api";
import { applyLocale } from "@/lib/locale";
import { applyTheme, type Theme } from "@/lib/theme";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { getLocale, locales, toLocale, type Locale } from "@/paraglide/runtime";
import { SystemPage } from "./page-header";
import { RunCardRow } from "./run-card-row";

const LOCALE_LABELS: Record<Locale, string> = {
	en: "English",
	"zh-cn": "简体中文",
};

function currentTheme(): Theme {
	if (typeof document === "undefined") return "light";
	return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function useTheme(): [Theme, (theme: Theme) => void] {
	const [theme, setTheme] = useState<Theme>(currentTheme);
	// The app rail owns the theme class; follow it so this control never goes stale.
	useEffect(() => {
		const observer = new MutationObserver(() => setTheme(currentTheme()));
		observer.observe(document.documentElement, { attributeFilter: ["class"], attributes: true });
		return () => observer.disconnect();
	}, []);
	const change = (next: Theme) => {
		setTheme(next);
		applyTheme(next);
	};
	return [theme, change];
}

function SelectRow({
	children,
	disabled,
	label,
	onValueChange,
	value,
}: {
	children: React.ReactNode;
	disabled?: boolean;
	label: string;
	onValueChange: (value: string) => void;
	value: string;
}) {
	const id = useId();
	return (
		<PreferenceRow label={label} htmlFor={id}>
			<EditorialSelect
				value={value}
				onValueChange={onValueChange}
				{...(disabled === undefined ? {} : { disabled })}
			>
				<EditorialSelectTrigger id={id} className="w-full">
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>{children}</EditorialSelectContent>
			</EditorialSelect>
		</PreferenceRow>
	);
}

export function SettingsPage() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const settingsQuery = useQuery(orpc.admin.settings.get.queryOptions());
	const updateSettings = useMutation(
		orpc.admin.settings.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.key() });
			},
		}),
	);
	const [locale, setLocaleState] = useState<Locale>(() => getLocale());
	const [theme, setTheme] = useTheme();

	if (settingsQuery.isError) {
		return (
			<SystemPage description={m.settings_general_description()} title={m.settings_tab_general()}>
				<p role="alert" className="text-sm text-destructive">
					{settingsQuery.error.message}
				</p>
			</SystemPage>
		);
	}

	const settings = settingsQuery.data;
	const changeLocale = (value: string) => {
		const next = toLocale(value);
		if (next === undefined || next === locale) return;
		setLocaleState(next);
		applyLocale(next);
	};

	return (
		<SystemPage description={m.settings_general_description()} title={m.settings_tab_general()}>
			<div className="flex flex-col gap-7">
				<EditorialGroup framed title={m.settings_appearance_label()}>
					<PreferenceRow label={m.settings_theme_label()}>
						<SegmentedControl
							size="sm"
							value={theme}
							onValueChange={setTheme}
							aria-label={m.settings_theme_label()}
							options={[
								{ value: "light", label: <Sun aria-hidden="true" className="size-3.5" /> },
								{ value: "dark", label: <Moon aria-hidden="true" className="size-3.5" /> },
							]}
						/>
					</PreferenceRow>
					<SelectRow label={m.settings_language_label()} value={locale} onValueChange={changeLocale}>
						{locales.map((value) => (
							<EditorialSelectItem key={value} value={value}>
								{LOCALE_LABELS[value]}
							</EditorialSelectItem>
						))}
					</SelectRow>
				</EditorialGroup>
				<EditorialGroup framed title={m.settings_group_session()}>
					<RunCardRow />
				</EditorialGroup>
				<EditorialGroup framed title={m.settings_group_system()}>
					<SelectRow
						disabled={updateSettings.isPending}
						label={m.settings_log_level_label()}
						value={settings?.logLevel ?? "info"}
						onValueChange={(value) => updateSettings.mutate({ logLevel: value as LogLevel })}
					>
						{LOG_LEVELS.map((level) => (
							<EditorialSelectItem key={level} value={level}>
								{level}
							</EditorialSelectItem>
						))}
					</SelectRow>
				</EditorialGroup>
			</div>
		</SystemPage>
	);
}
