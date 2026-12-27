import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	applyThemePreference,
	getThemePreference,
	initializeTheme,
	resolveTheme,
	subscribeTheme,
} from "./theme.ts";

class FakeStorage {
	private readonly data = new Map<string, string>();
	getItem(key: string): string | null {
		return this.data.get(key) ?? null;
	}
	setItem(key: string, value: string): void {
		this.data.set(key, value);
	}
	removeItem(key: string): void {
		this.data.delete(key);
	}
	clear(): void {
		this.data.clear();
	}
}

describe("theme preference (F-COL-07)", () => {
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalLocalStorage = globalThis.localStorage;

	let storage: FakeStorage;
	let matchesDark: boolean;
	let mediaListeners: Set<() => void>;
	let classes: Set<string>;
	let colorScheme: string;
	let disposeTheme: (() => void) | null = null;

	beforeEach(() => {
		storage = new FakeStorage();
		matchesDark = false;
		mediaListeners = new Set();
		classes = new Set();
		colorScheme = "";

		Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: {
				documentElement: {
					classList: {
						toggle: (name: string, force: boolean) => {
							if (force) classes.add(name);
							else classes.delete(name);
						},
						contains: (name: string) => classes.has(name),
					},
					style: {
						set colorScheme(value: string) {
							colorScheme = value;
						},
						get colorScheme() {
							return colorScheme;
						},
					},
				},
			},
		});
		Object.defineProperty(globalThis, "window", {
			configurable: true,
			value: {
				matchMedia: () => ({
					get matches() {
						return matchesDark;
					},
					addEventListener: (_event: string, listener: () => void) => {
						mediaListeners.add(listener);
					},
					removeEventListener: (_event: string, listener: () => void) => {
						mediaListeners.delete(listener);
					},
				}),
			},
		});
	});

	afterEach(() => {
		disposeTheme?.();
		disposeTheme = null;
		Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
		Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: originalLocalStorage,
		});
	});

	test("defaults to system and stores no value for system", () => {
		expect(getThemePreference()).toBe("system");
		matchesDark = true;
		disposeTheme = initializeTheme();
		expect(classes.has("dark")).toBe(true);
		expect(colorScheme).toBe("dark");
		expect(storage.getItem("tsukaima.webui.theme")).toBeNull();
	});

	test("follows prefers-color-scheme live while on system", () => {
		disposeTheme = initializeTheme();
		expect(classes.has("dark")).toBe(false);
		expect(colorScheme).toBe("light");

		let notifications = 0;
		const unsubscribe = subscribeTheme(() => {
			notifications += 1;
		});

		matchesDark = true;
		for (const listener of mediaListeners) listener();
		expect(classes.has("dark")).toBe(true);
		expect(colorScheme).toBe("dark");
		expect(notifications).toBe(1);

		applyThemePreference("light");
		expect(storage.getItem("tsukaima.webui.theme")).toBe("light");
		expect(classes.has("dark")).toBe(false);
		expect(colorScheme).toBe("light");

		matchesDark = true;
		for (const listener of mediaListeners) listener();
		expect(classes.has("dark")).toBe(false);
		expect(colorScheme).toBe("light");

		applyThemePreference("system");
		expect(storage.getItem("tsukaima.webui.theme")).toBeNull();
		expect(resolveTheme()).toBe("dark");
		expect(classes.has("dark")).toBe(true);
		expect(colorScheme).toBe("dark");

		unsubscribe();
	});
});
