import { expect, test, type Page } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

const PLUGINS = [
	{
		control: "Reconnect now",
		id: "onebot-napcat",
		name: "OneBot / NapCat",
		panel: "Channel status",
	},
	{
		control: "Import",
		id: "sticker-meme",
		name: "Stickers",
		panel: "Library",
		panelRole: "tab",
		path: "/library/stickers",
	},
	{
		control: "Run simulation",
		id: "proactive-scheduler",
		name: "Proactive scheduler",
		panel: "Proactive scheduler",
	},
	{
		control: "Add server",
		id: "mcp",
		name: "MCP servers",
		panel: "MCP servers",
	},
] as const;

function captureBrowserErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const text = message.text();
		// Vite serves /favicon.ico as a 404 in development; that is not an application error.
		if (text.includes("favicon")) return;
		errors.push(`console: ${text}`);
	});
	return errors;
}

test.describe("built-in plugin panels", () => {
	test("renders every built-in panel with localized controls and no browser errors", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		const errors = captureBrowserErrors(page);

		for (const plugin of PLUGINS) {
			const targetPath = "path" in plugin ? plugin.path : `/plugins/${plugin.id}`;
			await page.goto(new URL(targetPath, stack.webUrl).toString());
			await expect(page.getByRole("heading", { name: plugin.name, level: 1 })).toBeVisible();
			if ("panelRole" in plugin && plugin.panelRole === "tab") {
				await expect(page.getByRole("tab", { name: plugin.panel })).toBeVisible();
			} else {
				await expect(page.getByRole("heading", { name: plugin.panel, level: 2 })).toBeVisible();
			}
			await expect(page.getByText(plugin.control, { exact: true }).first()).toBeVisible();
		}

		// Legacy sticker-meme plugin route redirects to /library/stickers.
		await page.goto(new URL("/plugins/sticker-meme", stack.webUrl).toString());
		await expect(page).toHaveURL(/\/library\/stickers$/u);

		// Legacy settings plugin routes redirect into the promoted Plugins surface.
		await page.goto(new URL("/settings/plugins", stack.webUrl).toString());
		await expect(page).toHaveURL(/\/plugins$/u);
		const pluginsNav = page.getByRole("navigation", { name: "Plugins" });
		for (const plugin of PLUGINS) {
			await expect(pluginsNav.locator(`a[href$="/plugins/${plugin.id}"]`)).toBeVisible();
		}
		expect(errors).toEqual([]);
	});
});

test.describe("onebot settings panel", () => {
	test("labels and explains every config field in the active locale", async ({ page }) => {
		await openAuthenticatedPage(page);
		const stack = await readStackRuntime();
		const errors = captureBrowserErrors(page);

		await page.goto(new URL("/settings/plugins/onebot-napcat", stack.webUrl).toString());
		await expect(page).toHaveURL(/\/plugins\/onebot-napcat$/u);
		await page.getByRole("tab", { name: "Settings" }).click();
		// The plugin's own settings panel renders the form, so the generic section stays hidden
		// instead of listing every field twice.
		await expect(page.getByRole("heading", { name: "Configuration" })).toHaveCount(0);

		// Field labels come from the plugin catalog, never from the raw schema key.
		await expect(page.getByText("WebSocket URL", { exact: true })).toBeVisible();
		await expect(page.getByText("Access token", { exact: true })).toBeVisible();
		await expect(page.getByText("Connection mode", { exact: true })).toBeVisible();
		await expect(page.getByText("Reply with a quote", { exact: true })).toBeVisible();
		await expect(page.getByText("Reconnect backoff", { exact: true })).toBeVisible();

		// Every field explains itself, and the sections group related settings.
		await expect(
			page.getByText("NapCat forward WebSocket address", { exact: false }),
		).toBeVisible();
		await expect(page.getByText("Message handling", { exact: true })).toBeVisible();
		// "Permissions" also labels the manifest capabilities, so look inside the plugin panel.
		await expect(
			page.getByRole("tabpanel").getByText("Permissions", { exact: true }),
		).toBeVisible();

		for (const key of ["wsUrl", "accessToken", "adminUsers", "forwardExpand", "pttToText"]) {
			await expect(page.getByText(key, { exact: true })).toHaveCount(0);
		}

		await page.screenshot({
			fullPage: true,
			path: ".test-data/e2e/onebot-settings.png",
		});
		expect(errors).toEqual([]);
	});
});
