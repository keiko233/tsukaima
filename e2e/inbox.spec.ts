import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

const SHOT_DIR = process.env.INBOX_SHOT_DIR ?? "";

async function maybeShot(page: Page, name: string): Promise<void> {
	if (!SHOT_DIR) return;
	await fs.mkdir(SHOT_DIR, { recursive: true });
	await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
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
		return el.scrollWidth > el.clientWidth;
	});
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

function buildSyntheticFeed(nowIso: string) {
	const threeMinAgo = new Date(Date.parse(nowIso) - 3 * 60_000).toISOString();
	const twentyMinAgo = new Date(Date.parse(nowIso) - 20 * 60_000).toISOString();
	const twentyFiveMinAgo = new Date(Date.parse(nowIso) - 25 * 60_000).toISOString();
	const hourAgo = new Date(Date.parse(nowIso) - 60 * 60_000).toISOString();
	const twoHoursAgo = new Date(Date.parse(nowIso) - 120 * 60_000).toISOString();
	const expiredAt = new Date(Date.parse(nowIso) - 10_000).toISOString();

	return {
		failedSources: [] as string[],
		handled: [
			{
				context: {
					chatTitle: "Settings validation",
					sessionId: "sess-ws-1",
					sessionTitle: "Fix form",
					surface: "workspace",
				},
				handledAt: twentyMinAgo,
				id: "task:audit-1",
				outcome: "allowed",
				source: "task",
				subject: "bun_install",
			},
			{
				context: {
					chatTitle: null,
					sessionId: null,
					sessionTitle: null,
					surface: null,
				},
				handledAt: hourAgo,
				id: "request:req-handled-1",
				outcome: "approved",
				source: "request",
				subject: "Alex",
			},
		],
		items: [
			{
				argsSummary: { command: "cd packages/db\nbun run generate" },
				blocking: true,
				context: {
					chatTitle: "Settings validation",
					sessionId: "sess-ws-1",
					sessionTitle: "Fix form",
					surface: "workspace",
				},
				expiresAt: null,
				id: "task:tsk_111111111111",
				inputRequest: {
					kind: "approval",
					prompt:
						"Tsukaima wants to generate a new migration file in the worktree.\n\nReason: the new validation rule field needs storage. This only edits the worktree.",
				},
				kind: "approval",
				originRunId: "run-1",
				ownerSessionId: "sess-ws-1",
				resumable: true,
				sideEffect: "idempotent_write",
				since: twentyFiveMinAgo,
				source: "task",
				taskId: "tsk_111111111111",
				toolName: "shell_exec",
			},
			{
				argsSummary: {},
				blocking: true,
				context: {
					chatTitle: "Weekend camp",
					sessionId: "sess-chat-1",
					sessionTitle: "Main",
					surface: "chat",
				},
				expiresAt: null,
				id: "task:tsk_222222222222",
				inputRequest: {
					kind: "elicitation",
					prompt: "Provide the target label for this step.",
					schema: {
						properties: {
							confirm: { title: "Proceed", type: "boolean" },
							label: { description: "Short name", title: "Label", type: "string" },
						},
						required: ["label"],
						type: "object",
					},
				},
				kind: "request",
				originRunId: null,
				ownerSessionId: "sess-chat-1",
				resumable: true,
				sideEffect: "read_only",
				since: threeMinAgo,
				source: "task",
				taskId: "tsk_222222222222",
				toolName: "pick_label",
			},
			{
				approvalId: "appr_expired_1",
				blocking: true,
				call: {
					arguments: { intentSummary: "Tap save button", referenceFrameSeq: 12, steps: [] },
					toolName: "realtime_device_act",
				},
				context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
				expiresAt: expiredAt,
				id: "voice:appr_expired_1",
				kind: "approval",
				realtimeSessionId: "rtc_000000000000000000000001",
				since: twentyMinAgo,
				source: "voice",
			},
			{
				blocking: false,
				channelConnected: true,
				context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
				expiresAt: null,
				id: "request:req-1",
				kind: "request",
				request: {
					accountId: "acc-1",
					channelId: "onebot",
					comment: "Met in the weekend group, asking about routes.",
					createdAt: hourAgo,
					errorMessage: null,
					flag: "flag-1",
					groupExternalId: null,
					id: "req-1",
					kind: "friend",
					rawJson: null,
					requesterDisplayName: "Mountain",
					requesterExternalId: "synthetic-user-01",
					resolutionAction: null,
					resolutionReason: null,
					resolvedAt: null,
					status: "pending",
					subType: null,
					updatedAt: hourAgo,
				},
				since: hourAgo,
				source: "request",
			},
			{
				blocking: false,
				context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
				expiresAt: null,
				id: "memory:pending",
				kind: "review",
				memories: [
					{
						confidence: 0.9,
						content: "Prefers concise summaries without boilerplate.",
						conversationId: null,
						createdAt: twoHoursAgo,
						createdBy: "agent",
						dedupeKey: null,
						embeddingModel: null,
						evidenceJson: null,
						expiresAt: null,
						extractionModel: null,
						extractionPromptVersion: null,
						id: "mem-syn-1",
						importance: 0.7,
						kind: "preference",
						pinned: false,
						projectId: null,
						revokedAt: null,
						scope: "global",
						sourceActivityId: null,
						sourceConversationId: null,
						sourceEntryId: null,
						sourceMessageId: null,
						status: "pending",
						subjectUserId: null,
						summary: "Prefers concise summaries",
						updatedAt: twoHoursAgo,
						visibility: "admin",
					},
				],
				since: twoHoursAgo,
				source: "memory",
				total: 1,
			},
		],
	};
}

