import { expect, type Locator, type Page } from "@playwright/test";
import { readStackRuntime } from "./stack.ts";

/**
 * The server allows 100 session reads a minute for each client address. The suite loads more pages
 * than that, so every opened page is its own client, from the range reserved for benchmarks.
 */
function syntheticClientAddress(): string {
	const host = Math.floor(Math.random() * 65_534) + 1;
	return `198.18.${host >> 8}.${host & 255}`;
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

/**
 * The area a tap can land on: the drawn box plus any expanded hit area. Compact touch controls
 * are drawn smaller than their 44px target (F-LAY-06), so a bounding box understates them.
 */
export async function hitSize(target: Locator): Promise<{ height: number; width: number }> {
	await target.scrollIntoViewIfNeeded();
	return target.evaluate((node) => {
		const element = node as unknown as {
			readonly ownerDocument: { elementFromPoint(x: number, y: number): unknown };
			contains(other: unknown): boolean;
			getBoundingClientRect(): { height: number; left: number; top: number; width: number };
		};
		const rect = element.getBoundingClientRect();
		const centerX = rect.left + rect.width / 2;
		const centerY = rect.top + rect.height / 2;
		const reach = (dx: number, dy: number): number => {
			let distance = 0;
			while (distance < 200) {
				const step = distance + 1;
				const at = element.ownerDocument.elementFromPoint(centerX + dx * step, centerY + dy * step);
				if (at === null || !element.contains(at)) break;
				distance = step;
			}
			return distance;
		};
		return {
			height: reach(0, -1) + reach(0, 1) + 1,
			width: reach(-1, 0) + reach(1, 0) + 1,
		};
	});
}
