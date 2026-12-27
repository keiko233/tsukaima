import { describe, expect, test } from "bun:test";
import {
	BOTTOM_CHROME_VARS,
	clearBottomChromeHeight,
	getBottomChromeOffsetCss,
	setBottomChromeHeight,
} from "./bottom-chrome.ts";

describe("bottom-chrome", () => {
	test("formats combined offset CSS expression with tab bar, save bar, and gap", () => {
		expect(getBottomChromeOffsetCss(20)).toBe(
			`calc(var(${BOTTOM_CHROME_VARS["tab-bar"]}, 0px) + var(${BOTTOM_CHROME_VARS["save-bar"]}, 0px) + 20px)`,
		);
	});

	test("tracks max height per slot and removes CSS variables on cleanup", () => {
		const prevDocument = (globalThis as { document?: unknown }).document;
		const props = new Map<string, string>();
		(globalThis as { document?: unknown }).document = {
			documentElement: {
				style: {
					setProperty: (name: string, value: string) => {
						props.set(name, value);
					},
					removeProperty: (name: string) => {
						props.delete(name);
					},
				},
			},
		};
		try {
			setBottomChromeHeight("tab-bar", "rail", 60.2);
			expect(props.get(BOTTOM_CHROME_VARS["tab-bar"])).toBe("61px");

			setBottomChromeHeight("save-bar", "bar-a", 48);
			setBottomChromeHeight("save-bar", "bar-b", 64);
			expect(props.get(BOTTOM_CHROME_VARS["save-bar"])).toBe("64px");

			clearBottomChromeHeight("save-bar", "bar-b");
			expect(props.get(BOTTOM_CHROME_VARS["save-bar"])).toBe("48px");

			clearBottomChromeHeight("save-bar", "bar-a");
			expect(props.has(BOTTOM_CHROME_VARS["save-bar"])).toBe(false);

			clearBottomChromeHeight("tab-bar", "rail");
			expect(props.has(BOTTOM_CHROME_VARS["tab-bar"])).toBe(false);
		} finally {
			clearBottomChromeHeight("save-bar", "bar-a");
			clearBottomChromeHeight("save-bar", "bar-b");
			clearBottomChromeHeight("tab-bar", "rail");
			if (prevDocument === undefined) {
				delete (globalThis as { document?: unknown }).document;
			} else {
				(globalThis as { document?: unknown }).document = prevDocument;
			}
		}
	});
});
