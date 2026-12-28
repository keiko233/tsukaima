import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Page, Route } from "@playwright/test";

const SHOT_DIR = process.env.TASKS_SHOT_DIR ?? "";

export async function maybeShot(page: Page, name: string): Promise<void> {
	if (!SHOT_DIR) return;
	await fs.mkdir(SHOT_DIR, { recursive: true });
	await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
}

export async function hasHorizontalOverflow(page: Page): Promise<boolean> {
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

export async function setLocale(page: Page, locale: "en" | "zh-cn"): Promise<void> {
	await page.evaluate((value) => {
		const win = globalThis as unknown as {
			readonly localStorage: { setItem: (key: string, val: string) => void };
			readonly document: { cookie: string; documentElement: { lang: string } };
		};
		win.localStorage.setItem("tsukaima.webui.locale-pref", value);
		win.localStorage.setItem("PARAGLIDE_LOCALE", value);
		win.document.cookie = `PARAGLIDE_LOCALE=${value}; path=/; max-age=31536000; samesite=lax`;
		win.document.documentElement.lang = value === "zh-cn" ? "zh-CN" : "en";
	}, locale);
}

export async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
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

export function rpcOk(route: Route, json: unknown) {
	return route.fulfill({
		contentType: "application/json",
		json: { json },
		status: 200,
	});
}

export function makeTask(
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

export function makeSchedule(nowIso: string, overrides: Record<string, unknown> = {}) {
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

export function makeChats(nowIso: string) {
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

export function makeGoal(nowIso: string, overrides: Record<string, unknown> = {}) {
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
