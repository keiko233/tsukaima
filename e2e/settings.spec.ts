import { expect, test } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";

test.describe("settings sections", () => {
	test("navigates models, sessions, personas, tools, system, and appearance sections", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings");
		await expect(page).toHaveURL(/\/settings\/models$/u);
		const settingsNav = page.getByRole("navigation", { name: "Settings" });
		await expect(settingsNav).toBeVisible();

		for (const section of [
			{ heading: "Session defaults", path: "/settings/sessions" },
			{ heading: "Personas and prompts", path: "/settings/personas" },
			{ heading: "Tools and compression", path: "/settings/tools" },
			{ heading: "Appearance and language", path: "/settings/appearance" },
			{ heading: "Updates and maintenance", path: "/settings/system" },
		]) {
			await settingsNav.getByRole("link", { name: section.heading, exact: true }).click();
			await expect(page).toHaveURL(new RegExp(`${section.path.replaceAll("/", "\\/")}$`, "u"));
			await expect(page.getByRole("heading", { level: 1, name: section.heading })).toBeVisible();
		}

		await expect(page.getByText("Current version", { exact: true })).toBeVisible();
		await expect(page.getByText("Upstream version", { exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "Check for updates" })).toBeVisible();
		await expect(page.getByRole("heading", { name: "Upgrade history" })).toBeVisible();
		await expect(page.getByText("No upgrades have been started yet.").first()).toBeVisible();
		await expect(page.getByRole("button", { name: "Open logs" })).toBeVisible();
		await expect(page.locator("body")).not.toContainText("500");
		await expect(page.locator("body")).not.toContainText("Internal Server Error");

		expect(new URL(page.url()).pathname).toBe("/settings/system");
	});
});
