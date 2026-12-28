import { expect, test, type Page } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

const BUILTIN_PLUGINS = [
	{
		control: "Reconnect now",
		id: "onebot-napcat",
		name: "OneBot",
	},
	{
		control: "Library",
		id: "sticker-meme",
		name: "Stickers",
		path: "/library/stickers",
	},
	{
		control: "Run simulation",
		id: "proactive-scheduler",
		name: "Proactive messages",
	},
	{
		control: "No MCP servers are configured yet.",
		id: "mcp",
		name: "MCP servers",
	},
	{
		control: "CLI & ACP runtime manager",
		id: "acp",
		name: "Coding agents",
	},
	{
		control: "Rescan",
		id: "skills",
		name: "Skills",
	},
	{
		control: "Available models",
		id: "image-generation",
		name: "Image generation",
	},
	{
		control: "Recent tasks",
		id: "video-generation",
		name: "Video generation",
	},
	{
		control: "Media understanding",
		id: "media-understanding",
		name: "Media understanding",
	},
	{
		control: "Configured TTS Backends",
		id: "speech-generation",
		name: "Voice",
	},
] as const;

function captureBrowserErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const text = message.text();
		if (text.includes("favicon")) return;
		errors.push(`console: ${text}`);
	});
	return errors;
}

test.describe("v2 plugins list and built-in panels (P-PL-01, P-PL-12)", () => {
	test("renders grouped list without sidebar, supports surface filter and search, and opens every built-in panel", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		const errors = captureBrowserErrors(page);

		// Legacy settings plugins route redirects to /plugins with no sidebar list.
		await page.goto(new URL("/settings/plugins", stack.webUrl).toString());
		await expect(page).toHaveURL(/\/plugins$/u);
		await expect(page.getByRole("heading", { name: "Plugins", level: 1 })).toBeVisible();
		await expect(page.getByRole("complementary", { name: "Plugins" })).toHaveCount(0);

		for (const plugin of BUILTIN_PLUGINS) {
			await expect(page.locator(`a[href$="/plugins/${plugin.id}"]`)).toBeVisible();
		}

		// Surface filter chip renders and can be removed.
		await page.goto(new URL("/plugins?surface=channel", stack.webUrl).toString());
		await expect(page.locator('a[href$="/plugins/onebot-napcat"]')).toBeVisible();
		await expect(page.locator('a[href$="/plugins/mcp"]')).toHaveCount(0);
		await page.getByRole("button", { name: /Remove .*Channels.* filter/u }).click();
		await expect(page).toHaveURL(/\/plugins$/u);
		await expect(page.locator('a[href$="/plugins/mcp"]')).toBeVisible();

		// Search filters rows and clears cleanly.
		const search = page.getByRole("searchbox", { name: "Search plugins" });
		await search.fill("no-such-plugin-xyz");
		await expect(page.getByText("No plugins match this search.")).toBeVisible();
		await page.getByRole("button", { name: "Clear search" }).click();
		await expect(page.locator('a[href$="/plugins/mcp"]')).toBeVisible();

		// Open every built-in plugin panel cleanly with zero browser errors.
		for (const plugin of BUILTIN_PLUGINS) {
			const targetPath = "path" in plugin ? plugin.path : `/plugins/${plugin.id}`;
			await page.goto(new URL(targetPath, stack.webUrl).toString());
			await expect(page.getByRole("heading", { name: plugin.name, level: 1 })).toBeVisible();
			await expect(page.getByText(plugin.control, { exact: false }).first()).toBeVisible();
		}

		// About view works on plugin pages.
		await page.goto(new URL("/plugins/mcp?panel=about", stack.webUrl).toString());
		await expect(page.getByText("API version", { exact: true })).toBeVisible();

		// Unknown plugin shows empty state with link back to all plugins.
		await page.goto(new URL("/plugins/does-not-exist-xyz", stack.webUrl).toString());
		await expect(page.getByText("Plugin not found")).toBeVisible();
		await expect(page.getByRole("link", { name: "All plugins" })).toBeVisible();

		// Legacy sticker-meme plugin route redirects to /library/stickers.
		await page.goto(new URL("/plugins/sticker-meme", stack.webUrl).toString());
		await expect(page).toHaveURL(/\/library\/stickers$/u);

		expect(errors).toEqual([]);
	});
});

