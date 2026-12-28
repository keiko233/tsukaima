import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { createLocalChat, openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

const SHOT_DIR = process.env.TASKS_SHOT_DIR ?? "";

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

function rpcOk(route: Route, json: unknown) {
	return route.fulfill({
		contentType: "application/json",
		json: { json },
		status: 200,
	});
}

function makeTask(
	id: string,
	status: string,
	nowMs: number,
	overrides: Record<string, unknown> = {},
) {
	return {
		blockingMode: "auto_detach",
		canRetry: status === "failed",
		completedAtMs: status === "completed" || status === "failed" ? nowMs - 30_000 : null,
		createdAtMs: nowMs - 300_000,
		deadlineAtMs: nowMs + 600_000,
		detached: true,
		driver: "plugin_tool",
		errorCode: null,
		errorMessage: null,
		hasArtifactOutput: false,
		heartbeatAtMs: nowMs - 2_000,
		id,
		inputRequest:
			status === "waiting_input" ? { kind: "approval", prompt: "Approve synthetic export?" } : null,
		ownerSessionId: "sess-camp",
		ownerSurface: "chat",
		progress: { current: 5, message: "Step 5 of 8", total: 8 },
		retryable: false,
		rootConversationId: "conv-camp",
		serverId: null,
		sideEffect: "idempotent_write",
		startedAtMs: nowMs - 240_000,
		status,
		toolName: "render_clip",
		updatedAtMs: nowMs - 1_000,
		wakeupPolicy: "auto_wake",
		...overrides,
	};
}

function makeSchedule(nowIso: string, overrides: Record<string, unknown> = {}) {
	const nextRunAt = new Date(Date.parse(nowIso) + 2 * 3_600_000).toISOString();
	return {
		actionKind: "agent_turn",
		cancelIfReplied: false,
		catchUp: "latest",
		createdAt: nowIso,
		flexWindowMs: null,
		graceMs: 0,
		id: "sch-weather",
		lastRunAt: new Date(Date.parse(nowIso) - 86_400_000).toISOString(),
		maxAttempts: 3,
		maxRuns: null,
		nextRunAt,
		occurrences: [
			{
				attempt: 1,
				error: null,
				finishedAt: new Date(Date.parse(nowIso) - 86_392_000).toISOString(),
				id: "occ-1",
				messageId: "msg-1",
				scheduledFor: new Date(Date.parse(nowIso) - 86_400_000).toISOString(),
				startedAt: new Date(Date.parse(nowIso) - 86_400_000).toISOString(),
				status: "succeeded",
				triggerKind: "scheduled",
			},
		],
		ownerId: "admin",
		ownerKind: "user",
		ownerPluginId: null,
		prompt: "Summarize synthetic weather conditions for the weekend.",
		recurrence: {
			kind: "calendar",
			startDate: "2026-12-20",
			time: "08:00",
		},
		respectQuietHours: true,
		revision: 1,
		runCount: 4,
		source: "webui",
		status: "active",
		targetChatObjectId: null,
		targetSessionId: "sess-camp",
		targetSessionTitle: "Weekend camp",
		timeZone: "UTC",
		title: "Morning weather",
		updatedAt: nowIso,
		...overrides,
	};
}

function makeChats(nowIso: string) {
	return [
		{
			id: "chat-camp",
			kind: "group",
			title: "Weekend camp",
			updatedAt: nowIso,
			sessions: [
				{
					id: "sess-camp",
					isReceiving: true,
					kind: "group",
					status: "active",
					title: "Main thread",
					updatedAt: nowIso,
				},
			],
		},
	];
}

test.describe("Tasks section (PR 1)", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("moves a live task across Now groups without reload (P-TK-14) and captures Now shots", async ({
		page,
	}) => {
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();
		let currentTask = makeTask("tsk_111111111111", "running", nowMs);
		const schedule = makeSchedule(nowIso);

		await page.route("**/rpc/admin/chats/list", (route) => rpcOk(route, makeChats(nowIso)));
		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, []));
		await page.route("**/rpc/admin/schedules/list", (route) =>
			rpcOk(route, { schedules: [schedule] }),
		);
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [currentTask] }),
		);
		await page.route("**/rpc/admin/tasks/get", (route) =>
			rpcOk(route, {
				...currentTask,
				argsSummary: { scene: "camp" },
				cancelOnParentInterrupt: true,
				canonicalName: "plugin.render_clip",
				detachedAtMs: nowMs - 240_000,
				externalTaskId: null,
				idempotencyKey: "idem-1",
				inlineGraceMs: 5_000,
				maxDurationMs: 600_000,
				notifiedAtMs: null,
				originMessageSeq: 1,
				originRunId: null,
				originToolCallId: null,
				outputMediaIds: [],
				ownerAgentId: null,
				ownerDurableConversationId: "conv-camp",
				ownerPrincipalId: null,
				parentTaskId: null,
				resultSummary: null,
				traceId: "trace-1",
			}),
		);
		await page.route("**/rpc/admin/tasks/events", (route) =>
			rpcOk(route, [
				{
					createdAtMs: nowMs - 240_000,
					id: "ev-1",
					kind: "started",
					payload: { message: "Started rendering" },
					seq: 1,
					taskId: currentTask.id,
				},
			]),
		);
		await page.route("**/rpc/admin/tasks/output", (route) =>
			rpcOk(route, {
				content: "frame 5/8 rendered\n",
				hasMore: false,
				limit: 8192,
				nextOffset: null,
				offset: 0,
				taskId: currentTask.id,
				totalBytes: 19,
				truncated: false,
			}),
		);

		await page.addInitScript(() => {
			class MockEventSource {
				static OPEN = 1;
				static CLOSED = 2;
				readyState = 1;
				listeners = new Map<string, Set<(ev: Event) => void>>();
				constructor(_url: string) {
					(globalThis as unknown as { mockEventSource?: MockEventSource }).mockEventSource = this;
				}
				addEventListener(type: string, cb: (ev: Event) => void) {
					let set = this.listeners.get(type);
					if (!set) {
						set = new Set();
						this.listeners.set(type, set);
					}
					set.add(cb);
				}
				removeEventListener(type: string, cb: (ev: Event) => void) {
					this.listeners.get(type)?.delete(cb);
				}
				close() {
					this.readyState = 2;
				}
				emit(type: string, data: unknown) {
					const ev = new MessageEvent(type, { data: JSON.stringify(data) });
					for (const cb of this.listeners.get(type) ?? []) cb(ev);
				}
			}
			(globalThis as unknown as { EventSource: typeof MockEventSource }).EventSource =
				MockEventSource;
		});

		await openAuthenticatedPage(page, "/tasks?taskId=tsk_111111111111");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();

		await expect(
			page.getByRole("region", { name: "正在进行" }).getByText("render_clip"),
		).toBeVisible();
		await maybeShot(page, "tasks-now-desktop-zh-light.png");

		await setLocale(page, "en");
		await page.reload();
		await expect(
			page.getByRole("region", { name: "In progress" }).getByText("render_clip"),
		).toBeVisible();
		await maybeShot(page, "tasks-now-desktop-en-light.png");

		// Transition running -> waiting_input via SSE agent_task.updated (P-TK-03, P-TK-14).
		currentTask = makeTask("tsk_111111111111", "waiting_input", nowMs);
		await page.evaluate(
			({ task }) => {
				const es = (
					globalThis as unknown as { mockEventSource?: { emit: (t: string, d: unknown) => void } }
				).mockEventSource;
				es?.emit("agent_task.updated", {
					sessionId: task.ownerSessionId,
					task,
					timestamp: new Date().toISOString(),
					type: "agent_task.updated",
				});
			},
			{ task: currentTask },
		);
		await expect(
			page.getByRole("region", { name: "Needs you" }).getByText("render_clip"),
		).toBeVisible({ timeout: 5_000 });

		// Transition waiting_input -> completed via SSE agent_task.updated.
		currentTask = makeTask("tsk_111111111111", "completed", nowMs);
		await page.evaluate(
			({ task }) => {
				const es = (
					globalThis as unknown as { mockEventSource?: { emit: (t: string, d: unknown) => void } }
				).mockEventSource;
				es?.emit("agent_task.updated", {
					sessionId: task.ownerSessionId,
					task,
					timestamp: new Date().toISOString(),
					type: "agent_task.updated",
				});
			},
			{ task: currentTask },
		);
		await expect(
			page.getByRole("region", { name: "Just finished" }).getByText("render_clip"),
		).toBeVisible({ timeout: 5_000 });
	});

	test("creates weekly schedule (P-TK-15), pause/undo (P-TK-16), confirms runNow (P-TK-17), and redirects old URL (P-TK-19)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const nowIso = new Date().toISOString();
		const previewRuns = [
			"2026-12-29T09:00:00.000Z",
			"2026-12-31T09:00:00.000Z",
			"2027-01-02T09:00:00.000Z",
		];
		let schedule = makeSchedule(nowIso);
		const originalNextRun = schedule.nextRunAt;
		let runNowCalls = 0;

		await page.route("**/rpc/admin/chats/list", (route) => rpcOk(route, makeChats(nowIso)));
		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, []));
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [] }),
		);
		await page.route("**/rpc/admin/sessions/search", (route) =>
			rpcOk(route, [{ id: "sess-camp", kind: "group", title: "Weekend camp" }]),
		);
		await page.route("**/rpc/admin/schedules/list", (route) =>
			rpcOk(route, { schedules: [schedule] }),
		);
		await page.route("**/rpc/admin/schedules/get", (route) => rpcOk(route, schedule));
		await page.route("**/rpc/admin/schedules/preview", (route) =>
			rpcOk(route, { nextRuns: previewRuns }),
		);
		await page.route("**/rpc/admin/schedules/create", async (route) => {
			schedule = makeSchedule(nowIso, {
				id: "sch-weekly",
				nextRunAt: previewRuns[0],
				recurrence: {
					daysOfWeek: [1, 3, 5],
					kind: "calendar",
					startDate: "2026-12-28",
					time: "09:00",
				},
				title: "Weekly digest",
			});
			await rpcOk(route, schedule);
		});
		await page.route("**/rpc/admin/schedules/pause", async (route) => {
			schedule = { ...schedule, status: "paused" };
			await rpcOk(route, schedule);
		});
		await page.route("**/rpc/admin/schedules/resume", async (route) => {
			schedule = { ...schedule, nextRunAt: originalNextRun, status: "active" };
			await rpcOk(route, schedule);
		});
		await page.route("**/rpc/admin/schedules/runNow", async (route) => {
			runNowCalls += 1;
			await rpcOk(route, { ok: true });
		});

		// P-TK-19: old schedule URL redirects.
		await openAuthenticatedPage(page, "/tasks/sch-weather");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();
		await expect(page).toHaveURL(/\/tasks\/schedules\/sch-weather/u);
		await maybeShot(page, "tasks-schedule-detail-zh-light.png");

		await setLocale(page, "en");
		await page.reload();

		// P-TK-17: Run now sends nothing before confirmation.
		await page.getByRole("button", { name: "Run once now" }).click();
		const confirmDialog = page.getByRole("alertdialog");
		await expect(confirmDialog).toBeVisible();
		expect(runNowCalls).toBe(0);
		await confirmDialog.getByRole("button", { name: "Cancel" }).click();
		expect(runNowCalls).toBe(0);
		await page.getByRole("button", { name: "Run once now" }).click();
		await page.getByRole("alertdialog").getByRole("button", { name: "Run now" }).click();
		await expect.poll(() => runNowCalls).toBe(1);

		// P-TK-16: Pause then Undo restores active state with same next run.
		await page.getByRole("button", { name: "Pause", exact: true }).click();
		await expect(page.getByText(/Paused “Morning weather”/u)).toBeVisible();
		await page.getByRole("button", { name: "Undo", exact: true }).click();
		await expect.poll(() => schedule.status).toBe("active");
		expect(schedule.nextRunAt).toBe(originalNextRun);

		// P-TK-15: Create weekly schedule showing 3 upcoming preview times.
		await page.goto(
			new URL("/tasks/schedules?create=true&sessionId=sess-camp", stack.webUrl).toString(),
		);
		await setLocale(page, "zh-cn");
		await page.reload();
		await maybeShot(page, "tasks-schedule-new-zh-light.png");
		await page.getByLabel(/名称/u).fill("Weekly digest");
		await page.getByLabel(/要做什么/u).fill("Send weekly summary.");
		await page.getByRole("radio", { name: "每周" }).click();
		await expect(page.getByText(/接下来：/u)).toBeVisible();
		await page.getByRole("button", { name: "创建计划" }).click();
		await expect(page).toHaveURL(/\/tasks\/schedules\/sch-weekly/u);
	});

	test("B6: creates a schedule against the real e2e server with real target search", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		await openAuthenticatedPage(page, "/");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		const chatTitle = `Review Chat ${Date.now()}`;
		await createLocalChat(page, chatTitle);
		const createdSessionId = new URL(page.url()).pathname.split("/chat/")[1] ?? "";
		expect(createdSessionId.length).toBeGreaterThan(0);

		await page.goto(
			new URL(
				`/tasks/schedules?create=true&sessionId=${encodeURIComponent(createdSessionId)}`,
				stack.webUrl,
			).toString(),
		);
		await expect(page.getByRole("combobox", { name: /Send to/u })).toContainText(chatTitle);
		await maybeShot(page, "tasks-review-schedule-real-target-1440.png");
		await page.getByLabel(/Title/u).fill("Real server schedule");
		await page.getByLabel(/What to do/u).fill("Send synthetic status check.");
		await page.getByRole("button", { name: "Create schedule" }).click();
		await expect(page).toHaveURL(/\/tasks\/schedules\/(?!$)/u);
		await expect(page.getByRole("heading", { name: "Real server schedule" })).toBeVisible();
		await maybeShot(page, "tasks-review-schedule-created-1440.png");
	});
});

