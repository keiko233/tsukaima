import { expect, test } from "@playwright/test";
import { createLocalChat, openAuthenticatedPage } from "./helpers.ts";
import { makeTask, rpcOk } from "./tasks-fixtures.ts";

test.describe("WebUI messaging", () => {
	test("keeps chat transcripts read-only with no send control (P-CH-20)", async ({ page }) => {
		await openAuthenticatedPage(page);
		const title = `E2E chat ${Date.now()}`;
		await createLocalChat(page, title);

		await expect(page.getByPlaceholder("Write a message…")).toHaveCount(0);
		await expect(
			page.getByText(
				"This sends directly to the external chat. It will not ask Tsukaima to reply.",
			),
		).toHaveCount(0);
		await expect(page.getByText("Read only.")).toBeVisible();
		await expect(page.locator("footer button")).toHaveCount(0);
	});

	test("keeps the workspace composer without an explanatory hint", async ({ page }) => {
		await openAuthenticatedPage(page, "/workspace");
		await page.getByRole("button", { name: "New", exact: true }).first().click();
		await expect(page).toHaveURL(/\/workspace\//u);

		const composer = page.getByPlaceholder("Write a message…");
		await expect(composer).toBeVisible();
		await expect(
			page.getByText("Describe the task, or @ a conversation to include bounded context."),
		).toHaveCount(0);
	});

	test("archives and undoes a non-receiving session from the tree menu (P-CH-23, P-CH-25)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const title = `Archive undo ${Date.now()}`;
		await createLocalChat(page, title);

		// Add a second (non-receiving) session so the server permits archiving it.
		const firstMenu = page.getByRole("button", { name: `Actions for ${title} session` });
		await firstMenu.focus();
		await expect(firstMenu).toBeVisible();
		await firstMenu.click();
		await page.getByRole("menuitem", { name: "New session" }).click();
		const secondTitle = `${title} extra`;
		await page.getByLabel("First session name").fill(secondTitle);
		await page.getByRole("button", { name: "Create", exact: true }).click();
		await expect(
			page.getByRole("tree", { name: "Chats" }).getByText(secondTitle, { exact: true }),
		).toBeVisible();

		const secondMenu = page.getByRole("button", { name: `Actions for ${secondTitle}` });
		await secondMenu.focus();
		await expect(secondMenu).toBeVisible();
		await secondMenu.click();
		await page.getByRole("menuitem", { name: "Archive" }).click();

		await expect(page.getByText(`Archived “${secondTitle}”`)).toBeVisible();
		await page.getByRole("button", { name: "Undo", exact: true }).click();
		await expect(
			page.getByRole("tree", { name: "Chats" }).getByText(secondTitle, { exact: true }),
		).toBeVisible();
	});

	test("fits mobile header and footer without horizontal overflow (P-CH-26)", async ({
		browser,
	}) => {
		const context = await browser.newContext({
			viewport: { width: 390, height: 844 },
			hasTouch: true,
			isMobile: true,
		});
		try {
			const page = await context.newPage();
			await openAuthenticatedPage(page);
			const title = `Mobile chat ${Date.now()}`;
			await createLocalChat(page, title);
			await expect(page.getByText("Read only.")).toBeVisible();
			const overflow = await page.evaluate(() => {
				const g = globalThis as unknown as {
					document: { documentElement: { scrollWidth: number } };
					innerWidth: number;
				};
				return g.document.documentElement.scrollWidth > g.innerWidth + 1;
			});
			expect(overflow).toBe(false);
		} finally {
			await context.close();
		}
	});

	test("keeps every waiting approval reachable on a phone", async ({ page }) => {
		const nowMs = Date.now();
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, {
				linkedAgents: [],
				tasks: ["one", "two", "three", "four"].map((id) =>
					makeTask(`tsk_${id}`, "waiting_input", nowMs),
				),
			}),
		);
		await openAuthenticatedPage(page);
		await createLocalChat(page, `E2E approvals ${nowMs}`);
		await page.setViewportSize({ width: 390, height: 844 });

		const banner = page.getByRole("region", { name: "Active tasks" });
		await expect(banner.getByRole("button", { name: "Approve" })).toHaveCount(4);
		await banner.getByRole("button", { name: "Approve" }).last().scrollIntoViewIfNeeded();
		await expect(banner.getByRole("button", { name: "Approve" }).last()).toBeInViewport({
			ratio: 1,
		});

		// The list scrolls on its own, so the section header and the page stay in place.
		const box = await banner.boundingBox();
		expect(box).not.toBeNull();
		expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(844);
		await expect(banner.getByRole("button").first()).toBeInViewport({ ratio: 1 });
	});
});