test.describe("plugin toggle undo and disabled state (P-PL-02, P-PL-13)", () => {
	test("disabling a pinned plugin shows undo toast and restores enabled + pinned state", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		await page.goto(new URL("/plugins", stack.webUrl).toString());

		const pinButton = page
			.locator("li", { has: page.locator('a[href$="/plugins/skills"]') })
			.getByRole("switch", { name: /Enable/i });
		await expect(pinButton).toBeVisible();
		const wasChecked = await pinButton.isChecked();
		if (!wasChecked) {
			await pinButton.click();
			await expect(pinButton).toBeChecked();
		}

		// Toggle off then undo immediately.
		await pinButton.click();
		await expect(pinButton).not.toBeChecked();
		const undoButton = page.getByRole("button", { name: "Undo" });
		await expect(undoButton).toBeVisible();
		await undoButton.click();
		await expect(pinButton).toBeChecked();

		// Verify pin persists across disable/undo on a workbench plugin (mcp).
		const mcpRow = page.locator("li", { has: page.locator('a[href$="/plugins/mcp"]') });
		const mcpPin = mcpRow.getByRole("button", { name: /navigation rail/i });
		if ((await mcpPin.getAttribute("aria-pressed")) !== "true") {
			await mcpPin.click();
			await expect(mcpPin).toHaveAttribute("aria-pressed", "true");
		}
		const mcpSwitch = mcpRow.getByRole("switch", { name: /Enable/i });
		await mcpSwitch.click();
		await expect(mcpSwitch).not.toBeChecked();
		await page
			.locator('[data-slot="toast"], [role="status"], [aria-live="polite"]')
			.filter({ hasText: /Disabled.*MCP servers/i })
			.getByRole("button", { name: "Undo" })
			.first()
			.click();
		await expect(mcpSwitch).toBeChecked();
		await expect(mcpPin).toHaveAttribute("aria-pressed", "true");
	});
});

test.describe("onebot settings panel (P-PL-14)", () => {
	test("labels every config field in the active locale and hides duplicate configuration", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		const errors = captureBrowserErrors(page);

		await page.goto(new URL("/settings/plugins/onebot-napcat", stack.webUrl).toString());
		await expect(page).toHaveURL(/\/plugins\/onebot-napcat$/u);
		const sidebar = page.getByRole("complementary", { name: "OneBot" });
		await sidebar.getByRole("link", { name: "Settings" }).click();
		await expect(sidebar.getByRole("link", { name: "Configuration" })).toHaveCount(0);

		await expect(page.getByText("WebSocket URL", { exact: true })).toBeVisible();
		await expect(page.getByText("Access token", { exact: true })).toBeVisible();
		await expect(page.getByText("Connection mode", { exact: true })).toBeVisible();
		await expect(page.getByText("Reply with a quote", { exact: true })).toBeVisible();
		await expect(page.getByText("Reconnect backoff", { exact: true })).toBeVisible();
		await expect(
			page.getByText("NapCat forward WebSocket address", { exact: false }),
		).toBeVisible();
		await expect(page.getByText("Message handling", { exact: true })).toBeVisible();
		await expect(page.getByText("Permissions", { exact: true }).first()).toBeVisible();

		for (const key of ["wsUrl", "accessToken", "adminUsers", "forwardExpand", "pttToText"]) {
			await expect(page.getByText(key, { exact: true })).toHaveCount(0);
		}
		expect(errors).toEqual([]);
	});
});

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
	return page.evaluate(() => {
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
		return el.scrollWidth > el.clientWidth + 1;
	});
}

test.describe("zh plugins display names and fixed row order (P-PL-27)", () => {
	test("shows localized display names without plugin ids and keeps row order on toggle", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		await page.evaluate(() => {
			(
				globalThis as unknown as {
					readonly localStorage: { setItem(k: string, v: string): void };
				}
			).localStorage.setItem("tsukaima.webui.locale-pref", "zh-cn");
		});
		await page.goto(new URL("/plugins", stack.webUrl).toString());
		await expect(page.getByRole("heading", { name: "插件", level: 1 })).toBeVisible();

		const listText = await page.locator("main").innerText();
		for (const forbidden of [
			"onebot-napcat",
			"proactive-scheduler",
			"image-generation",
			"video-generation",
			"speech-generation",
			"media-understanding",
			"结果不确定",
		]) {
			expect(listText).not.toContain(forbidden);
		}

		const orderBefore = await page
			.locator("main ul li a")
			.evaluateAll((els) =>
				els.map((el) =>
					(el as unknown as { getAttribute(name: string): string | null }).getAttribute("href"),
				),
			);
		const skillsSwitch = page
			.locator("li", { has: page.locator('a[href$="/plugins/skills"]') })
			.getByRole("switch");
		await skillsSwitch.click();
		await expect(skillsSwitch).not.toBeChecked();
		const orderAfter = await page
			.locator("main ul li a")
			.evaluateAll((els) =>
				els.map((el) =>
					(el as unknown as { getAttribute(name: string): string | null }).getAttribute("href"),
				),
			);
		expect(orderAfter).toEqual(orderBefore);

		await page.getByRole("button", { name: "撤销" }).first().click();
		await expect(skillsSwitch).toBeChecked();
	});
});

test.describe("plugins compact viewport", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("renders list and detail without horizontal overflow", async ({ page }) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		await page.goto(new URL("/plugins", stack.webUrl).toString());
		await expect(page.getByRole("heading", { name: "Plugins", level: 1 })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);

		await page.goto(new URL("/plugins/onebot-napcat", stack.webUrl).toString());
		await expect(page.getByRole("button", { name: "Plugins", exact: true })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
	});
});
