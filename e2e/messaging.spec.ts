import { expect, test } from "@playwright/test";
import { createLocalChat, openAuthenticatedPage } from "./helpers.ts";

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

	test("archives and undoes a session from the tree menu (P-CH-23, P-CH-25)", async ({ page }) => {
		await openAuthenticatedPage(page);
		const title = `Archive undo ${Date.now()}`;
		await createLocalChat(page, title);

		const sessionMenu = page.getByRole("button", { name: `Actions for ${title} session` });
		await sessionMenu.focus();
		await expect(sessionMenu).toBeVisible();
		await sessionMenu.click();
		await page.getByRole("menuitem", { name: "Archive" }).click();

		await expect(page.getByText(`Archived “${title} session”`)).toBeVisible();
		await page.getByRole("button", { name: "Undo" }).click();
		await expect(page.getByRole("tree", { name: "Chats" }).getByText(title)).toBeVisible();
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
});