test.describe("Tasks review regressions (mobile & desktop)", () => {
	test.use({
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});

	test("B7, T4, T5, T7: phone task bottom sheet, inbox/retry actions, and goals list", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const waitingTask = makeTask("tsk_333333333333", "waiting_input", nowMs, {
			toolName: "approve_export",
		});
		const failedTask = makeTask("tsk_444444444444", "failed", nowMs, {
			canRetry: true,
			errorMessage: "Synthetic failure",
			toolName: "sync_notes",
		});
		const sampleGoal = makeGoal(nowIso);

		await page.route("**/rpc/admin/chats/list", (route) => rpcOk(route, makeChats(nowIso)));
		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, [sampleGoal]));
		await page.route("**/rpc/admin/schedules/list", (route) => rpcOk(route, { schedules: [] }));
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [waitingTask, failedTask] }),
		);
		await page.route("**/rpc/admin/tasks/get", (route) =>
			rpcOk(route, {
				...waitingTask,
				argsSummary: {},
				cancelOnParentInterrupt: true,
				canonicalName: "plugin.approve_export",
				detachedAtMs: null,
				externalTaskId: null,
				idempotencyKey: "idem-3",
				inlineGraceMs: 5_000,
				maxDurationMs: 600_000,
				notifiedAtMs: null,
				originMessageSeq: 1,
				originRunId: null,
				originToolCallId: null,
				outputMediaIds: [],
				ownerAgentId: null,
				ownerDurableConversationId: "conv-camp",
				ownerPrincipalId: null,
				parentTaskId: null,
				resultSummary: null,
				traceId: "trace-3",
			}),
		);
		await page.route("**/rpc/admin/tasks/events", (route) => rpcOk(route, []));
		await page.route("**/rpc/admin/tasks/output", (route) =>
			rpcOk(route, {
				content: "",
				hasMore: false,
				limit: 8192,
				nextOffset: null,
				offset: 0,
				taskId: waitingTask.id,
				totalBytes: 0,
				truncated: false,
			}),
		);

		await openAuthenticatedPage(page, "/tasks");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		// T4: Needs you row links to inbox item; failed row has Retry button.
		await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveAttribute(
			"href",
			new RegExp(`/inbox/task(%3A|:)${waitingTask.id}$`, "u"),
		);
		await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
		await maybeShot(page, "tasks-review-now-mobile-390.png");

		// B7 + T7: Tapping a task opens bottom sheet titled with task name; close clears taskId.
		await page.getByRole("link", { name: /approve_export/u }).click();
		const sheet = page.getByRole("dialog", { name: "approve_export" });
		await expect(sheet).toBeVisible();
		await expect(sheet.getByRole("button", { name: "Stop task" })).toBeVisible();
		await maybeShot(page, "tasks-review-task-sheet-390.png");
		await sheet.getByRole("button", { name: "Close" }).click();
		await expect(page).not.toHaveURL(/taskId=/u);

		// T5: Phone /tasks/goals renders the goals list itself, not empty selection.
		await page.goto(new URL("/tasks/goals", stack.webUrl).toString());
		await expect(page.getByRole("main").getByText("Daily check-in")).toBeVisible();
		await expect(page.getByText("Choose a goal")).toHaveCount(0);
		await maybeShot(page, "tasks-review-goals-mobile-390.png");
	});
});

