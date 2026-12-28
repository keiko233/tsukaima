import { expect, type Page } from "@playwright/test";
import { readStackRuntime } from "./stack.ts";

/**
 * The server allows 100 session reads a minute for each client address. The suite loads more pages
 * than that, so every opened page is its own client, from the range reserved for benchmarks.
 */
function syntheticClientAddress(): string {
	const octet = (): number => Math.floor(Math.random() * 254) + 1;
	return `198.18.${octet()}.${octet()}`;
}

export async function openAuthenticatedPage(page: Page, path = "/"): Promise<void> {
	const stack = await readStackRuntime();
	await page.setExtraHTTPHeaders({ "x-forwarded-for": syntheticClientAddress() });
	await page.goto(new URL(path, stack.webUrl).toString());
	await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
}

export async function createLocalChat(page: Page, title: string): Promise<void> {
	const stack = await readStackRuntime();
	await page.goto(new URL("/", stack.webUrl).toString());
	await expect(page.getByRole("button", { name: "New chat" }).first()).toBeVisible();
	await page.getByRole("button", { name: "New chat" }).first().click();
	await expect(page.getByText("Start a local chat")).toBeVisible();
	await page.getByLabel("Chat name").fill(title);
	await page.getByLabel("First session name").first().fill(`${title} session`);
	await page.getByRole("button", { name: "Create", exact: true }).click();
	await expect(page).toHaveURL(/\/chat\//u);
	await expect(page.getByRole("heading", { name: title })).toBeVisible();
}
