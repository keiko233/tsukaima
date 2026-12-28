"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import {
	PageHeader,
	SettingsGroup,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	PreferenceRow,
	SegmentedControl,
} from "@tsukaima/ui";
import { Monitor, Moon, Sun } from "lucide-react";
import { logLevels as LOG_LEVELS, orpc, type LogLevel } from "@/lib/api";
import { applyLocale } from "@/lib/locale";
import {
	applyThemePreference,
	getThemePreference,
	subscribeTheme,
	type ThemePreference,
} from "@/lib/theme";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { getLocale, locales, toLocale, type Locale } from "@/paraglide/runtime";
import { RunCardRow } from "./run-card-row";

const LOCALE_LABELS: Record<Locale, string> = {
	en: "English",
	"zh-cn": "简体中文",
};

function useTheme(): [ThemePreference, (theme: ThemePreference) => void] {
	const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
	useEffect(() => subscribeTheme(() => setTheme(getThemePreference())), []);
	const change = (next: ThemePreference) => {
		setTheme(next);
		applyThemePreference(next);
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
			<Select
				value={value}
				onValueChange={onValueChange}
				{...(disabled === undefined ? {} : { disabled })}
			>
				<SelectTrigger id={id} className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>{children}</SelectContent>
			</Select>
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
			<div className="flex flex-col gap-6">
				<PageHeader title={m.settings_tab_general()} meta={[m.settings_general_description()]} />
				<p role="alert" className="text-base text-destructive">
					{settingsQuery.error.message}
				</p>
			</div>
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
		<div className="flex flex-col gap-6">
			<PageHeader title={m.settings_tab_general()} meta={[m.settings_general_description()]} />
			<div className="flex flex-col gap-7">
				<SettingsGroup title={m.settings_appearance_label()}>
					<PreferenceRow label={m.settings_theme_label()}>
						<SegmentedControl
							size="sm"
							value={theme}
							onValueChange={setTheme}
							aria-label={m.settings_theme_label()}
							options={[
								{
									value: "system",
									label: (
										<span className="inline-flex items-center gap-1.5">
											<Monitor aria-hidden="true" className="size-3.5" />
											{m.settings_theme_system()}
										</span>
									),
								},
								{
									value: "light",
									label: (
										<span className="inline-flex items-center gap-1.5">
											<Sun aria-hidden="true" className="size-3.5" />
											{m.settings_theme_light()}
										</span>
									),
								},
								{
									value: "dark",
									label: (
										<span className="inline-flex items-center gap-1.5">
											<Moon aria-hidden="true" className="size-3.5" />
											{m.settings_theme_dark()}
										</span>
									),
								},
							]}
						/>
					</PreferenceRow>
					<SelectRow label={m.settings_language_label()} value={locale} onValueChange={changeLocale}>
						{locales.map((value) => (
							<SelectItem key={value} value={value}>
								{LOCALE_LABELS[value]}
							</SelectItem>
						))}
					</SelectRow>
				</SettingsGroup>
				<SettingsGroup title={m.settings_group_session()}>
					<RunCardRow />
				</SettingsGroup>
				<SettingsGroup title={m.settings_group_system()}>
					<SelectRow
						disabled={updateSettings.isPending}
						label={m.settings_log_level_label()}
						value={settings?.logLevel ?? "info"}
						onValueChange={(value) => updateSettings.mutate({ logLevel: value as LogLevel })}
					>
						{LOG_LEVELS.map((level) => (
							<SelectItem key={level} value={level}>
								{level}
							</SelectItem>
						))}
					</SelectRow>
				</SettingsGroup>
			</div>
		</div>
	);
}
