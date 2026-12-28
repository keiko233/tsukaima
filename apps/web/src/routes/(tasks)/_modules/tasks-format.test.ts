import { describe, expect, mock, test } from "bun:test";
import type {
	AgentTaskSummary,
	GoalRecord,
	ScheduleOccurrence,
	ScheduleSummary,
} from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) => {
				const name = String(prop);
				if (!params) return name;
				return `${name}(${JSON.stringify(params)})`;
			},
		},
	),
}));
mock.module("@/paraglide/runtime", () => ({
	getLocale: () => "en",
}));

const {
	GOALS_LIST_MAX_LIMIT,
	HISTORY_SOURCE_LIMIT,
	SCHEDULES_LIST_MAX_LIMIT,
	TASKS_LIST_MAX_LIMIT,
	buildHistoryGroups,
	buildLast7Days,
	buildNowGroups,
	formatNextRunTime,
	formatRecurrence,
	formatTimeZoneLabel,
	matchesTaskSource,
} = await import("./tasks-format");

function makeTask(overrides: Partial<AgentTaskSummary>): AgentTaskSummary {
	return {
		blockingMode: "auto_detach",
		canRetry: false,
		completedAtMs: null,
		createdAtMs: 1_000,
		deadlineAtMs: 100_000,
		detached: true,
		driver: "plugin_tool",
		errorCode: null,
		errorMessage: null,
		hasArtifactOutput: false,
		heartbeatAtMs: 1_000,
		id: "tsk_0123456789ab",
		inputRequest: null,
		ownerSessionId: "sess-1",
		ownerSurface: "chat",
		progress: null,
		retryable: false,
		rootConversationId: "conv-1",
		serverId: null,
		sideEffect: "read_only",
		startedAtMs: 1_000,
		status: "running",
		toolName: "render_video",
		updatedAtMs: 2_000,
		wakeupPolicy: "auto_wake",
		...overrides,
	};
}

function makeSchedule(overrides: Partial<ScheduleSummary>): ScheduleSummary {
	return {
		actionKind: "agent_turn",
		catchUp: "latest",
		createdAt: "2026-12-20T00:00:00.000Z",
		id: "sch-1",
		lastRunAt: null,
		maxRuns: null,
		nextRunAt: "2026-12-28T10:00:00.000Z",
		ownerKind: "user",
		recurrence: { kind: "calendar", startDate: "2026-12-20", time: "09:00" },
		runCount: 0,
		source: "webui",
		status: "active",
		targetChatObjectId: null,
		targetSessionId: "sess-1",
		targetSessionTitle: "Camp chat",
		timeZone: "UTC",
		title: "Weather check",
		updatedAt: "2026-12-20T00:00:00.000Z",
		...overrides,
	};
}

function makeGoal(overrides: Partial<GoalRecord>): GoalRecord {
	return {
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "device",
		allowedCapabilities: [],
		budget: {
			maxActions: 60,
			maxConsecutiveFailures: 3,
			maxIdleMs: 600_000,
			maxModelTurns: 24,
			maxWallTimeMs: 1_800_000,
		},
		checklist: [],
		checkpoint: { sideEffectPending: false },
		constraints: [],
		createdAt: "2026-12-27T00:00:00.000Z",
		durableConversationId: "conv-goal-1",
		failureReason: null,
		id: "goal-1",
		lastHeartbeatAt: null,
		nextRunAt: null,
		notebookKey: null,
		notificationState: { lastNotifiedEventSeq: 0, terminalNotified: false },
		objective: "Run check-in",
		originChatKind: "webui",
		ownerDisplayName: null,
		ownerIsAdmin: true,
		ownerPlatformId: null,
		ownerUserId: null,
		parentChatObjectId: null,
		parentSessionId: null,
		sessionId: "sess-goal-1",
		stage: "running",
		status: "running",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		summary: null,
		targetId: "tablet-1",
		title: "Daily check-in",
		updatedAt: "2026-12-28T08:00:00.000Z",
		usage: {
			actions: 1,
			consecutiveFailures: 0,
			estimatedCostUsd: 0,
			fastPathSteps: 0,
			fastPathTurns: 0,
			modelTurns: 2,
			stagnantObservations: 0,
			toolCalls: 3,
			wallTimeMs: 10_000,
		},
		version: 1,
		...overrides,
	};
}

