import { expect, test, type Page } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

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
		return el.scrollWidth > el.clientWidth;
	});
}

const REDIRECT_CASES = [
	{ from: "/settings", toPath: "/settings/models", toSearch: "" },
	{ from: "/settings/general?foo=1", toPath: "/settings/appearance", toSearch: "?foo=1" },
	{ from: "/settings/policies", toPath: "/settings/sessions", toSearch: "" },
	{ from: "/settings/prompts", toPath: "/settings/personas", toSearch: "" },
	{ from: "/settings/upgrades", toPath: "/settings/system", toSearch: "" },
	{ from: "/settings/maintenance", toPath: "/settings/system", toSearch: "" },
	{ from: "/settings/channels", toPath: "/plugins", toSearch: "?surface=channel" },
	{
		from: "/settings/memories?scope=global",
		toPath: "/library/memories",
		toSearch: "?scope=global",
	},
	{ from: "/settings/plugins", toPath: "/plugins", toSearch: "" },
	{
		from: "/settings/plugins/onebot-napcat?panel=status",
		toPath: "/plugins/onebot-napcat",
		toSearch: "?panel=status",
	},
	{
		from: "/settings/plugins/sticker-meme?panel=library",
		toPath: "/library/stickers",
		toSearch: "?panel=library",
	},
	{
		from: "/plugins/sticker-meme?panel=library&view=all",
		toPath: "/library/stickers",
		toSearch: "?panel=library&view=all",
	},
	{
		from: "/memories?scope=project&projectId=proj-1",
		toPath: "/library/memories",
		toSearch: "?scope=project&projectId=proj-1",
	},
	{ from: "/users", toPath: "/contacts", toSearch: "?filter=people" },
	{ from: "/users/u-1", toPath: "/contacts/people/u-1", toSearch: "" },
	{ from: "/groups", toPath: "/contacts", toSearch: "?filter=groups" },
	{ from: "/groups/g-1", toPath: "/contacts/groups/g-1", toSearch: "" },
	{ from: "/requests", toPath: "/inbox", toSearch: "?kind=request" },
	{ from: "/requests/r-1", toPath: "/contacts/requests/r-1", toSearch: "" },
	{ from: "/goals", toPath: "/tasks/goals", toSearch: "" },
	{ from: "/goals/g-1", toPath: "/tasks/goals/g-1", toSearch: "" },
	{
		from: "/tasks?tab=schedules&sessionId=s-1",
		toPath: "/tasks/schedules",
		toSearch: "?sessionId=s-1",
	},
	{ from: "/tasks?tab=live&sessionId=s-1", toPath: "/tasks", toSearch: "?sessionId=s-1" },
	{ from: "/tasks/sch-1", toPath: "/tasks/schedules/sch-1", toSearch: "" },
] as const;

const SETTINGS_AND_PLUGIN_REDIRECTS = REDIRECT_CASES.slice(0, 12);
const DIRECTORY_AND_TASK_REDIRECTS = REDIRECT_CASES.slice(12);

test.describe("v2 shell redirects (P-SH-21)", () => {
	test("redirects legacy settings and plugin routes with search params preserved", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		for (const entry of SETTINGS_AND_PLUGIN_REDIRECTS) {
			await page.goto(new URL(entry.from, stack.webUrl).toString());
			await expect
				.poll(() => {
					const parsed = new URL(page.url());
					return `${parsed.pathname}${parsed.search}`;
				})
				.toBe(`${entry.toPath}${entry.toSearch}`);
		}
	});

	test("redirects legacy directory, library, and task routes with search params preserved", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		for (const entry of DIRECTORY_AND_TASK_REDIRECTS) {
			await page.goto(new URL(entry.from, stack.webUrl).toString());
			await expect
				.poll(() => {
					const parsed = new URL(page.url());
					return `${parsed.pathname}${parsed.search}`;
				})
				.toBe(`${entry.toPath}${entry.toSearch}`);
		}
	});
});

test.describe("v2 command palette (P-SH-23)", () => {
	test("opens, filters, navigates with keyboard, and returns focus on Escape", async ({ page }) => {
		await openAuthenticatedPage(page, "/");
		const opener = page.getByRole("button", { name: /Search \(Ctrl K\)/u });
		await opener.focus();
		await page.keyboard.press("Control+k");

		const dialog = page.getByRole("dialog", { name: "Command palette" });
		await expect(dialog).toBeVisible();

		const input = dialog.getByRole("combobox");
		await expect(input).toBeFocused();
		await input.fill("Models");
		await expect(dialog.getByRole("option", { name: /Models/u }).first()).toBeVisible();

		await page.keyboard.press("Escape");
		// First Esc clears query; second Esc closes palette and returns focus.
		await expect(dialog).toBeVisible();
		await expect(input).toHaveValue("");
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
		await expect(opener).toBeFocused();

		// Open again and activate with Enter.
		await page.keyboard.press("Control+k");
		await expect(dialog).toBeVisible();
		await input.fill("Updates and maintenance");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ArrowUp");
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(/\/settings\/system$/u);
	});
});