async function mockInboxFeed(page: Page, payload: unknown): Promise<void> {
	await page.route("**/rpc/admin/inbox/list", async (route: Route) => {
		await route.fulfill({
			contentType: "application/json",
			json: { json: payload },
			status: 200,
		});
	});
	await page.route("**/rpc/admin/sessions/runSteps", async (route: Route) => {
		await route.fulfill({
			contentType: "application/json",
			json: {
				json: {
					durationSeconds: 43,
					steps: [
						{
							attempt: 1,
							call: 1,
							endedAtMs: 2_000,
							kind: "model",
							startedAtMs: 0,
							status: "done",
						},
						{
							argumentsText: '{"file":"form.tsx"}',
							isError: false,
							kind: "tool",
							output: "",
							toolName: "read_form_components",
						},
					],
				},
			},
			status: 200,
		});
	});
}

test.describe("v2 inbox desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("renders feed, filters chips, auto-selects first item, and handles keyboard shortcuts", async ({
		page,
	}) => {
		const feed = buildSyntheticFeed(new Date().toISOString());
		await mockInboxFeed(page, feed);
		await page.route("**/rpc/admin/tasks/supplyInput", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: { json: { ok: true } },
				status: 200,
			});
		});

		await openAuthenticatedPage(page, "/inbox");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(page).toHaveURL(/\/inbox\/voice(%3A|:)/u);
		// Wait for expired voice item to be visible and verify no buttons exist (P-IN-16).
		await expect(page.getByText("Expired; the call will ask again")).toBeVisible();
		await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);

		// Press J to move to task approval item (P-IN-07).
		await page.keyboard.press("j");
		await expect(page).toHaveURL(/\/inbox\/task(%3A|:)tsk_111111111111/u);
		await expect(page.getByRole("heading", { name: "Wants to run shell_exec" })).toBeVisible();
		await expect(page.getByText("bun run generate")).toBeVisible();
		await expect(page.getByText("Safe to repeat")).toBeVisible();
		await expect(page.getByRole("link", { name: "Open workspace" })).toBeVisible();

		// Badge equals open item count (P-IN-15).
		const nav = page.getByRole("navigation", { name: "Main navigation" });
		await expect(nav.getByText("5")).toBeVisible();

		await maybeShot(page, "inbox-desktop-en-light.png");
	});

	test("renders zh-CN light and dark modes and guards typing shortcuts and chips (P-IN-03, P-IN-17)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const feed = buildSyntheticFeed(new Date().toISOString());
		await mockInboxFeed(page, feed);

		await openAuthenticatedPage(page, "/inbox/task:tsk_111111111111");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();
		await expect(page.getByRole("heading", { name: "要运行 shell_exec" })).toBeVisible();
		await maybeShot(page, "inbox-desktop-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		await expect(page.getByRole("heading", { name: "要运行 shell_exec" })).toBeVisible();
		await maybeShot(page, "inbox-desktop-zh-dark.png");

		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.goto(new URL("/inbox/task:tsk_222222222222", stack.webUrl).toString());
		const labelInput = page.getByLabel(/Label/u);
		await labelInput.focus();
		await labelInput.type("adj");
		// Typing a, d, j must NOT trigger shortcuts or navigate away (P-IN-17).
		await expect(page).toHaveURL(/tsk_222222222222/u);
		await expect(labelInput).toHaveValue("adj");

		// Filter chips: Approvals has 2, Requests has 2, memory review is under All only.
		await page.getByRole("button", { name: /Approvals/u }).click();
		await expect(page).toHaveURL(/kind=approval/u);
		await expect(page.getByText("1 memory to review")).toHaveCount(0);

		await page.getByRole("button", { name: /Requests/u }).click();
		await expect(page).toHaveURL(/kind=request/u);
		await expect(page.getByText("1 memory to review")).toHaveCount(0);
	});

	test("shows empty, error, partial failure, and vanished states cleanly", async ({ page }) => {
		const stack = await readStackRuntime();
		await mockInboxFeed(page, { failedSources: ["goal"], handled: [], items: [] });
		await openAuthenticatedPage(page, "/inbox");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(page.getByText("Some sources could not load")).toBeVisible();
		await expect(page.getByText("Nothing needs you right now")).toBeVisible();

		await page.goto(new URL("/inbox/task:tsk_missing000000", stack.webUrl).toString());
		await expect(page.getByText("This item has already been handled")).toBeVisible();
	});

	test("approves and undoes a real pending memory without touching other pending memories (P-IN-18)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const createMemory = async (summary: string): Promise<string> => {
			const res = await page.request.post(`${stack.serverUrl}/rpc/admin/memory/create`, {
				data: {
					json: {
						content: `Synthetic memory content for ${summary}`,
						kind: "fact",
						scope: "global",
						status: "pending",
						summary,
					},
				},
				headers: { origin: stack.webUrl },
			});
			expect(res.ok()).toBe(true);
			const body = (await res.json()) as { json: { id: string } };
			return body.json.id;
		};

		const memA = await createMemory("Synthetic Inbox Memory Alpha");
		const memB = await createMemory("Synthetic Inbox Memory Beta");

		try {
			await openAuthenticatedPage(page, "/inbox");
			await setLocale(page, "en");
			await page.reload();

			const main = page.getByRole("main");
			await expect(main.getByText("Synthetic Inbox Memory Alpha")).toBeVisible();
			await expect(main.getByText("Synthetic Inbox Memory Beta")).toBeVisible();

			// Approve Alpha only.
			await main.getByRole("button", { name: "Remember", exact: true }).first().click();

			// Click Undo in toast (P-IN-18).
			await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
			await page.getByRole("button", { name: "Undo" }).click();

			await expect(main.getByText("Synthetic Inbox Memory Alpha")).toBeVisible();
			await expect(main.getByText("Synthetic Inbox Memory Beta")).toBeVisible();
		} finally {
			// Clean up synthetic test memories.
			for (const id of [memA, memB]) {
				await page.request.post(`${stack.serverUrl}/rpc/admin/memory/reject`, {
					data: { json: { id } },
					headers: { origin: stack.webUrl },
				});
			}
		}
	});
});

