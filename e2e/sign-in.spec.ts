import { expect, test } from "@playwright/test";
import { readStackRuntime } from "./stack.ts";

test.use({ storageState: { cookies: [], origins: [] } });

test.describe("admin sign-in", () => {
	test("authenticates through /login and keeps the session across reloads", async ({ page }) => {
		const stack = await readStackRuntime();
		await page.goto(new URL("/login", stack.webUrl).toString());
		await expect(page.getByRole("heading", { name: "Sign in to Tsukaima" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
		const usernameBox = await page
			.locator('input[autocomplete="username"]')
			.locator("..")
			.boundingBox();
		const passwordBox = await page
			.locator('input[autocomplete="current-password"]')
			.locator("..")
			.boundingBox();
		const submitBox = await page.getByRole("button", { name: "Sign in" }).boundingBox();
		expect(usernameBox?.width).toBeCloseTo(360, 0);
		expect(usernameBox?.height).toBeCloseTo(44, 0);
		expect(passwordBox?.width).toBeCloseTo(360, 0);
		expect(passwordBox?.height).toBeCloseTo(44, 0);
		expect(submitBox?.width).toBeCloseTo(360, 0);
		expect(submitBox?.height).toBeCloseTo(44, 0);

		await page.locator('input[autocomplete="username"]').fill(stack.username);
		await page.locator('input[autocomplete="current-password"]').fill(stack.password);
		await page.getByRole("button", { name: "Sign in" }).click();

		await expect.poll(() => new URL(page.url()).pathname).toBe("/");
		await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();

		await page.reload();
		await expect.poll(() => new URL(page.url()).pathname).toBe("/");
		await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();

		// An authenticated visitor on /login is redirected back into the app.
		await page.goto(new URL("/login", stack.webUrl).toString());
		await expect.poll(() => new URL(page.url()).pathname).toBe("/");
	});

	test("rejects a wrong password without creating a session", async ({ page }) => {
		const stack = await readStackRuntime();
		await page.goto(new URL("/login", stack.webUrl).toString());
		await page.locator('input[autocomplete="username"]').fill(stack.username);
		await page.locator('input[autocomplete="current-password"]').fill(`${stack.password}-wrong`);
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(
			page.getByRole("alert").filter({ hasText: "Invalid username or password." }),
		).toBeVisible();
		await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
	});
});
