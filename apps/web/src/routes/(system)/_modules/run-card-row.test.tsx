import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/paraglide/messages", () => ({
	m: {
		settings_run_card_collapsed: () => "Collapsed",
		settings_run_card_current: () => "Current step only",
		settings_run_card_expanded: () => "Expanded",
		settings_run_card_label: () => "Run cards open as",
	},
}));

const { RunCardRow, changeRunCardDefault } = await import("./run-card-row.tsx");
const { getRunCardDefault } = await import("@/lib/run-card-preference");

const store = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

beforeEach(() => {
	store.clear();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
		},
	});
});

afterEach(() => {
	if (original === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
	else Object.defineProperty(globalThis, "localStorage", original);
});

describe("run card row", () => {
	test("shows the stored default and writes a new choice to the preference", () => {
		expect(getRunCardDefault()).toBe("expanded");
		changeRunCardDefault("collapsed");
		expect(getRunCardDefault()).toBe("collapsed");
		// Server rendering always uses the "expanded" snapshot; the hook re-reads on the client.
		const html = renderToStaticMarkup(<RunCardRow />);
		expect(html).toContain("Run cards open as");
		expect(html).toContain("Expanded");
	});

	test("ignores unknown values", () => {
		changeRunCardDefault("current");
		changeRunCardDefault("nonsense");
		expect(getRunCardDefault()).toBe("current");
	});
});