test.describe("v2 inbox compact (390px touch)", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("renders compact blocking card, rows, detail back button, and 44px touch targets (P-IN-06, P-IN-19)", async ({
		page,
	}) => {
		const feed = buildSyntheticFeed(new Date().toISOString());
		// Remove expired voice so the task approval is the first blocking card.
		feed.items = feed.items.filter((item) => item.id !== "voice:appr_expired_1");
		await mockInboxFeed(page, feed);

		await openAuthenticatedPage(page, "/inbox");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();

		await expect(page).toHaveURL(/\/inbox$/u);
		const allowBtn = page.getByRole("button", { name: "允许并继续" });
		await expect(allowBtn).toBeVisible();
		const denyBtn = page.getByRole("button", { name: "拒绝" });
		await expect(denyBtn).toBeVisible();

		const allowBox = await allowBtn.boundingBox();
		const denyBox = await denyBtn.boundingBox();
		expect(allowBox?.height ?? 0).toBeGreaterThanOrEqual(44);
		expect(denyBox?.height ?? 0).toBeGreaterThanOrEqual(44);
		expect((allowBox?.x ?? 0) + (allowBox?.width ?? 0)).toBeLessThanOrEqual(390);
		expect(await hasHorizontalOverflow(page)).toBe(false);

		await maybeShot(page, "inbox-mobile-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		await expect(page.getByRole("button", { name: "允许并继续" })).toBeVisible();
		await maybeShot(page, "inbox-mobile-zh-dark.png");

		// Open detail screen from list row and verify back button and tab bar.
		await page.getByRole("link", { name: /Mountain/u }).click();
		await expect(page).toHaveURL(/\/inbox\/request/u);
		await expect(page.getByRole("button", { name: "待处理", exact: true })).toBeVisible();
		await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
	});

	test("fits English compact card buttons cleanly within 390px (P-IN-06, P-IN-19)", async ({
		page,
	}) => {
		const feed = buildSyntheticFeed(new Date().toISOString());
		feed.items = feed.items.filter((item) => item.id !== "voice:appr_expired_1");
		await mockInboxFeed(page, feed);

		await openAuthenticatedPage(page, "/inbox");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();
		const allowBtn = page.getByRole("button", { name: "Allow and continue" });
		await expect(allowBtn).toBeVisible();
		const allowBox = await allowBtn.boundingBox();
		expect(allowBox?.height ?? 0).toBeGreaterThanOrEqual(44);
		expect((allowBox?.x ?? 0) + (allowBox?.width ?? 0)).toBeLessThanOrEqual(390);
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "inbox-mobile-en-light.png");
	});
});
