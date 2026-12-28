import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import {
	buildLargeDiff,
	buildWorkspaceFixtures,
	fulfillJson,
	hasHorizontalOverflow,
	setLocale,
	setTheme,
} from "./workspace-fixtures.ts";

const SHOT_DIR = process.env.WORKSPACE_SHOT_DIR ?? "";

async function maybeShot(page: Page, name: string): Promise<void> {
	if (!SHOT_DIR) return;
	await fs.mkdir(SHOT_DIR, { recursive: true });
	await page.waitForTimeout(280);
	await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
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
				return fulfillJson(route, { messages: [], nextCursor: null, runSegments: [] });
			}
			if (url.includes("/admin/sessions/queue/list")) {
				return fulfillJson(route, { available: true, items: [] });
			}
			if (url.includes("/admin/sessions/contextStats")) return fulfillJson(route, fx.contextStats);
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

	test("sends follow-up on Enter via composer (P-WS-13)", async ({ page }) => {
		const fx = buildWorkspaceFixtures();
		const sentModes: Array<{ mode: string; text: string }> = [];

		await page.route("**/rpc/admin/**", async (route) => {
			const url = route.request().url();
			if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
			if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
			if (url.includes("/admin/sessions/get")) {
				return fulfillJson(route, {
					...fx.codingSession,
					harness: { endpoint: "/rpc/harness", threadId: "ws-coding-1" },
				});
			}
			if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
			if (url.includes("/admin/sessions/queue/list")) {
				return fulfillJson(route, { available: true, items: [] });
			}
			if (url.includes("/admin/sessions/contextStats")) return fulfillJson(route, fx.contextStats);
			if (url.includes("/admin/sessions/send")) {
				const raw = JSON.parse(route.request().postData() ?? "{}") as {
					json?: { mode?: string; text?: string };
				};
				const payload = raw.json ?? {};
				sentModes.push({ mode: payload.mode ?? "unknown", text: payload.text ?? "" });
				return fulfillJson(route, {
					...fx.messagesPage.messages[0],
					contentText: payload.text ?? "",
					deliveryMode: payload.mode ?? "follow-up",
					id: `m-sent-${sentModes.length}`,
				});
			}
			if (url.includes("/admin/workspace/git")) {
				return fulfillJson(route, { file: null, files: [], truncated: false });
			}
			return route.continue();
		});

		await openAuthenticatedPage(page, "/workspace/ws-coding-1");
		const composer = page.getByRole("textbox").last();
		await expect(composer).toBeVisible();
		await composer.fill("queued message");
		await composer.press("Enter");
		await expect.poll(() => sentModes.length).toBe(1);
		expect(sentModes[0]).toEqual({ mode: "follow-up", text: "queued message" });
	});

	test("verifies mobile composer stays above tab bar with no overflow (P-WS-18)", async ({
		browser,
	}) => {
		const fx = buildWorkspaceFixtures();
		const mobileCtx = await browser.newContext({
			hasTouch: true,
			isMobile: true,
			viewport: { width: 390, height: 844 },
		});
		try {
			const page = await mobileCtx.newPage();
			await page.route("**/rpc/admin/**", async (route) => {
				const url = route.request().url();
				if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
				if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
				if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
				if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
				if (url.includes("/admin/sessions/contextStats")) {
					return fulfillJson(route, fx.contextStats);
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
		} finally {
			await mobileCtx.close();
		}
	});
});

test.describe("WebUI v2 Workspace Review (PR 2)", () => {
	test("sends two inline comments as one follow-up message and preserves drafts on reload (P-WS-14, P-WS-15)", async ({
		page,
	}) => {
		const fx = buildWorkspaceFixtures();
		const sentMessages: Array<{ mode: string; text: string }> = [];
		const fileADiff = [
			"diff --git a/apps/web/src/form.tsx b/apps/web/src/form.tsx",
			"--- a/apps/web/src/form.tsx",
			"+++ b/apps/web/src/form.tsx",
			"@@ -41,3 +41,4 @@",
			" interface FieldProps {",
			"-  value: string;",
			"+  value: string | undefined;",
			"+  rule?: ValidationRule;",
			" }",
		].join("\n");
		const fileBDiff = [
			"diff --git a/apps/web/src/form.test.tsx b/apps/web/src/form.test.tsx",
			"--- a/apps/web/src/form.test.tsx",
			"+++ b/apps/web/src/form.test.tsx",
			"@@ -10,2 +10,3 @@",
			" test('validation', () => {",
			"+  expect(validate('')).toBeUndefined();",
			" });",
		].join("\n");

		await page.route("**/rpc/admin/**", async (route) => {
			const url = route.request().url();
			if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
			if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
			if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
			if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
			if (url.includes("/admin/sessions/queue/list")) {
				return fulfillJson(route, { available: true, items: [] });
			}
			if (url.includes("/admin/sessions/contextStats")) return fulfillJson(route, fx.contextStats);
			if (url.includes("/admin/sessions/send")) {
				const raw = JSON.parse(route.request().postData() ?? "{}") as {
					json?: { mode?: string; text?: string };
				};
				const payload = raw.json ?? {};
				sentMessages.push({ mode: payload.mode ?? "", text: payload.text ?? "" });
				return fulfillJson(route, {
					...fx.messagesPage.messages[0],
					contentText: payload.text ?? "",
					deliveryMode: payload.mode ?? "follow-up",
					id: "m-review-1",
				});
			}
			if (url.includes("/admin/workspace/git")) {
				const raw = JSON.parse(route.request().postData() ?? "{}") as {
					json?: { path?: string };
				};
				const path = raw.json?.path;
				if (!path) {
					return fulfillJson(route, {
						file: null,
						files: [
							{ path: "apps/web/src/form.tsx", status: "M" },
							{ path: "apps/web/src/form.test.tsx", status: "M" },
						],
						truncated: false,
					});
				}
				return fulfillJson(route, {
					file: {
						code: null,
						diff: path.includes("test") ? fileBDiff : fileADiff,
						truncated: false,
					},
					files: [],
					truncated: false,
				});
			}
			return route.continue();
		});

		await openAuthenticatedPage(
			page,
			"/workspace/ws-coding-1?view=changes&file=apps%2Fweb%2Fsrc%2Fform.tsx",
		);
		await expect(page.getByText("apps/web/src/form.tsx").first()).toBeVisible();

		const addBtnA = page.getByRole("button", { name: "Add comment on line 42" }).first();
		await addBtnA.focus();
		await addBtnA.click();
		await page
			.getByPlaceholder("Describe the change you want on this line…")
			.fill("Keep undefined here");
		await page.getByRole("button", { name: "Save comment" }).click();

		await page.getByRole("link", { name: /form\.test\.tsx/u }).click();
		const addBtnB = page.getByRole("button", { name: "Add comment on line 11" }).first();
		await addBtnB.focus();
		await addBtnB.click();
		await page
			.getByPlaceholder("Describe the change you want on this line…")
			.fill("Check null too");
		await page.getByRole("button", { name: "Save comment" }).click();

		await page.reload();
		await expect(page.getByText("2 comments will be sent to Tsukaima")).toBeVisible();

		await page.getByRole("button", { name: "Request changes" }).click();
		await expect.poll(() => sentMessages.length).toBe(1);
		expect(sentMessages[0]?.mode).toBe("follow-up");
		expect(sentMessages[0]?.text).toContain("apps/web/src/form.tsx:42");
		expect(sentMessages[0]?.text).toContain("Keep undefined here");
		expect(sentMessages[0]?.text).toContain("apps/web/src/form.test.tsx:11");
		expect(sentMessages[0]?.text).toContain("Check null too");
	});

	test("shows Approve and merge dialog with branch, file count, restart notice, and reasonCode (P-WS-16, P-WS-19)", async ({
		page,
	}) => {
		const fx = buildWorkspaceFixtures();
		await page.route("**/rpc/admin/**", async (route) => {
			const url = route.request().url();
			if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
			if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
			if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
			if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
			if (url.includes("/admin/sessions/queue/list")) {
				return fulfillJson(route, { available: true, items: [] });
			}
			if (url.includes("/admin/sessions/contextStats")) return fulfillJson(route, fx.contextStats);
			if (url.includes("/admin/workspace/proposals/review")) {
				return fulfillJson(route, {
					changedFiles: ["apps/web/src/form.tsx", "apps/web/src/form.test.tsx"],
					createdAtMs: Date.now(),
					diffChecksum: "abc",
					id: "prop-1",
					requiresRestart: true,
					sessionId: "ws-coding-1",
					sourceRevision: "deadbeef",
					status: "approved",
					taskId: "task-coding-1",
					title: "Add settings form validation",
					updatedAtMs: Date.now(),
				});
			}
			if (url.includes("/admin/workspace/proposals/merge")) {
				return route.fulfill({
					body: JSON.stringify({
						json: {
							code: "CONFLICT",
							data: { reasonCode: "base_moved" },
							defined: false,
							message: "Base branch moved since proposal snapshot",
							status: 409,
						},
					}),
					contentType: "application/json",
					status: 409,
				});
			}
			if (url.includes("/admin/workspace/git")) {
				return fulfillJson(route, {
					file: { code: null, diff: "@@ -1,1 +1,1 @@\n-old\n+new", truncated: false },
					files: [{ path: "apps/web/src/form.tsx", status: "M" }],
					truncated: false,
				});
			}
			return route.continue();
		});

		await openAuthenticatedPage(
			page,
			"/workspace/ws-coding-1?view=changes&file=apps%2Fweb%2Fsrc%2Fform.tsx",
		);
		await page.getByRole("button", { name: "Approve and merge" }).click();

		const dialog = page.getByRole("alertdialog");
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText("fix/settings-form");
		await expect(dialog).toContainText("2 changed files");
		await expect(dialog).toContainText("Needs restart");

		await dialog.getByRole("button", { name: "Approve and merge" }).click();
		await expect(dialog).toContainText("base_moved");
	});

	test("keeps 3,500-line diff responsive and preserves scroll across 5s refresh", async ({
		browser,
	}) => {
		const fx = buildWorkspaceFixtures();
		const largeDiff = buildLargeDiff(3_500);
		let gitFileFetches = 0;

		const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		try {
			const page = await ctx.newPage();
			await page.route("**/rpc/admin/**", async (route) => {
				const url = route.request().url();
				if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
				if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
				if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
				if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
				if (url.includes("/admin/sessions/queue/list")) {
					return fulfillJson(route, { available: true, items: [] });
				}
				if (url.includes("/admin/sessions/contextStats")) {
					return fulfillJson(route, fx.contextStats);
				}
				if (url.includes("/admin/workspace/git")) {
					const raw = JSON.parse(route.request().postData() ?? "{}") as {
						json?: { path?: string };
					};
					if (!raw.json?.path) {
						return fulfillJson(route, {
							file: null,
							files: [{ path: "apps/web/src/large-file.ts", status: "M" }],
							truncated: false,
						});
					}
					gitFileFetches += 1;
					return fulfillJson(route, {
						file: { code: null, diff: largeDiff, truncated: false },
						files: [],
						truncated: false,
					});
				}
				return route.continue();
			});

			await openAuthenticatedPage(
				page,
				"/workspace/ws-coding-1?view=changes&file=apps%2Fweb%2Fsrc%2Flarge-file.ts",
			);
			const scroller = page.getByTestId("workspace-diff-scroller");
			await expect(scroller).toBeVisible();
			await page.waitForTimeout(200);

			const renderedRows = await scroller.locator("[data-index]").count();
			expect(renderedRows).toBeGreaterThan(0);
			expect(renderedRows).toBeLessThan(200);

			await scroller.evaluate((el) => {
				(el as { scrollTop: number }).scrollTop = 18_000;
			});
			const before = await scroller.evaluate((el) => (el as { scrollTop: number }).scrollTop);
			expect(before).toBeGreaterThan(10_000);

			const initialFetches = gitFileFetches;
			await expect.poll(() => gitFileFetches, { timeout: 10_000 }).toBeGreaterThan(initialFetches);
			await page.waitForTimeout(200);

			const after = await scroller.evaluate((el) => (el as { scrollTop: number }).scrollTop);
			expect(Math.abs(after - before)).toBeLessThan(4);
		} finally {
			await ctx.close();
		}
	});

	test("captures WorkspaceDiff desktop and mobile screenshots", async ({ browser }) => {
		const fx = buildWorkspaceFixtures();
		const diff = [
			"diff --git a/apps/web/src/form.tsx b/apps/web/src/form.tsx",
			"--- a/apps/web/src/form.tsx",
			"+++ b/apps/web/src/form.tsx",
			"@@ -41,13 +41,15 @@",
			" interface FieldProps {",
			"-  value: string;",
			"+  value: string | undefined;",
			"+  rule?: ValidationRule;",
			"   onChange(next: string): void;",
			" }",
			" ",
			" export function Field({ value, rule, onChange }: FieldProps) {",
			"-  const error = null;",
			"+  const error = rule ? validate(value, rule) : undefined;",
			"   return (",
			'     <label className="field">',
			"-      <input value={value} />",
			'+      <input value={value ?? ""} aria-invalid={error !== undefined} />',
			"+      {error && <FieldError id={errorId}>{error}</FieldError>}",
			"     </label>",
			"   );",
			" }",
		].join("\n");

		const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
		try {
			const page = await desktopCtx.newPage();
			await page.route("**/rpc/admin/**", async (route) => {
				const url = route.request().url();
				if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
				if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
				if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
				if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
				if (url.includes("/admin/sessions/queue/list")) {
					return fulfillJson(route, { available: true, items: [] });
				}
				if (url.includes("/admin/sessions/contextStats")) {
					return fulfillJson(route, fx.contextStats);
				}
				if (url.includes("/admin/workspace/git")) {
					const raw = JSON.parse(route.request().postData() ?? "{}") as {
						json?: { path?: string };
					};
					if (!raw.json?.path) {
						return fulfillJson(route, {
							file: null,
							files: [
								{ path: "apps/web/src/form.tsx", status: "M" },
								{ path: "apps/web/src/form.test.tsx", status: "A" },
							],
							truncated: false,
						});
					}
					return fulfillJson(route, {
						file: { code: null, diff, truncated: false },
						files: [],
						truncated: false,
					});
				}
				return route.continue();
			});

			await openAuthenticatedPage(
				page,
				"/workspace/ws-coding-1?view=changes&file=apps%2Fweb%2Fsrc%2Fform.tsx",
			);
			await setLocale(page, "zh-cn");
			await page.reload();
			await setTheme(page, "light");
			await maybeShot(page, "workspace-diff-desktop-light-zh.png");
			await setTheme(page, "dark");
			await maybeShot(page, "workspace-diff-desktop-dark-zh.png");
			await setLocale(page, "en");
			await setTheme(page, "light");
			await page.reload();
			await maybeShot(page, "workspace-diff-desktop-light-en.png");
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
				if (url.includes("/admin/workspace/list")) return fulfillJson(route, [fx.codingSummary]);
				if (url.includes("/admin/workspace/get")) return fulfillJson(route, fx.codingDetail);
				if (url.includes("/admin/sessions/get")) return fulfillJson(route, fx.codingSession);
				if (url.includes("/admin/sessions/messages")) return fulfillJson(route, fx.messagesPage);
				if (url.includes("/admin/sessions/queue/list")) {
					return fulfillJson(route, { available: true, items: [] });
				}
				if (url.includes("/admin/sessions/contextStats")) {
					return fulfillJson(route, fx.contextStats);
				}
				if (url.includes("/admin/workspace/git")) {
					const raw = JSON.parse(route.request().postData() ?? "{}") as {
						json?: { path?: string };
					};
					if (!raw.json?.path) {
						return fulfillJson(route, {
							file: null,
							files: [{ path: "apps/web/src/form.tsx", status: "M" }],
							truncated: false,
						});
					}
					return fulfillJson(route, {
						file: { code: null, diff, truncated: false },
						files: [],
						truncated: false,
					});
				}
				return route.continue();
			});

			await openAuthenticatedPage(
				page,
				"/workspace/ws-coding-1?view=changes&file=apps%2Fweb%2Fsrc%2Fform.tsx",
			);
			expect(await hasHorizontalOverflow(page)).toBe(false);
			await setTheme(page, "light");
			await maybeShot(page, "workspace-diff-mobile-light.png");
			await setTheme(page, "dark");
			await maybeShot(page, "workspace-diff-mobile-dark.png");
		} finally {
			await mobileCtx.close();
		}
	});
});
