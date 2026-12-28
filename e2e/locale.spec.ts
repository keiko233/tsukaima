import { expect, test } from "@playwright/test";
import { readStackRuntime } from "./stack.ts";

const PREFERENCE_KEY = "tsukaima.webui.locale-pref";
const RUNTIME_KEY = "PARAGLIDE_LOCALE";

test.describe("interface language in a Chinese browser", () => {
	test.use({ locale: "zh-CN" });

	test("follows the browser first and keeps a language chosen in an older release", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		await page.goto(stack.webUrl);
		const html = page.locator("html");
		await expect(html).toHaveAttribute("lang", "zh-CN");

		// An older release stored only the runtime locale.
		await page.evaluate(
			([preferenceKey, runtimeKey]) => {
				const { localStorage } = globalThis as unknown as {
					readonly localStorage: {
						removeItem: (key: string) => void;
						setItem: (key: string, value: string) => void;
					};
				};
				localStorage.removeItem(preferenceKey);
				localStorage.setItem(runtimeKey, "en");
			},
			[PREFERENCE_KEY, RUNTIME_KEY] as const,
		);
		await page.reload();
		await expect(html).toHaveAttribute("lang", "en");
		await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
	});
});