describe("tasks-format", () => {
	test("keeps query limits within contract bounds", () => {
		expect(TASKS_LIST_MAX_LIMIT).toBeLessThanOrEqual(200);
		expect(HISTORY_SOURCE_LIMIT).toBeLessThanOrEqual(200);
		expect(SCHEDULES_LIST_MAX_LIMIT).toBeLessThanOrEqual(500);
		expect(GOALS_LIST_MAX_LIMIT).toBeLessThanOrEqual(200);
	});

	test("formats recurrence variants with a single formatter (P-TK-04)", () => {
		expect(formatRecurrence({ kind: "once", at: "2026-12-28T09:00:00.000Z" })).toBe(
			"tasks_v2_schedule_recur_once",
		);
		expect(
			formatRecurrence({
				kind: "interval",
				anchorAt: "2026-12-28T09:00:00.000Z",
				everyMs: 15 * 60_000,
			}),
		).toContain("tasks_v2_schedule_recur_interval");
		expect(
			formatRecurrence({ kind: "calendar", startDate: "2026-12-28", time: "08:00" }),
		).toContain("tasks_v2_schedule_recur_daily");
		expect(
			formatRecurrence({
				kind: "calendar",
				startDate: "2026-12-28",
				time: "09:00",
				daysOfWeek: [1, 3, 5],
			}),
		).toContain("tasks_v2_schedule_recur_weekly");
	});

	test("matches maintenance tasks under all only (P-TK-01)", () => {
		expect(matchesTaskSource("maintenance", "all")).toBe(true);
		expect(matchesTaskSource("maintenance", "chat")).toBe(false);
		expect(matchesTaskSource("maintenance", "workspace")).toBe(false);
		expect(matchesTaskSource("maintenance", "goal")).toBe(false);
		expect(matchesTaskSource("chat", "chat")).toBe(true);
	});

	test("groups Now items and caps justFinished at five", () => {
		const nowMs = Date.parse("2026-12-28T09:00:00.000Z");
		const tasks = [
			makeTask({ id: "tsk_000000000001", status: "waiting_input" }),
			makeTask({ id: "tsk_000000000002", status: "running" }),
			makeTask({
				id: "tsk_000000000003",
				status: "completed",
				completedAtMs: nowMs - 10_000,
			}),
			makeTask({
				id: "tsk_000000000004",
				status: "completed",
				completedAtMs: nowMs - 20_000,
			}),
			makeTask({
				id: "tsk_000000000005",
				status: "completed",
				completedAtMs: nowMs - 30_000,
			}),
			makeTask({
				id: "tsk_000000000006",
				status: "completed",
				completedAtMs: nowMs - 40_000,
			}),
			makeTask({
				id: "tsk_000000000007",
				status: "failed",
				completedAtMs: nowMs - 50_000,
			}),
			makeTask({
				id: "tsk_000000000008",
				status: "completed",
				completedAtMs: nowMs - 60_000,
			}),
		];
		const groups = buildNowGroups({
			tasks,
			goals: [makeGoal({ status: "needs_attention" })],
			schedules: [
				makeSchedule({ id: "soon", nextRunAt: new Date(nowMs + 3_600_000).toISOString() }),
				makeSchedule({ id: "later", nextRunAt: new Date(nowMs + 48 * 3_600_000).toISOString() }),
			],
			sourceFilter: "all",
			nowMs,
		});
		expect(groups.needsYouTasks).toHaveLength(1);
		expect(groups.needsYouGoals).toHaveLength(1);
		expect(groups.inProgressTasks).toHaveLength(1);
		expect(groups.upcomingSchedules.map((s) => s.id)).toEqual(["soon"]);
		expect(groups.justFinished).toHaveLength(5);
	});

	test("groups history by day newest first", () => {
		const now = new Date("2026-12-28T12:00:00.000Z");
		const groups = buildHistoryGroups({
			tasks: [
				makeTask({
					id: "tsk_000000000001",
					status: "completed",
					completedAtMs: Date.parse("2026-12-28T10:00:00.000Z"),
				}),
				makeTask({
					id: "tsk_000000000002",
					status: "failed",
					completedAtMs: Date.parse("2026-12-27T10:00:00.000Z"),
				}),
			],
			goals: [
				makeGoal({
					id: "goal-done",
					status: "completed",
					updatedAt: "2026-12-28T11:00:00.000Z",
				}),
			],
			sourceFilter: "all",
			now,
		});
		expect(groups).toHaveLength(2);
		expect(groups[0]?.entries.map((entry) => entry.kind)).toEqual(["goal", "task"]);
	});

	test("rolls up last 7 days with worst occurrence status", () => {
		const now = new Date("2026-12-28T12:00:00.000Z");
		const occurrences: ScheduleOccurrence[] = [
			{
				id: "o1",
				attempt: 1,
				error: null,
				finishedAt: null,
				messageId: null,
				scheduledFor: "2026-12-28T08:00:00.000Z",
				startedAt: null,
				status: "succeeded",
				triggerKind: "scheduled",
			},
			{
				id: "o2",
				attempt: 1,
				error: "timeout",
				finishedAt: null,
				messageId: null,
				scheduledFor: "2026-12-28T09:00:00.000Z",
				startedAt: null,
				status: "failed",
				triggerKind: "scheduled",
			},
		];
		const days = buildLast7Days(occurrences, now);
		expect(days).toHaveLength(7);
		expect(days[6]?.worstStatus).toBe("failed");
		expect(days[6]?.count).toBe(2);
		expect(days[0]?.worstStatus).toBeNull();
	});

	test("T2: formatNextRunTime always includes the clock time", () => {
		const now = new Date("2026-12-28T09:00:00.000Z");
		expect(formatNextRunTime("2026-12-28T15:30:00.000Z", now)).toMatch(/\d{2}:\d{2}/u);
		expect(formatNextRunTime("2026-12-29T08:00:00.000Z", now)).toContain("tasks_v2_day_tomorrow");
		expect(formatNextRunTime("2026-12-29T08:00:00.000Z", now)).toMatch(/\d{2}:\d{2}/u);
		expect(formatNextRunTime("2027-01-05T08:15:00.000Z", now)).toMatch(/\d{2}:\d{2}/u);
	});

	test("T9: formatTimeZoneLabel returns readable labels", () => {
		expect(formatTimeZoneLabel("UTC")).toBe("UTC");
		expect(formatTimeZoneLabel("Asia/Shanghai")).not.toBe("Asia/Shanghai");
		expect(formatTimeZoneLabel("Asia/Shanghai").length).toBeGreaterThan(0);
	});
});
