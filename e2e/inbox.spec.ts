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
		win.localStorage.setItem("tsukaima.webui.locale-pref", value);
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

	test("shows single error, empty, partial failure, and vanished states cleanly (B16)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		await mockInboxFeed(page, { failedSources: ["goal"], handled: [], items: [] });
		await openAuthenticatedPage(page, "/inbox");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		const main = page.getByRole("main");
		await expect(main.getByText("Some sources could not load")).toBeVisible();
		await expect(page.getByText("Nothing needs you right now")).toHaveCount(0);

		// Empty feed: single EmptyState in main only.
		await page.route("**/rpc/admin/inbox/list", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: { json: { failedSources: [], handled: [], items: [] } },
				status: 200,
			});
		});
		await page.reload();
		await expect(page.getByText("Nothing needs you right now")).toHaveCount(1);
		await expect(main.getByText("Nothing needs you right now")).toBeVisible();

		// Failed feed: single ErrorState in main and no 0 counts on chips.
		await page.route("**/rpc/admin/inbox/list", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: { json: { code: "INTERNAL_SERVER_ERROR", message: "Feed down" } },
				status: 500,
			});
		});
		await page.reload();
		await expect(page.getByText("Could not load Inbox")).toHaveCount(1);
		await expect(main.getByText("Could not load Inbox")).toBeVisible();
		await expect(page.getByRole("button", { name: /^All$/u })).toBeVisible();

		// Vanished item state.
		await page.route("**/rpc/admin/inbox/list", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: { json: { failedSources: [], handled: [], items: [] } },
				status: 200,
			});
		});
		await page.goto(new URL("/inbox/task:tsk_missing000000", stack.webUrl).toString());
		await expect(page.getByText("This item has already been handled")).toBeVisible();
	});

	test("guards held A key, 500ms cooldown, select placeholder, focus, drafts, and J stop (B1, B2, B5, B6, B8, B12, B13, B17)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const now = new Date();
		const supplyCalls: unknown[] = [];
		const baseItems = buildSyntheticFeed(now.toISOString()).items.filter(
			(item) => item.id !== "voice:appr_expired_1",
		);
		const longEnumTask = {
			argsSummary: {},
			blocking: true,
			context: {
				chatTitle: "Enum chat",
				sessionId: "s-enum",
				sessionTitle: "Main",
				surface: "chat",
			},
			expiresAt: null,
			id: "task:tsk_333333333333",
			inputRequest: {
				kind: "elicitation",
				prompt: "Pick a target option.",
				schema: {
					properties: {
						label: { title: "Label", type: "string" },
						option: {
							enum: ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"],
							title: "Target option",
							type: "string",
						},
					},
					required: ["label", "option"],
					type: "object",
				},
			},
			kind: "request",
			originRunId: null,
			ownerSessionId: "s-enum",
			resumable: true,
			sideEffect: "read_only",
			since: new Date(now.getTime() - 1_000).toISOString(),
			source: "task",
			taskId: "tsk_333333333333",
			toolName: "choose_option",
		};
		const feed = { failedSources: [], handled: [], items: [...baseItems, longEnumTask] };
		await mockInboxFeed(page, feed);
		await page.route("**/rpc/admin/tasks/supplyInput", async (route: Route) => {
			supplyCalls.push(route.request().postDataJSON());
			await route.fulfill({
				contentType: "application/json",
				json: { json: { ok: true } },
				status: 200,
			});
		});

		await openAuthenticatedPage(page, "/inbox/task:tsk_333333333333");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		// B5: empty Select shows placeholder.
		await expect(page.getByText("Choose an option")).toBeVisible();
		// B6: blocked send focuses the first invalid field (Label).
		await page.getByRole("button", { name: "Send answer" }).click();
		await expect(page.getByLabel(/Label/u)).toBeFocused();
		// B12: draft persists across switching items.
		await page.getByLabel(/Label/u).fill("Keep me");
		await page.getByRole("link", { name: /Wants to run shell_exec/u }).click();
		await expect(page).toHaveURL(/tsk_111111111111/u);
		await page.getByRole("link", { name: /choose_option/u }).click();
		await expect(page.getByLabel(/Label/u)).toHaveValue("Keep me");

		// B1: held A (repeat: true) does not approve.
		await page.getByRole("link", { name: /Wants to run shell_exec/u }).click();
		await expect(page).toHaveURL(/tsk_111111111111/u);
		await page.evaluate(() => {
			const g = globalThis as unknown as {
				readonly KeyboardEvent: new (type: string, init: { key: string; repeat: boolean }) => Event;
				readonly dispatchEvent: (event: Event) => boolean;
			};
			g.dispatchEvent(new g.KeyboardEvent("keydown", { key: "a", repeat: true }));
		});
		expect(supplyCalls.length).toBe(0);

		// B8: answering item 1 selects item after it in list order.
		await page.keyboard.press("a");
		await expect.poll(() => supplyCalls.length).toBe(1);
		await expect(page).toHaveURL(/tsk_222222222222/u);
		// B1: A/D within 500ms after auto-advance must be ignored.
		await page.keyboard.press("d");
		expect(supplyCalls.length).toBe(1);

		// B13: J moves on from the last but one item and stops at the last (groups sort oldest first).
		await page.goto(new URL("/inbox/memory:pending", stack.webUrl).toString());
		await expect(page.getByRole("heading", { level: 1, name: "1 memory to review" })).toBeVisible();
		await page.keyboard.press("j");
		await expect(page).toHaveURL(/request(%3A|:)req-1/u);
		await expect(page.getByRole("heading", { level: 1, name: /Mountain/u })).toBeVisible();
		await page.keyboard.press("j");
		await page.waitForTimeout(300);
		await expect(page).toHaveURL(/request(%3A|:)req-1/u);
	});

	test("renders localized goal events, Pause toast action, and matching hints (B3, B4, B17, B18)", async ({
		page,
	}) => {
		const nowIso = new Date().toISOString();
		const pausedCalls: unknown[] = [];
		const goalItem = {
			blocking: true,
			context: {
				chatTitle: "Goal chat",
				sessionId: "s-goal",
				sessionTitle: "Goal",
				surface: "goal",
			},
			expiresAt: null,
			goal: {
				activeExecutionId: null,
				activeJobId: null,
				adapterKind: "device",
				allowedCapabilities: [],
				budget: {
					maxActions: 10,
					maxConsecutiveFailures: 3,
					maxIdleMs: 600_000,
					maxModelTurns: 10,
					maxWallTimeMs: 600_000,
				},
				checklist: [],
				checkpoint: { lastReason: "   ", sideEffectPending: false },
				constraints: [],
				createdAt: nowIso,
				durableConversationId: "dc-1",
				failureReason: "",
				id: "goal-1",
				lastHeartbeatAt: null,
				nextRunAt: null,
				notebookKey: null,
				notificationState: { lastNotifiedEventSeq: 0, terminalNotified: false },
				objective: "Finish check",
				originChatKind: null,
				ownerDisplayName: null,
				ownerIsAdmin: true,
				ownerPlatformId: null,
				ownerUserId: null,
				parentChatObjectId: null,
				parentSessionId: null,
				sessionId: "s-goal",
				stage: "run",
				status: "needs_attention",
				stopPolicy: {
					mode: "complete_when_done",
					onBudgetExhausted: "pause",
					pauseOnHumanTakeover: true,
				},
				summary: null,
				targetId: null,
				title: "Nightly check",
				updatedAt: nowIso,
				usage: {
					actions: 0,
					consecutiveFailures: 0,
					estimatedCostUsd: 0,
					fastPathSteps: 0,
					fastPathTurns: 0,
					modelTurns: 0,
					stagnantObservations: 0,
					toolCalls: 0,
					wallTimeMs: 0,
				},
				version: 1,
			},
			id: "goal:goal-1",
			kind: "request",
			since: nowIso,
			source: "goal",
		};
		await mockInboxFeed(page, { failedSources: [], handled: [], items: [goalItem] });
		await page.route("**/rpc/admin/goals/events", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: {
					json: [
						{
							actorId: null,
							actorKind: "system",
							createdAt: nowIso,
							eventType: "human_intervened",
							goalId: "goal-1",
							id: "ev-1",
							idempotencyKey: null,
							payload: {},
							seq: 1,
						},
					],
				},
				status: 200,
			});
		});
		await page.route("**/rpc/admin/goals/resume", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: { json: goalItem.goal },
				status: 200,
			});
		});
		await page.route("**/rpc/admin/goals/pause", async (route: Route) => {
			pausedCalls.push(route.request().postDataJSON());
			await route.fulfill({
				contentType: "application/json",
				json: { json: goalItem.goal },
				status: 200,
			});
		});

		await openAuthenticatedPage(page, "/inbox/goal:goal-1");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		const main = page.getByRole("main");
		await expect(main.getByText("It needs a look.")).toBeVisible();
		await expect(main.getByRole("heading", { name: "Recent steps" })).toBeVisible();
		await expect(main.getByText("Human stepped in")).toBeVisible();

		await page.getByRole("button", { name: "Resume goal" }).click();
		await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
		await page.getByRole("button", { name: "Pause" }).click();
		await expect.poll(() => pausedCalls.length).toBe(1);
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

	test("slow answer on item A does not navigate away from item B or wipe its draft (P-IN-07)", async ({
		page,
	}) => {
		const feed = buildSyntheticFeed(new Date().toISOString());
		let releaseApproval: (() => void) | null = null;
		const approvalStarted = new Promise<void>((resolve) => {
			void page.route("**/rpc/admin/tasks/supplyInput", async (route: Route) => {
				resolve();
				await new Promise<void>((done) => {
					releaseApproval = done;
				});
				feed.items = feed.items.filter((item) => item.id !== "task:tsk_111111111111");
				await route.fulfill({
					contentType: "application/json",
					json: { json: { ok: true } },
					status: 200,
				});
			});
		});
		await mockInboxFeed(page, feed);

		await openAuthenticatedPage(page, "/inbox/task%3Atsk_111111111111");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(page.getByRole("button", { name: "Allow and continue" })).toBeVisible();
		await page.getByRole("button", { name: "Allow and continue" }).click();
		await approvalStarted;

		// Switch to task B before task A settles and type a draft.
		await page.getByRole("link", { name: /pick_label/u }).click();
		await expect(page).toHaveURL(/\/inbox\/task(%3A|:)tsk_222222222222/u);
		const inputB = page.getByRole("textbox").first();
		await inputB.fill("keep my draft");
		await expect(inputB).toHaveValue("keep my draft");

		// Release task A's delayed response and verify B stays open with its draft intact.
		releaseApproval?.();
		await expect(page.getByText("Allowed")).toBeVisible();
		await expect(page).toHaveURL(/\/inbox\/task(%3A|:)tsk_222222222222/u);
		await expect(inputB).toHaveValue("keep my draft");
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

	test("counts down a voice compact card and drops its buttons at 0 (B9, P-IN-16)", async ({
		page,
	}) => {
		const nowMs = Date.now();
		const voiceItem = {
			approvalId: "appr_countdown_1",
			blocking: true,
			call: {
				arguments: { intentSummary: "Tap confirm", referenceFrameSeq: 4, steps: [] },
				toolName: "realtime_device_act",
			},
			context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
			expiresAt: new Date(nowMs + 2_200).toISOString(),
			id: "voice:appr_countdown_1",
			kind: "approval",
			realtimeSessionId: "rtc_000000000000000000000002",
			since: new Date(nowMs - 5_000).toISOString(),
			source: "voice",
		};
		await mockInboxFeed(page, { failedSources: [], handled: [], items: [voiceItem] });

		await openAuthenticatedPage(page, "/inbox");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(page.getByText(/\ds left/u)).toBeVisible();
		await expect(page.getByRole("button", { name: "Allow" })).toBeVisible();
		await expect(page.getByText("Expired; the call will ask again")).toBeVisible({
			timeout: 6_000,
		});
		await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Deny" })).toHaveCount(0);
	});
});
