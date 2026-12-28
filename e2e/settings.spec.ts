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
		await expect(page.getByRole("heading", { level: 1, name: "Models" })).toBeVisible();
		await expect(page.getByText("Changes apply at once")).toBeVisible();
		await expect(page.getByText("Since server start")).toBeVisible();
		await expect(page.getByRole("heading", { name: "Providers" })).toBeVisible();
		await expect(page.getByRole("link", { name: "Add provider" }).first()).toBeVisible();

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

		await expect(page.getByRole("heading", { name: "Health" })).toBeVisible();
		await expect(page.getByText("Database", { exact: true })).toBeVisible();
		await expect(page.getByText("Clean-up", { exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "Check for updates" }).first()).toBeVisible();
		await page.getByRole("button", { name: "Advanced" }).click();
		await expect(page.getByRole("button", { name: "Open logs" })).toBeVisible();
		await expect(page.locator("body")).not.toContainText("500");
		await expect(page.locator("body")).not.toContainText("Internal Server Error");
	});

	test("sidebar search matches field labels and shows empty message (P-SE-01)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/models");
		const search = page.getByRole("searchbox", { name: "Search settings" });
		await search.fill("reply");
		const settingsNav = page.getByRole("navigation", { name: "Settings" });
		await expect(settingsNav.getByText("Whether to reply")).toBeVisible();
		await search.fill("quiet");
		await expect(settingsNav.getByText("Quiet hours")).toBeVisible();
		await search.fill("key");
		await expect(settingsNav.getByText("API key")).toBeVisible();
		await search.fill("nonexistent-setting-xyz");
		await expect(settingsNav.getByText("No setting matches")).toBeVisible();
		await search.press("Escape");
		await expect(settingsNav.getByRole("link", { name: "Models", exact: true })).toBeVisible();
	});

	test("new provider route shows draft SaveBar and secret-safe API key note (P-SE-13)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/models/providers/new");
		await expect(page.getByRole("heading", { level: 1, name: "Add provider" })).toBeVisible();
		await expect(
			page.getByText("Stored on the server only; it is never shown again."),
		).toBeVisible();
		await expect(page.getByRole("button", { name: "Save and apply" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Discard" })).toBeVisible();
	});

	test("appearance theme and run detail survive reload (P-SE-45, P-SE-46)", async ({ page }) => {
		await openAuthenticatedPage(page, "/settings/appearance");
		await expect(page.getByText("Only this browser")).toBeVisible();

		await page.getByRole("radio", { name: "Dark" }).click();
		await expect(page.locator("html")).toHaveClass(/dark/u);
		await page.getByRole("radio", { name: "Brief" }).click();
		await expect(page.getByRole("radio", { name: "Follow browser" })).toBeVisible();

		await page.reload();
		await expect(page.locator("html")).toHaveClass(/dark/u);
		await expect(page.getByRole("radio", { name: "Brief" })).toHaveAttribute(
			"aria-checked",
			"true",
		);

		// Restore defaults so later tests stay clean.
		await page.getByRole("radio", { name: "System" }).click();
		await page.getByRole("radio", { name: "Detailed" }).click();
	});

	test("old settings URLs redirect to v2 destinations (P-SE-44)", async ({ page }) => {
		await openAuthenticatedPage(page, "/settings/general");
		await expect(page).toHaveURL(/\/settings\/appearance$/u);
		await openAuthenticatedPage(page, "/settings/policies");
		await expect(page).toHaveURL(/\/settings\/sessions$/u);
		await openAuthenticatedPage(page, "/settings/prompts");
		await expect(page).toHaveURL(/\/settings\/personas$/u);
		await openAuthenticatedPage(page, "/settings/upgrades");
		await expect(page).toHaveURL(/\/settings\/system$/u);
		await openAuthenticatedPage(page, "/settings/maintenance");
		await expect(page).toHaveURL(/\/settings\/system$/u);
	});

	test("tools and compression page renders catalog and inspector (P-SE-33, P-SE-35)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/tools");
		await expect(
			page.getByRole("heading", { level: 1, name: "Tools and compression" }),
		).toBeVisible();
		await expect(page.getByText("Shorter tool descriptions save context")).toBeVisible();
		await expect(page.getByRole("button", { name: /Check updates/u })).toBeVisible();
		await expect(page.getByRole("button", { name: /Compress with agent/iu }).first()).toBeVisible();
	});

	test("system page renders health, log level, and gates restart behind ConfirmDialog (P-SE-41, P-SE-42)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/system");
		await expect(
			page.getByRole("heading", { level: 1, name: "Updates and maintenance" }),
		).toBeVisible();
		await expect(page.getByRole("heading", { name: "Health" })).toBeVisible();
		await expect(page.getByText("Database", { exact: true })).toBeVisible();
		await expect(page.getByText("Clean-up", { exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "Review list" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Clean up" })).toBeVisible();
		await expect(page.getByRole("heading", { name: "Recent updates" })).toBeVisible();
		await page.getByRole("button", { name: "Advanced" }).click();
		await expect(page.getByRole("heading", { name: "Log level" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Open logs" })).toBeVisible();

		await expect(page.getByRole("button", { name: "Check for updates" })).toHaveCount(1);
		await page.getByRole("button", { name: "Restart…" }).click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();
		await expect(page.getByRole("alertdialog")).toBeHidden();
	});

	test("session defaults search opens a collapsed group and preview renders (P-SE-20)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/sessions");
		await expect(page.getByRole("heading", { level: 1, name: "Session defaults" })).toBeVisible();
		await expect(page.getByText("Two messages in a row")).toBeVisible();
		await expect(page.getByText("Illustration")).toBeVisible();
		await page.getByPlaceholder(/Search \d+ settings/u).fill("allowlist");
		await expect(page.getByText("More when to speak")).toBeVisible();
		await expect(page.getByLabel("Allowlist")).toBeVisible();
	});

	test("session defaults shows SaveBar count and keeps draft until saved (P-SE-19, P-SE-21)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/sessions");
		const waitInput = page.getByLabel("Wait for them to finish");
		const maxInput = page.getByLabel("Longest wait");
		await waitInput.waitFor();
		const origWait = await waitInput.inputValue();
		const origMax = await maxInput.inputValue();
		await waitInput.fill(String(Number(origWait) + 1));
		await maxInput.fill(String(Number(origMax) + 1));
		await expect(page.getByText("2 unsaved")).toBeVisible();
		await page.getByRole("button", { name: "Discard" }).click();
		await expect(waitInput).toHaveValue(origWait);
		await expect(maxInput).toHaveValue(origMax);
	});

	test("toggling quiet hours on populates default times with no unsaved bar and persists across reload", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/sessions");
		const quietSwitch = page.getByRole("switch", { name: "Quiet hours" });
		await quietSwitch.waitFor();
		const wasChecked = (await quietSwitch.getAttribute("aria-checked")) === "true";
		if (wasChecked) {
			await quietSwitch.click();
			await expect(quietSwitch).toHaveAttribute("aria-checked", "false");
		}
		await quietSwitch.click();
		await expect(quietSwitch).toHaveAttribute("aria-checked", "true");

		const startBox = page.getByRole("combobox", { name: "Quiet hours start" });
		const endBox = page.getByRole("combobox", { name: "Quiet hours end" });
		await expect(startBox).toContainText("22:00");
		await expect(endBox).toContainText("07:00");
		await expect(startBox).not.toContainText("undefined");
		await expect(endBox).not.toContainText("undefined");
		await expect(page.getByText(/unsaved/i)).toHaveCount(0);

		await page.reload();
		await expect(page.getByRole("switch", { name: "Quiet hours" })).toHaveAttribute(
			"aria-checked",
			"true",
		);
		await expect(page.getByRole("combobox", { name: "Quiet hours start" })).toContainText("22:00");
		await expect(page.getByRole("combobox", { name: "Quiet hours end" })).toContainText("07:00");

		// Restore off state for subsequent tests.
		await page.getByRole("switch", { name: "Quiet hours" }).click();
		await expect(page.getByRole("switch", { name: "Quiet hours" })).toHaveAttribute(
			"aria-checked",
			"false",
		);
	});

	test("personas and prompts list both sections and guard dirty switches (P-SE-27)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings/personas");
		const list = page.getByRole("complementary", { name: "Personas and prompts" });
		await expect(list.getByText("Personas", { exact: true })).toBeVisible();
		await expect(list.getByText("System prompts", { exact: true })).toBeVisible();
		await list.getByRole("link", { name: "Chat Built in", exact: true }).click();
		await expect(page).toHaveURL(/prompt=chat-system/u);
		const editor = page.locator("textarea").first();
		await editor.waitFor();
		const orig = await editor.inputValue();
		await editor.fill(`${orig}\n# test unsaved line`);
		await expect(page.getByText("1 unsaved")).toBeVisible();
		await list.getByRole("link", { name: /^Coding /u }).click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "Stay here" }).click();
		await expect(page).toHaveURL(/prompt=chat-system/u);
		await page.getByRole("button", { name: "Discard" }).click();
	});
});

test.describe("settings compact mobile", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("shows list at /settings and back button on /settings/models without horizontal overflow (P-SE-14)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/settings");
		await expect(page).toHaveURL(/\/settings$/u);
		const nav = page.getByRole("navigation", { name: "Settings" });
		await expect(nav).toBeVisible();
		await nav.getByRole("link", { name: "Models", exact: true }).click();
		await expect(page).toHaveURL(/\/settings\/models$/u);
		await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
		const overflow = await page.evaluate(() => {
			const el = (
				globalThis as unknown as {
					readonly document: {
						readonly documentElement: {
							readonly clientWidth: number;
							readonly scrollWidth: number;
						};
					};
				}
			).document.documentElement;
			return el.scrollWidth - el.clientWidth;
		});
		expect(overflow).toBeLessThanOrEqual(1);
	});
});