test.describe("Goal review regressions (T3, T6, T8)", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("T3 preserves text typed while sending; T6 moves fast-path model to panel; T8 updates wording", async ({
		page,
	}) => {
		const nowIso = new Date().toISOString();
		const goal = makeGoal(nowIso);
		let releaseSend: (() => void) | null = null;

		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, [goal]));
		await page.route("**/rpc/admin/goals/get", (route) => rpcOk(route, goal));
		await page.route("**/rpc/admin/goals/events", (route) => rpcOk(route, []));
		await page.route("**/rpc/admin/modelRouting/get", (route) => rpcOk(route, { roles: [] }));
		await page.route("**/rpc/admin/memory/list", (route) => rpcOk(route, []));
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [] }),
		);
		await page.route("**/rpc/admin/schedules/list", (route) => rpcOk(route, { schedules: [] }));
		await page.route("**/rpc/admin/goals/send", async (route) => {
			await new Promise<void>((resolve) => {
				releaseSend = resolve;
			});
			await rpcOk(route, { ok: true });
		});

		await openAuthenticatedPage(page, "/tasks/goals/goal-checkin");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		// T8: Updated wording and no extra Start goal button in sidebar.
		await expect(page.getByRole("button", { name: "Take over" })).toBeVisible();
		await expect(page.getByRole("radio", { name: "Say later" })).toBeVisible();
		await expect(page.getByRole("radio", { name: "Change goal" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Start goal" })).toHaveCount(0);

		// T6: Fast-path model line is NOT above the steps ledger.
		await expect(page.getByText(/Fast-Path model/u)).toHaveCount(0);

		// T3: Text typed while sending stays after send succeeds.
		const input = page.getByPlaceholder("Send a note before the next step…");
		await input.fill("first");
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await expect.poll(() => releaseSend !== null).toBe(true);
		await input.fill("first second");
		releaseSend!();
		await expect(input).toHaveValue("second");
		await maybeShot(page, "tasks-review-goal-1440.png");
	});
});