test.describe("v2 mobile navigation (P-SH-22)", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("reaches every desktop destination from tabs and More without horizontal overflow", async ({
		page,
	}) => {
		await openAuthenticatedPage(page, "/");
		const tabBar = page.getByRole("navigation", { name: "Main navigation" });
		for (const label of ["Inbox", "Chats", "Workspace", "Tasks", "More"]) {
			await expect(tabBar.getByRole("link", { name: label })).toBeVisible();
		}

		await tabBar.getByRole("link", { name: "More" }).click();
		await expect(page).toHaveURL(/\/more$/u);
		for (const label of [
			"Library",
			"Contacts",
			"Plugins",
			"Settings",
			"Logs",
			"Appearance",
			"Sign out",
		]) {
			await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
		}

		const overflow = await hasHorizontalOverflow(page);
		expect(overflow).toBe(false);

		// Navigating to Library, Contacts, Plugins, Settings works and does not overflow.
		for (const target of [
			{ name: "Library", url: /\/library$/u },
			{ name: "Contacts", url: /\/contacts$/u },
			{ name: "Plugins", url: /\/plugins$/u },
			{ name: "Settings", url: /\/settings$/u },
		]) {
			await tabBar.getByRole("link", { name: "More" }).click();
			await page
				.getByRole("link", { name: new RegExp(target.name, "u") })
				.first()
				.click();
			await expect(page).toHaveURL(target.url);
			expect(await hasHorizontalOverflow(page)).toBe(false);
		}

		// Direct visits to /library and /settings stay on the list URL below 768 px (P-SH-29).
		const stack = await readStackRuntime();
		for (const listPath of ["/library", "/settings"]) {
			await page.goto(new URL(listPath, stack.webUrl).toString());
			await expect.poll(() => new URL(page.url()).pathname).toBe(listPath);
		}
	});

	test("opens non-list library, tasks, and settings URLs directly on main with a back button (P-SH-30)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const cases = [
			{ path: "/memories?status=pending", backName: "Library", listPath: "/library" },
			{ path: "/library/memories", backName: "Library", listPath: "/library" },
			{ path: "/library/stickers", backName: "Library", listPath: "/library" },
			{ path: "/tasks/history", backName: "Tasks", listPath: "/tasks" },
			{ path: "/tasks/schedules", backName: "Tasks", listPath: "/tasks" },
			{ path: "/tasks/goals", backName: "Tasks", listPath: "/tasks" },
			{ path: "/settings/models", backName: "Settings", listPath: "/settings" },
			{ path: "/settings/appearance", backName: "Settings", listPath: "/settings" },
			{ path: "/settings/sessions", backName: "Settings", listPath: "/settings" },
			{ path: "/settings/personas", backName: "Settings", listPath: "/settings" },
			{ path: "/settings/tools", backName: "Settings", listPath: "/settings" },
			{ path: "/settings/system", backName: "Settings", listPath: "/settings" },
		] as const;

		for (const entry of cases) {
			await page.goto(new URL(entry.path, stack.webUrl).toString());
			await expect(page.getByRole("main")).toBeVisible();
			const backButton = page.getByRole("button", { name: entry.backName, exact: true });
			await expect(backButton).toBeVisible();
			await backButton.click();
			await expect.poll(() => new URL(page.url()).pathname).toBe(entry.listPath);
		}
	});

	test("opens a task link as a sheet above the list, closed before going back (P-SH-30)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		await page.goto(new URL("/tasks?taskId=task-check", stack.webUrl).toString());
		const sheet = page.getByRole("dialog");
		await expect(sheet).toBeVisible();
		await sheet.getByRole("button", { name: "Close", exact: true }).click();
		await expect(sheet).toHaveCount(0);
		await expect.poll(() => new URL(page.url()).searchParams.has("taskId")).toBe(false);
		const overflow = await hasHorizontalOverflow(page);
		expect(overflow).toBe(false);
	});

	test("opens non-list contacts, inbox, and plugin URLs directly on main with a back button (P-SH-30)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const cases = [
			{ path: "/contacts/people/u-1", backName: "Contacts", listPath: "/contacts" },
			{ path: "/contacts/groups/g-1", backName: "Contacts", listPath: "/contacts" },
			{ path: "/contacts/requests/r-1", backName: "Contacts", listPath: "/contacts" },
			{ path: "/inbox/request:r-1", backName: "Inbox", listPath: "/inbox" },
			{ path: "/plugins/onebot-napcat", backName: "Plugins", listPath: "/plugins" },
		] as const;

		for (const entry of cases) {
			await page.goto(new URL(entry.path, stack.webUrl).toString());
			await expect(page.getByRole("main")).toBeVisible();
			const backButton = page.getByRole("button", { name: entry.backName, exact: true });
			await expect(backButton).toBeVisible();
			await backButton.click();
			await expect.poll(() => new URL(page.url()).pathname).toBe(entry.listPath);
		}
	});
});

test.describe("v2 connection banner (P-SH-17, P-SH-26)", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("shows banner above mobile list screen on 502 and recovers automatically on snapshot", async ({
		page,
	}) => {
		let failStream = true;
		await page.route("**/events/stream", async (route) => {
			if (failStream) {
				await route.fulfill({ status: 502, contentType: "text/plain", body: "Bad Gateway" });
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: "text/event-stream",
				body: `event: snapshot\ndata: ${JSON.stringify({
					lifecycle: { stage: "ready", startedAtMs: 0, state: "ready" },
					processedMessages: 0,
					timestamp: new Date().toISOString(),
					type: "snapshot",
				})}\n\n`,
			});
		});

		await openAuthenticatedPage(page, "/");
		await expect(page.getByText("Disconnected, reconnecting")).toBeVisible({ timeout: 10_000 });

		// Flip server back to healthy; EventSource CLOSED reconnect loop picks it up without reload.
		failStream = false;
		await expect(page.getByText("Disconnected, reconnecting")).toBeHidden({ timeout: 10_000 });
	});
});
