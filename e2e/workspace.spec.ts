import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";

const SHOT_DIR = process.env.WORKSPACE_SHOT_DIR ?? "";

async function maybeShot(page: Page, name: string): Promise<void> {
	if (!SHOT_DIR) return;
	await fs.mkdir(SHOT_DIR, { recursive: true });
	await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
	await page.evaluate((value) => {
		const win = globalThis as unknown as {
			readonly localStorage: { setItem: (key: string, val: string) => void };
			readonly document: {
				readonly documentElement: {
					classList: { toggle: (name: string, force: boolean) => void };
					style: { colorScheme: string };
				};
			};
		};
		win.localStorage.setItem("tsukaima.webui.theme", value);
		win.document.documentElement.classList.toggle("dark", value === "dark");
		win.document.documentElement.style.colorScheme = value;
	}, theme);
}

async function setLocale(page: Page, locale: "en" | "zh-cn"): Promise<void> {
	await page.evaluate((value) => {
		const win = globalThis as unknown as {
			readonly localStorage: { setItem: (key: string, val: string) => void };
			readonly document: { cookie: string; documentElement: { lang: string } };
		};
		win.localStorage.setItem("PARAGLIDE_LOCALE", value);
		win.document.cookie = `PARAGLIDE_LOCALE=${value}; path=/; max-age=31536000; samesite=lax`;
		win.document.documentElement.lang = value === "zh-cn" ? "zh-CN" : "en";
	}, locale);
}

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

async function fulfillJson(route: Route, data: unknown): Promise<void> {
	await route.fulfill({
		body: JSON.stringify({ json: data }),
		contentType: "application/json",
		status: 200,
	});
}

function buildWorkspaceFixtures() {
	const nowIso = new Date().toISOString();
	const codingSession = {
		baseline: null,
		channelId: null,
		chat: {
			id: "chat-ws-coding",
			kind: "workspace",
			platformConversationId: null,
			status: "active",
			title: "Settings form validation",
		},
		createdAt: nowIso,
		id: "ws-coding-1",
		isReceiving: true,
		kind: "workspace",
		status: "active",
		title: "Settings form validation",
		updatedAt: nowIso,
	};
	const codingSummary = {
		baseRef: "fix/settings-form",
		chatObjectId: "chat-ws-coding",
		createdAt: nowIso,
		goal: "Add required and range validation to settings form",
		id: "ws-coding-1",
		latestMessage: {
			contentText: "Updating form.tsx and validation tests",
			deliveryMode: "follow-up",
			deliveryStatus: "sent",
			direction: "outbound",
			durableEntryId: null,
			id: "m-latest",
			kind: "webui",
			occurredAt: nowIso,
			parts: [{ text: "Updating form.tsx and validation tests", type: "text" }],
			platformMessageId: null,
			replyToMessageId: null,
			runId: null,
			segmentIndex: null,
			seq: 1,
			senderDisplayName: "",
			senderExternalId: "tsukaima",
			senderKind: "assistant",
			triggerClassification: "direct",
		},
		parentSessionId: null,
		repositoryRoot: "/repo/synthetic",
		tags: ["settings", "validation"],
		taskId: "task-coding-1",
		taskStatus: "in_progress",
		title: "Settings form validation",
		updatedAt: nowIso,
		workspaceKind: "coding",
	};
	const codingDetail = {
		proposals: [
			{
				changedFiles: ["apps/web/src/form.tsx", "apps/web/src/form.test.tsx"],
				id: "prop-1",
				requiresRestart: true,
				status: "pending_approval",
				title: "Add settings form validation",
			},
		],
		references: [],
		session: codingSession,
		todos: [
			{
				content: "Inspect existing form structure",
				createdAt: nowIso,
				id: "t-1",
				sortOrder: 0,
				status: "completed",
				updatedAt: nowIso,
			},
			{
				content: "Add range validation",
				createdAt: nowIso,
				id: "t-2",
				sortOrder: 1,
				status: "in_progress",
				updatedAt: nowIso,
			},
		],
		workspace: codingSummary,
	};

	const sandboxSession = {
		...codingSession,
		chat: { ...codingSession.chat, id: "chat-ws-sandbox", title: "Sandbox analysis" },
		id: "ws-sandbox-1",
		title: "Sandbox analysis",
	};
	const sandboxSummary = {
		...codingSummary,
		baseRef: "",
		chatObjectId: "chat-ws-sandbox",
		goal: "Parse CSV in sandbox",
		id: "ws-sandbox-1",
		repositoryRoot: "",
		tags: ["csv"],
		taskId: "task-sandbox-1",
		taskStatus: "completed",
		title: "Sandbox analysis",
		workspaceKind: "sandbox",
	};
	const sandboxDetail = {
		proposals: [],
		references: [],
		session: sandboxSession,
		todos: [],
		workspace: sandboxSummary,
	};

	const maintenanceSession = {
		...codingSession,
		chat: { ...codingSession.chat, id: "chat-ws-maint", title: "Nightly hygiene" },
		id: "ws-maint-1",
		title: "Nightly hygiene",
	};
	const maintenanceSummary = {
		...codingSummary,
		baseRef: "",
		chatObjectId: "chat-ws-maint",
		goal: "Clean expired media",
		id: "ws-maint-1",
		repositoryRoot: "",
		tags: ["hygiene"],
		taskId: "task-maint-1",
		taskStatus: "awaiting_approval",
		title: "Nightly hygiene",
		workspaceKind: "maintenance",
	};
	const maintenanceDetail = {
		proposals: [],
		references: [],
		session: maintenanceSession,
		todos: [],
		workspace: maintenanceSummary,
	};

	return {
		codingDetail,
		codingSession,
		codingSummary,
		maintenanceDetail,
		maintenanceSession,
		maintenanceSummary,
		nowIso,
		sandboxDetail,
		sandboxSession,
		sandboxSummary,
	};
}