test.describe("Tasks mobile (P-TK-20)", () => {
	test.use({
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});

	test("renders Now, schedule form, ledger, and history without sideways scrolling", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const task = makeTask("tsk_222222222222", "running", nowMs);
		const schedule = makeSchedule(nowIso);

		await page.route("**/rpc/admin/chats/list", (route) => rpcOk(route, makeChats(nowIso)));
		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, []));
		await page.route("**/rpc/admin/schedules/list", (route) =>
			rpcOk(route, { schedules: [schedule] }),
		);
		await page.route("**/rpc/admin/schedules/get", (route) => rpcOk(route, schedule));
		await page.route("**/rpc/admin/schedules/preview", (route) =>
			rpcOk(route, { nextRuns: [nowIso] }),
		);
		await page.route("**/rpc/admin/sessions/search", (route) =>
			rpcOk(route, [{ id: "sess-camp", kind: "group", title: "Weekend camp" }]),
		);
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [task] }),
		);
		await page.route("**/rpc/admin/tasks/get", (route) =>
			rpcOk(route, {
				...task,
				argsSummary: {},
				cancelOnParentInterrupt: true,
				canonicalName: "plugin.render_clip",
				detachedAtMs: null,
				externalTaskId: null,
				idempotencyKey: "idem-2",
				inlineGraceMs: 5_000,
				maxDurationMs: 600_000,
				notifiedAtMs: null,
				originMessageSeq: 1,
				originRunId: null,
				originToolCallId: null,
				outputMediaIds: [],
				ownerAgentId: null,
				ownerDurableConversationId: "conv-camp",
				ownerPrincipalId: null,
				parentTaskId: null,
				resultSummary: null,
				traceId: "trace-2",
			}),
		);
		await page.route("**/rpc/admin/tasks/events", (route) =>
			rpcOk(route, [
				{
					createdAtMs: nowMs - 10_000,
					id: "ev-2",
					kind: "started",
					payload: { message: "Started" },
					seq: 1,
					taskId: task.id,
				},
			]),
		);
		await page.route("**/rpc/admin/tasks/output", (route) =>
			rpcOk(route, {
				content: "",
				hasMore: false,
				limit: 8192,
				nextOffset: null,
				offset: 0,
				taskId: task.id,
				totalBytes: 0,
				truncated: false,
			}),
		);

		await openAuthenticatedPage(page, "/tasks");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "tasks-mobile-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "tasks-mobile-zh-dark.png");

		await page.goto(new URL("/tasks/schedules?create=true", stack.webUrl).toString());
		await setTheme(page, "light");
		await page.reload();
		expect(await hasHorizontalOverflow(page)).toBe(false);

		await page.goto(new URL("/tasks/schedules/sch-weather", stack.webUrl).toString());
		expect(await hasHorizontalOverflow(page)).toBe(false);

		await page.goto(new URL("/tasks/history", stack.webUrl).toString());
		expect(await hasHorizontalOverflow(page)).toBe(false);
	});
});

