import { expect, test } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";

test.describe("app shell", () => {
	test("stays fixed when a short pane cannot fit the navigation rail", async ({ page }) => {
		const height = 320;
		await page.setViewportSize({ width: 1280, height });
		await openAuthenticatedPage(page, "/library/stickers");

		const shell = page.locator("body > #root > div").first();
		await expect(shell).toHaveCSS("height", `${height}px`);

		const rail = page.getByRole("navigation", { name: "Main navigation" });
		await rail.getByRole("link", { name: "Settings" }).focus();
		await expect(rail.getByRole("link", { name: "Settings" })).toBeInViewport();
		await expect(page.getByRole("navigation", { name: "Library" })).toBeInViewport();

		await expect(shell).toHaveJSProperty("clientHeight", height);
		await expect(shell).toHaveJSProperty("scrollHeight", height);
		await expect(shell).toHaveJSProperty("scrollTop", 0);
	});
});
