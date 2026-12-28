import { describe, expect, test } from "bun:test";
import { resolveStoredPreference } from "./locale-preference";

describe("stored language preference", () => {
	test("keeps the language chosen before the preference existed", () => {
		expect(resolveStoredPreference(null, "zh-cn")).toBe("zh-cn");
		expect(resolveStoredPreference(null, "en")).toBe("en");
	});

	test("follows the browser when nothing valid is stored", () => {
		expect(resolveStoredPreference(null, null)).toBe("browser");
		expect(resolveStoredPreference("fr", "de")).toBe("browser");
	});

	test("prefers the stored preference over the runtime locale", () => {
		expect(resolveStoredPreference("browser", "en")).toBe("browser");
		expect(resolveStoredPreference("en", "zh-cn")).toBe("en");
	});
});
