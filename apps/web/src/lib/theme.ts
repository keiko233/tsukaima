const THEME_KEY = "tsukaima.webui.theme";
const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export type Theme = "light" | "dark";
export type ThemePreference = "system" | Theme;

const listeners = new Set<() => void>();
let cleanupMediaListener: (() => void) | null = null;

function systemPrefersDark(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return false;
	}
	return window.matchMedia(DARK_MEDIA_QUERY).matches;
}

export function getThemePreference(): ThemePreference {
	if (typeof localStorage === "undefined") return "system";
	const stored = localStorage.getItem(THEME_KEY);
	if (stored === "light" || stored === "dark") return stored;
	return "system";
}

export function resolveTheme(preference: ThemePreference = getThemePreference()): Theme {
	if (preference === "light" || preference === "dark") return preference;
	return systemPrefersDark() ? "dark" : "light";
}

export function getInitialTheme(): Theme {
	return resolveTheme(getThemePreference());
}

function applyResolvedTheme(theme: Theme): void {
	if (typeof document === "undefined") return;
	document.documentElement.classList.toggle("dark", theme === "dark");
	document.documentElement.style.colorScheme = theme;
}

function notifyListeners(): void {
	for (const listener of listeners) {
		listener();
	}
}

export function subscribeTheme(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function applyThemePreference(preference: ThemePreference): void {
	if (typeof localStorage !== "undefined") {
		if (preference === "system") {
			localStorage.removeItem(THEME_KEY);
		} else {
			localStorage.setItem(THEME_KEY, preference);
		}
	}
	applyResolvedTheme(resolveTheme(preference));
	notifyListeners();
}

export function applyTheme(theme: Theme): void {
	applyThemePreference(theme);
}

function syncTheme(): void {
	applyResolvedTheme(resolveTheme(getThemePreference()));
	notifyListeners();
}

export function initializeTheme(): () => void {
	syncTheme();

	cleanupMediaListener?.();
	cleanupMediaListener = null;

	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		const media = window.matchMedia(DARK_MEDIA_QUERY);
		const onChange = () => {
			if (getThemePreference() === "system") {
				syncTheme();
			}
		};
		media.addEventListener("change", onChange);
		cleanupMediaListener = () => {
			media.removeEventListener("change", onChange);
		};
	}

	return () => {
		cleanupMediaListener?.();
		cleanupMediaListener = null;
	};
}
