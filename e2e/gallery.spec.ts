import { expect, test, type Page } from "@playwright/test";
import { readStackRuntime } from "./stack.ts";

async function isFocusInside(locator: ReturnType<Page["getByRole"]>): Promise<boolean> {
	return locator.evaluate((el) => {
		const node = el as unknown as {
			ownerDocument: { activeElement: unknown };
			contains: (target: unknown) => boolean;
		};
		return (
			node.ownerDocument.activeElement !== null && node.contains(node.ownerDocument.activeElement)
		);
	});
}

async function openGallery(page: Page, query = "", hash = ""): Promise<string[]> {
	const stack = await readStackRuntime();
	const consoleErrors: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error") consoleErrors.push(message.text());
	});
	page.on("pageerror", (error) => consoleErrors.push(error.message));
	const url = new URL(`/dev/components${query}${hash}`, stack.webUrl).toString();
	await page.goto(url);
	await expect(page.locator('[data-gallery="Button"]')).toBeVisible();
	return consoleErrors;
}

test.describe("component gallery", () => {
	test("renders light and dark themes without console errors", async ({ page }) => {
		const lightErrors = await openGallery(page, "?theme=light&lang=en");
		await expect(page.locator("html")).not.toHaveClass(/dark/u);
		await expect(page.locator('[data-gallery="Tokens"]')).toBeVisible();
		await expect(page.locator('[data-gallery="Status"]')).toBeVisible();
		await expect(page.locator('[data-gallery="States"]')).toBeVisible();
		expect(lightErrors).toEqual([]);

		await page.goto(
			new URL(
				"/dev/components?theme=dark&lang=zh-cn",
				(await readStackRuntime()).webUrl,
			).toString(),
		);
		await expect(page.locator("html")).toHaveClass(/dark/u);
		await expect(page.getByRole("heading", { level: 1, name: "组件" })).toBeVisible();
		await expect(page.locator('[data-gallery="Tokens"]')).toContainText("内容底");
		await expect(page.locator('[data-gallery="Tokens"]')).toContainText("说明、时间、元信息");
		expect(lightErrors).toEqual([]);
	});

	test("updates index aria-current when scrolling to sections", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en");
		const nav = page.getByRole("navigation", { name: "Component index" });
		await expect(nav.getByRole("link", { name: "Tokens", exact: true })).toHaveAttribute(
			"aria-current",
			"location",
		);
		await page.locator("#states").evaluate((el) =>
			(el as unknown as { scrollIntoView: (opts: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		await expect(nav.getByRole("link", { name: "States", exact: true })).toHaveAttribute(
			"aria-current",
			"location",
		);
		await expect(nav.getByRole("link", { name: "Tokens", exact: true })).not.toHaveAttribute(
			"aria-current",
		);
		await page.locator("#button").evaluate((el) =>
			(el as unknown as { scrollIntoView: (opts: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		await expect(nav.getByRole("link", { name: "Button", exact: true })).toHaveAttribute(
			"aria-current",
			"location",
		);
	});

	test("has no horizontal overflow at 390px in light and dark", async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const errors = await openGallery(page, "?theme=light&lang=en");
		const lightOverflow = await page.evaluate(
			"document.documentElement.scrollWidth > window.innerWidth + 1",
		);
		expect(lightOverflow).toBe(false);

		await page.goto(
			new URL("/dev/components?theme=dark&lang=en", (await readStackRuntime()).webUrl).toString(),
		);
		await expect(page.locator("html")).toHaveClass(/dark/u);
		const darkOverflow = await page.evaluate(
			"document.documentElement.scrollWidth > window.innerWidth + 1",
		);
		expect(darkOverflow).toBe(false);
		expect(errors).toEqual([]);
	});

	test("Dialog focuses first field, traps focus, closes on Esc, and restores opener focus", async ({
		page,
	}) => {
		await openGallery(page, "?theme=light&lang=en", "#dialog");
		const section = page.locator('[data-gallery="Dialog"]');
		const opener = section.getByRole("button", { name: "Open dialog", exact: true });
		await opener.focus();
		await opener.press("Enter");

		const dialog = page.getByRole("dialog", { name: "Create schedule" });
		await expect(dialog).toBeVisible();
		const firstInput = dialog.getByRole("textbox").first();
		await expect(firstInput).toBeFocused();

		for (let i = 0; i < 8; i += 1) {
			await page.keyboard.press("Tab");
			expect(await isFocusInside(dialog)).toBe(true);
		}
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(opener).toBeFocused();
	});

	test("Drawer focuses inside, traps focus, closes on Esc, and restores opener focus", async ({
		page,
	}) => {
		await openGallery(page, "?theme=light&lang=en", "#drawer");
		const section = page.locator('[data-gallery="Drawer"]');
		const opener = section.getByRole("button", { name: "Open right drawer" });
		await opener.click();

		const drawer = page.getByRole("dialog", { name: "Session details" });
		await expect(drawer).toBeVisible();
		expect(await isFocusInside(drawer)).toBe(true);

		for (let i = 0; i < 6; i += 1) {
			await page.keyboard.press("Tab");
			expect(await isFocusInside(drawer)).toBe(true);
		}
		// The Close button's tooltip is the top layer while it shows, so it takes the first Escape.
		await drawer.getByRole("button", { name: "Close" }).focus();
		const tooltip = page.getByRole("tooltip");
		await expect(tooltip).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(tooltip).toBeHidden();
		await expect(drawer).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(drawer).toBeHidden();
		await expect(opener).toBeFocused();
	});

	test("ConfirmDialog focuses Cancel, blocks outside click, and shows error on reject", async ({
		page,
	}) => {
		await openGallery(page, "?theme=light&lang=en", "#confirm-dialog");
		const section = page.locator('[data-gallery="ConfirmDialog"]');
		await section.getByRole("button", { name: "Open failing confirm" }).click();

		const dialog = page.getByRole("alertdialog");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();

		await page.mouse.click(8, 8);
		await expect(dialog).toBeVisible();

		await dialog.getByRole("button", { name: "Delete session" }).click();
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("alert")).toContainText("active task");

		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
	});

	test("Menu handles arrows, Home/End, type-ahead, Esc, and bottom sheet at 390px", async ({
		page,
	}) => {
		await openGallery(page, "?theme=light&lang=en", "#menu");
		const section = page.locator('[data-gallery="Menu"]');
		const trigger = section.getByRole("button", { name: "Open menu" });
		await trigger.focus();
		await trigger.press("ArrowDown");

		const menu = page.getByRole("menu");
		await expect(menu).toBeVisible();
		const items = menu.getByRole("menuitem");
		await expect(items.nth(0)).toBeFocused();

		await page.keyboard.press("ArrowDown");
		await expect(items.nth(1)).toBeFocused();

		await page.keyboard.press("End");
		await expect(items.last()).toBeFocused();

		await page.keyboard.press("Home");
		await expect(items.first()).toBeFocused();

		await page.keyboard.type("exp");
		await expect(menu.getByRole("menuitem", { name: "Export summary" })).toBeFocused();

		await page.keyboard.press("Escape");
		await expect(menu).toBeHidden();
		await expect(trigger).toBeFocused();

		await page.setViewportSize({ width: 390, height: 844 });
		await trigger.scrollIntoViewIfNeeded();
		await trigger.click();
		const sheet = page.getByRole("dialog", { name: "More actions" });
		await expect(sheet).toBeVisible();
		const box = await sheet.boundingBox();
		expect(box).not.toBeNull();
		expect(box!.width).toBeGreaterThanOrEqual(380);
		await page.keyboard.press("Escape");
		await expect(sheet).toBeHidden();
	});

	test("Select and Combobox support keyboard navigation and filtering", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en", "#select");
		const section = page.locator('[data-gallery="Select"]');
		const selectTrigger = section.getByRole("combobox").first();
		await selectTrigger.focus();
		await selectTrigger.press("ArrowDown");

		const listbox = page.getByRole("listbox");
		await expect(listbox).toBeVisible();
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");
		await expect(listbox).toBeHidden();

		const comboTrigger = section.getByTestId("gallery-combobox-trigger");
		await comboTrigger.click();
		const search = page.getByRole("combobox", { name: "Search options" });
		await expect(search).toBeVisible();
		await search.fill("Iota");
		await expect(page.getByRole("option", { name: "Iota Compact" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(search).toBeHidden();
	});

	test("SegmentedControl and Tabs implement roving focus", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en", "#segmented-control");
		const segGroup = page
			.locator('[data-gallery="SegmentedControl"]')
			.getByRole("radiogroup")
			.first();
		const radios = segGroup.getByRole("radio");
		await radios.nth(1).focus();
		await page.keyboard.press("ArrowRight");
		await expect(radios.nth(2)).toBeFocused();
		await expect(radios.nth(2)).toHaveAttribute("aria-checked", "true");

		const tabsSection = page.locator('[data-gallery="Tabs"]');
		await tabsSection.scrollIntoViewIfNeeded();
		const tabs = tabsSection.getByRole("tab");
		await tabs.nth(0).focus();
		await page.keyboard.press("ArrowRight");
		await expect(tabs.nth(1)).toBeFocused();
		await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
		await page.keyboard.press("Home");
		await expect(tabs.nth(0)).toBeFocused();
	});

	test("Tooltip appears on focus and dismisses on Esc", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en", "#tooltip");
		const button = page
			.locator('[data-gallery="Tooltip"]')
			.getByRole("button", { name: "Focus for tooltip" });
		await button.focus();
		await page.keyboard.press("Shift+Tab");
		await page.keyboard.press("Tab");
		const tooltip = page.getByRole("tooltip");
		await expect(tooltip).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(tooltip).toBeHidden();
	});

	test("Undo toast pauses on hover and runs undo once", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en", "#toast");
		const section = page.locator('[data-gallery="Toast"]');
		await section.getByRole("button", { name: "Forget 1 memory" }).click();
		const undoBtn = page.getByRole("button", { name: "Undo" });
		await expect(undoBtn).toBeVisible();
		await undoBtn.hover();
		await page.waitForTimeout(300);
		await expect(undoBtn).toBeVisible();
		await undoBtn.click();
		await expect(section.getByText("Undo count: 1")).toBeVisible();
		await expect(undoBtn).toBeHidden();
	});

	test("UnsavedChanges handles stay, save fail, save succeed, don't save, and asks once", async ({
		page,
	}) => {
		await openGallery(page, "?theme=light&lang=en", "#unsaved-changes");
		const section = page.locator('[data-gallery="UnsavedChangesDialog"]');

		await section.getByRole("button", { name: "Leave draft" }).click();
		const dialog = page.getByRole("alertdialog");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Stay here" })).toBeFocused();
		await dialog.getByRole("button", { name: "Stay here" }).click();
		await expect(dialog).toBeHidden();
		await expect(section.getByText("Prompts asked: 1")).toBeVisible();

		await section.getByRole("switch", { name: "Fail next save" }).click();
		await section.getByRole("button", { name: "Leave draft" }).click();
		await dialog.getByRole("button", { name: "Save and leave" }).click();
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("alert")).toBeVisible();
		await dialog.getByRole("button", { name: "Stay here" }).click();
		await section.getByRole("switch", { name: "Fail next save" }).click();

		await section.getByRole("button", { name: "Leave draft" }).click();
		await dialog.getByRole("button", { name: "Save and leave" }).click();
		await expect(dialog).toBeHidden();
		await expect(section.getByText("Left draft cleanly")).toBeVisible();

		await section.getByRole("button", { name: "Leave draft" }).click();
		await expect(dialog).toBeHidden();
		await expect(section.getByText("Prompts asked: 3")).toBeVisible();

		await section.getByRole("button", { name: "Toggle unsaved draft" }).click();
		await section.getByRole("button", { name: "Leave draft" }).click();
		await expect(dialog).toBeVisible();
		await dialog.getByRole("button", { name: "Don't save" }).click();
		await expect(dialog).toBeHidden();
		await expect(section.getByText("Left draft cleanly")).toBeVisible();
	});

	test("SaveBar responds to Ctrl+S", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en", "#save-bar");
		const section = page.locator('[data-gallery="SaveBar"]');
		const input = section.getByRole("textbox");
		await input.focus();
		await page.keyboard.press("Control+s");
		await expect(section.getByText("Save count: 1")).toBeVisible();
	});

	test("CommandPalette opens via URL, filters, navigates, and closes on Esc", async ({ page }) => {
		await openGallery(page, "?theme=light&lang=en&open=command-palette");
		const input = page.getByRole("combobox", { name: "Search or run a command" });
		await expect(input).toBeVisible();
		await input.fill("weather");
		await expect(page.getByRole("option", { name: /Morning weather brief/u })).toBeVisible();
		// First Escape clears the search query; second Escape closes the palette.
		await page.keyboard.press("Escape");
		await expect(input).toHaveValue("");
		await expect(input).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(input).toBeHidden();
	});
});