function makeGoal(nowIso: string, overrides: Record<string, unknown> = {}) {
	return {
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "device",
		allowedCapabilities: ["tap", "screenshot"],
		budget: {
			maxActions: 60,
			maxConsecutiveFailures: 3,
			maxIdleMs: 600_000,
			maxModelTurns: 24,
			maxWallTimeMs: 10_800_000,
		},
		checklist: [
			{ done: true, id: "d1", label: "Day 1" },
			{ done: true, id: "d2", label: "Day 2" },
			{ done: false, id: "d3", label: "Day 3" },
		],
		checkpoint: {
			recovery: {
				attempts: 1,
				lastClassification: "recoverable_transient",
				lastReason: "Temporary timeout",
				pending: false,
			},
			sideEffectPending: false,
		},
		constraints: ["Pause on confirmation prompts."],
		createdAt: nowIso,
		durableConversationId: "conv-goal-1",
		failureReason: null,
		id: "goal-checkin",
		lastHeartbeatAt: nowIso,
		nextRunAt: null,
		notebookKey: "tablet-checkin",
		notificationState: { lastNotifiedEventSeq: 0, terminalNotified: false },
		objective: "Open the synthetic app and complete the daily check-in.",
		originChatKind: "webui",
		ownerDisplayName: null,
		ownerIsAdmin: true,
		ownerPlatformId: null,
		ownerUserId: null,
		parentChatObjectId: null,
		parentSessionId: null,
		sessionId: "sess-goal-1",
		stage: "Day 3",
		status: "running",
		stopPolicy: {
			autoRecover: {
				backoffBaseMs: 5_000,
				backoffMaxMs: 120_000,
				enabled: true,
				maxAttempts: 3,
				windowMs: 1_800_000,
			},
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		summary: "Opened app and searching for check-in button.",
		targetId: "tablet-1",
		title: "Daily check-in",
		updatedAt: nowIso,
		usage: {
			actions: 14,
			consecutiveFailures: 0,
			estimatedCostUsd: 0,
			fastPathSteps: 8,
			fastPathTurns: 4,
			modelTurns: 6,
			stagnantObservations: 0,
			toolCalls: 52,
			wallTimeMs: 2_280_000,
		},
		version: 1,
		...overrides,
	};
}

test.describe("Goals section (PR 2)", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("redirects /goals/$goalId (P-TK-19), confirms stop and resumes without asking (P-TK-18)", async ({
		page,
	}) => {
		const nowIso = new Date().toISOString();
		let goal = makeGoal(nowIso);
		let stopCalls = 0;
		let resumeCalls = 0;

		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, [goal]));
		await page.route("**/rpc/admin/goals/get", (route) => rpcOk(route, goal));
		await page.route("**/rpc/admin/goals/events", (route) =>
			rpcOk(route, [
				{
					actorId: null,
					actorKind: "system",
					createdAt: nowIso,
					eventType: "step",
					goalId: goal.id,
					id: "ge-1",
					idempotencyKey: null,
					payload: {
						durationMs: 1_200,
						index: 1,
						kind: "action",
						ok: true,
						source: "planner",
						summary: "Opened synthetic app home screen",
					},
					seq: 1,
				},
			]),
		);
		await page.route("**/rpc/admin/modelRouting/get", (route) => rpcOk(route, { roles: [] }));
		await page.route("**/rpc/admin/memory/list", (route) =>
			rpcOk(route, [
				{
					id: "mem-1",
					summary: "Check-in button appears after scrolling one screen.",
				},
			]),
		);
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [] }),
		);
		await page.route("**/rpc/admin/schedules/list", (route) => rpcOk(route, { schedules: [] }));
		await page.route("**/rpc/admin/goals/stop", async (route) => {
			stopCalls += 1;
			goal = makeGoal(nowIso, { status: "cancelled" });
			await rpcOk(route, goal);
		});
		await page.route("**/rpc/admin/goals/pause", async (route) => {
			goal = makeGoal(nowIso, { status: "paused" });
			await rpcOk(route, goal);
		});
		await page.route("**/rpc/admin/goals/resume", async (route) => {
			resumeCalls += 1;
			goal = makeGoal(nowIso, { status: "running" });
			await rpcOk(route, goal);
		});

		// P-TK-19: old /goals/$goalId redirects to /tasks/goals/$goalId.
		await openAuthenticatedPage(page, "/goals/goal-checkin");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();
		await expect(page).toHaveURL(/\/tasks\/goals\/goal-checkin/u);
		await expect(page.getByRole("heading", { name: "Daily check-in" })).toBeVisible();
		await maybeShot(page, "tasks-goal-desktop-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		await expect(page.getByRole("heading", { name: "Daily check-in" })).toBeVisible();
		await maybeShot(page, "tasks-goal-desktop-zh-dark.png");

		// Switch to English to test P-TK-18.
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		// P-TK-18: Emergency stop asks first; cancelling sends nothing.
		await page.getByRole("button", { name: "Emergency stop" }).click();
		const confirm = page.getByRole("alertdialog");
		await expect(confirm).toBeVisible();
		expect(stopCalls).toBe(0);
		await confirm.getByRole("button", { name: "Cancel" }).click();
		expect(stopCalls).toBe(0);

		// Pause runs immediately, and resuming a paused goal runs WITHOUT asking.
		await page.getByRole("button", { name: "Pause", exact: true }).click();
		await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Resume", exact: true }).click();
		await expect(page.getByRole("alertdialog")).toHaveCount(0);
		await expect.poll(() => resumeCalls).toBe(1);
	});
});
