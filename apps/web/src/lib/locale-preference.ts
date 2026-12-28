export type StoredLocalePreference = "browser" | "en" | "zh-cn";

function isLocale(value: string | null): value is "en" | "zh-cn" {
	return value === "en" || value === "zh-cn";
}

/**
 * Releases before the preference existed stored only the runtime locale. A browser that has one
 * keeps the language it was showing; only a browser with neither value follows its own language.
 */
export function resolveStoredPreference(
	preference: string | null,
	runtimeLocale: string | null,
): StoredLocalePreference {
	if (preference === "browser" || isLocale(preference)) return preference;
	return isLocale(runtimeLocale) ? runtimeLocale : "browser";
}
