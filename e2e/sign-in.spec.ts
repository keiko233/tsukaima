import { expect, test } from "@playwright/test";
import { readStackRuntime } from "./stack.ts";

test.use({ storageState: { cookies: [], origins: [] } });

test.describe("admin sign-in", () => {
	test("authenticates through /login and keeps the session across reloads", async ({ page }) => {
		const stack = await readStackRuntime();
		await page.goto(new URL("/login", stack.webUrl).toString());
		await expect(page.getByRole("heading", { name: "Sign in to Tsukaima" })).toBeVisible();
		const submit = page.getByRole("button", { name: "Sign in" });
		await expect(submit).toBeDisabled();

		const usernameBox = await page
			.locator('input[autocomplete="username"]')
			.locator("..")
			.boundingBox();
		const passwordBox = await page
			.locator('input[autocomplete="current-password"]')
			.locator("..")
			.boundingBox();
		const submitBox = await submit.boundingBox();
		expect(usernameBox?.width).toBeCloseTo(360, 0);
		expect(usernameBox?.height).toBeCloseTo(40, 0);
		expect(passwordBox?.width).toBeCloseTo(360, 0);
		expect(passwordBox?.height).toBeCloseTo(40, 0);
		expect(submitBox?.width).toBeCloseTo(360, 0);
		expect(submitBox?.height).toBeCloseTo(40, 0);

		await page.locator('input[autocomplete="username"]').fill(stack.username);
		await page.locator('input[autocomplete="current-password"]').fill(stack.password);
		await expect(submit).toBeEnabled();
		await submit.click();

		await expect.poll(() => new URL(page.url()).pathname).toBe("/");
		await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();

		await page.reload();
		await expect.poll(() => new URL(page.url()).pathname).toBe("/");
		await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();

		// An authenticated visitor on /login is redirected back into the app.
		await page.goto(new URL("/login", stack.webUrl).toString());
		await expect.poll(() => new URL(page.url()).pathname).toBe("/");
	});

	test("rejects a wrong password without creating a session and preserves inputs (P-SH-20)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const wrong = `${stack.password}-wrong`;
		await page.goto(new URL("/login", stack.webUrl).toString());
		const userInput = page.locator('input[autocomplete="username"]');
		const passInput = page.locator('input[autocomplete="current-password"]');
		await userInput.fill(stack.username);
		await passInput.fill(wrong);
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(
			page.getByRole("alert").filter({ hasText: "Invalid username or password." }),
		).toBeVisible();
		await expect(userInput).toHaveValue(stack.username);
		await expect(passInput).toHaveValue(wrong);
		await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
	});
});
