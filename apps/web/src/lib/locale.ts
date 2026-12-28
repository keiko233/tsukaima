import { getLocale, localStorageKey, setLocale, type Locale } from "@/paraglide/runtime";
import { resolveStoredPreference } from "./locale-preference";

export type LocalePreference = "browser" | Locale;

const LOCALE_PREFERENCE_KEY = "tsukaima.webui.locale-pref";

function documentLanguage(locale: Locale): string {
	return locale === "zh-cn" ? "zh-CN" : "en";
}

export function resolveBrowserLocale(): Locale {
	if (typeof navigator === "undefined") return "en";
	const candidates =
		Array.isArray(navigator.languages) && navigator.languages.length > 0
			? navigator.languages
			: [navigator.language];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.toLowerCase().startsWith("zh")) {
			return "zh-cn";
		}
	}
	return "en";
}

export function getLocalePreference(): LocalePreference {
	try {
		return resolveStoredPreference(
			window.localStorage.getItem(LOCALE_PREFERENCE_KEY),
			window.localStorage.getItem(localStorageKey),
		);
	} catch {
		return "browser";
	}
}

export function initializeLocale(): void {
	const pref = getLocalePreference();
	try {
		// The runtime stores every locale it resolves, so record the preference before it does.
		window.localStorage.setItem(LOCALE_PREFERENCE_KEY, pref);
	} catch {
		// Private mode or blocked storage; the preference is resolved again on the next load.
	}
	const effective = pref === "browser" ? resolveBrowserLocale() : pref;
	document.documentElement.lang = documentLanguage(effective);
	if (getLocale() !== effective) {
		setLocale(effective, { reload: false });
	}
}

export function applyLocale(locale: Locale): void {
	try {
		window.localStorage.setItem(LOCALE_PREFERENCE_KEY, locale);
	} catch {
		// Private mode or blocked storage; caller surfaces the warning banner.
	}
	document.documentElement.lang = documentLanguage(locale);
	setLocale(locale);
}

export function applyLocalePreference(preference: LocalePreference): void {
	if (preference === "browser") {
		try {
			window.localStorage.setItem(LOCALE_PREFERENCE_KEY, "browser");
		} catch {
			// Private mode or blocked storage; caller surfaces the warning banner.
		}
		const resolved = resolveBrowserLocale();
		document.documentElement.lang = documentLanguage(resolved);
		setLocale(resolved);
		return;
	}
	applyLocale(preference);
}