test.describe("WebUI v2 Workspace", () => {
	test("hides Changes tab and repository meta on sandbox and maintenance workspaces (P-WS-17)", async ({
		page,
	}) => {
		const fx = buildWorkspaceFixtures();
		await page.route("**/rpc/admin/**", async (route) => {
			const url = route.request().url();
			if (url.includes("/admin/workspace/list")) {
				return fulfillJson(route, [fx.codingSummary, fx.sandboxSummary, fx.maintenanceSummary]);
			}
			if (url.includes("/admin/workspace/get")) {
				const body = route.request().postData() ?? "";
				if (body.includes("ws-sandbox-1")) return fulfillJson(route, fx.sandboxDetail);
				if (body.includes("ws-maint-1")) return fulfillJson(route, fx.maintenanceDetail);
				return fulfillJson(route, fx.codingDetail);
			}
			if (url.includes("/admin/sessions/get")) {
				const body = route.request().postData() ?? "";
				if (body.includes("ws-sandbox-1")) return fulfillJson(route, fx.sandboxSession);
				if (body.includes("ws-maint-1")) return fulfillJson(route, fx.maintenanceSession);
				return fulfillJson(route, fx.codingSession);
			}
			if (url.includes("/admin/sessions/messages")) {
				return fulfillJson(route, { messages: [], nextCursor: null });
			}
			if (url.includes("/admin/sessions/queue/list")) {
				return fulfillJson(route, { available: true, items: [] });
			}
			if (url.includes("/admin/workspace/git")) {
				return fulfillJson(route, {
					file: null,
					files: [{ path: "apps/web/src/form.tsx", status: "M" }],
					truncated: false,
				});
			}
			return route.continue();
		});

		await openAuthenticatedPage(page, "/workspace/ws-sandbox-1");
		await expect(page.getByRole("heading", { name: "Sandbox analysis" })).toBeVisible();
		await expect(page.getByRole("tab", { name: /Changes|改动/u })).toHaveCount(0);
		await expect(page.getByText(/Based on|基于/u)).toHaveCount(0);
		await expect(page.getByText(/files changed|个文件/u)).toHaveCount(0);

		await openAuthenticatedPage(page, "/workspace/ws-maint-1");
		await expect(page.getByRole("heading", { name: "Nightly hygiene" })).toBeVisible();
		await expect(page.getByRole("tab", { name: /Changes|改动/u })).toHaveCount(0);
		await expect(page.getByText(/Based on|基于/u)).toHaveCount(0);
		await expect(page.getByText(/files changed|个文件/u)).toHaveCount(0);
	});

	test("persists unsent composer draft across reload (P-WS-14)", async ({ page }) => {
		await openAuthenticatedPage(page, "/workspace");
		await page.getByRole("button", { name: "New", exact: true }).first().click();
		await expect(page).toHaveURL(/\/workspace\//u);

		const composer = page.getByRole("textbox").last();
		await expect(composer).toBeVisible();
		await composer.fill("Keep this draft after reload");
		await page.reload();
		await expect(page.getByRole("textbox").last()).toHaveValue("Keep this draft after reload");
	});

	test("captures desktop and mobile screenshots and verifies no mobile overflow (P-WS-18)", async ({
		browser,
	}) => {
		const fx = buildWorkspaceFixtures();
		const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		try {
			const page = await desktopCtx.newPage();
			await page.route("**/rpc/admin/**", async (route) => {
				const url = route.request().url();
				if (url.includes("/admin/workspace/list")) {
					return fulfillJson(route, [fx.codingSummary, fx.sandboxSummary, fx.maintenanceSummary]);
				}
				if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
				if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
				if (url.includes("/admin/sessions/messages")) {
					return fulfillJson(route, { messages: [], nextCursor: null });
				}
				if (url.includes("/admin/sessions/queue/list")) {
					return fulfillJson(route, {
						available: true,
						items: [
							{
								createdAt: fx.nowIso,
								delivery: "queue",
								id: "q-demo-1",
								text: "Update English and Chinese labels too",
							},
						],
					});
				}
				if (url.includes("/admin/workspace/git")) {
					return fulfillJson(route, {
						file: null,
						files: [
							{ path: "apps/web/src/form.tsx", status: "M" },
							{ path: "apps/web/src/form.test.tsx", status: "A" },
						],
						truncated: false,
					});
				}
				return route.continue();
			});

			await openAuthenticatedPage(page, "/workspace/ws-coding-1");
			await setLocale(page, "zh-cn");
			await page.reload();
			await expect(page.getByRole("heading", { name: "Settings form validation" })).toBeVisible();
			await setTheme(page, "light");
			await maybeShot(page, "workspace-desktop-light-zh.png");
			await setTheme(page, "dark");
			await maybeShot(page, "workspace-desktop-dark-zh.png");
			await setLocale(page, "en");
			await setTheme(page, "light");
			await page.reload();
			await expect(page.getByRole("heading", { name: "Settings form validation" })).toBeVisible();
			await maybeShot(page, "workspace-desktop-light-en.png");
		} finally {
			await desktopCtx.close();
		}

		const mobileCtx = await browser.newContext({
			hasTouch: true,
			isMobile: true,
			viewport: { width: 390, height: 844 },
		});
		try {
			const page = await mobileCtx.newPage();
			await page.route("**/rpc/admin/**", async (route) => {
				const url = route.request().url();
				if (url.includes("/admin/workspace/list")) {
					return fulfillJson(route, [fx.codingSummary, fx.sandboxSummary, fx.maintenanceSummary]);
				}
				if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
				if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
				if (url.includes("/admin/sessions/messages")) {
					return fulfillJson(route, { messages: [], nextCursor: null });
				}
				if (url.includes("/admin/sessions/queue/list")) {
					return fulfillJson(route, { available: true, items: [] });
				}
				if (url.includes("/admin/workspace/git")) {
					return fulfillJson(route, {
						file: null,
						files: [{ path: "apps/web/src/form.tsx", status: "M" }],
						truncated: false,
					});
				}
				return route.continue();
			});

			await openAuthenticatedPage(page, "/workspace/ws-coding-1");
			await expect(page.getByRole("heading", { name: "Settings form validation" })).toBeVisible();
			expect(await hasHorizontalOverflow(page)).toBe(false);

			const composerBox = await page.getByRole("textbox").last().boundingBox();
			const tabBarBox = await page.locator("nav").last().boundingBox();
			if (composerBox && tabBarBox) {
				expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(tabBarBox.y + 2);
			}

			await setTheme(page, "light");
			await maybeShot(page, "workspace-mobile-light.png");
			await setTheme(page, "dark");
			await maybeShot(page, "workspace-mobile-dark.png");
		} finally {
			await mobileCtx.close();
		}
	});
});
