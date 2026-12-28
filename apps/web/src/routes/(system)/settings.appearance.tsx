import { createFileRoute } from "@tanstack/react-router";
import { Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useId, useState } from "react";
import {
	PageHeader,
	PreferenceRow,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
} from "@tsukaima/ui";
import { applyLocale } from "@/lib/locale";
import {
	applyThemePreference,
	getThemePreference,
	subscribeTheme,
	type ThemePreference,
} from "@/lib/theme";
import { m } from "@/paraglide/messages";
import { getLocale, locales, toLocale, type Locale } from "@/paraglide/runtime";
import { RunCardRow } from "./_modules/run-card-row";

const LOCALE_LABELS: Record<Locale, string> = {
	en: "English",
	"zh-cn": "简体中文",
};

function SettingsAppearancePage() {
	const [locale, setLocaleState] = useState<Locale>(() => getLocale());
	const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
	const languageId = useId();

	useEffect(() => subscribeTheme(() => setTheme(getThemePreference())), []);

	const changeTheme = (next: ThemePreference) => {
		setTheme(next);
		applyThemePreference(next);
	};

	const changeLocale = (value: string) => {
		const next = toLocale(value);
		if (next === undefined || next === locale) return;
		setLocaleState(next);
		applyLocale(next);
	};

	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.shell_settings_browser()} />
			<div className="flex flex-col gap-7">
				<SettingsGroup title={m.settings_appearance_label()}>
					<PreferenceRow label={m.settings_theme_label()}>
						<SegmentedControl
							size="sm"
							value={theme}
							onValueChange={changeTheme}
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
					<PreferenceRow label={m.settings_language_label()} htmlFor={languageId}>
						<Select value={locale} onValueChange={changeLocale}>
							<SelectTrigger id={languageId} className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{locales.map((value) => (
									<SelectItem key={value} value={value}>
										{LOCALE_LABELS[value]}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</PreferenceRow>
				</SettingsGroup>
				<SettingsGroup title={m.settings_group_session()}>
					<RunCardRow />
				</SettingsGroup>
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/appearance")({
	component: SettingsAppearancePage,
});
