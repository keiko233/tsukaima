import type {
	AgentTaskSideEffect,
	AgentTaskStatus,
	AgentTaskSummary,
	AgentTaskSurface,
	AgentTaskWakeupPolicy,
	GoalRecord,
	ScheduleActionKind,
	ScheduleCatchUp,
	ScheduleOccurrence,
	ScheduleOccurrenceStatus,
	ScheduleRecurrence,
	ScheduleStatus,
	ScheduleSummary,
} from "@tsukaima/contracts";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";
import { getLocale } from "@/paraglide/runtime";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";

export type TasksSourceFilter = "all" | "chat" | "workspace" | "goal";

// Contract maximums from packages/contracts/src/{agent-tasks,schedules,goals}.ts
export const TASKS_LIST_MAX_LIMIT = 200;
export const HISTORY_SOURCE_LIMIT = 100;
export const SCHEDULES_LIST_MAX_LIMIT = 500;
export const GOALS_LIST_MAX_LIMIT = 200;

export const TERMINAL_AGENT_TASK_STATUSES: readonly AgentTaskStatus[] = [
	"completed",
	"failed",
	"cancelled",
	"timed_out",
	"uncertain",
];

export const ACTIVE_NOW_TASK_STATUSES: readonly AgentTaskStatus[] = [
	"waiting_input",
	"running",
	"queued",
];

export const DAY_MS = 86_400_000;

export function formatDurationCompact(ms: number): string {
	const safeMs = Math.max(0, ms);
	const totalSeconds = Math.floor(safeMs / 1_000);
	if (totalSeconds < 60) {
		return m.tasks_v2_duration_seconds({ seconds: totalSeconds });
	}
	const totalMinutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (totalMinutes < 60) {
		return seconds > 0
			? m.tasks_v2_duration_minutes_seconds({ minutes: totalMinutes, seconds })
			: m.tasks_v2_duration_minutes({ minutes: totalMinutes });
	}
	const totalHours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (totalHours < 24) {
		return minutes > 0
			? m.tasks_v2_duration_hours_minutes({ hours: totalHours, minutes })
			: m.tasks_v2_duration_hours({ hours: totalHours });
	}
	const days = Math.floor(totalHours / 24);
	return m.tasks_v2_duration_days({ days });
}

export function formatRelativeFromNow(isoOrMs: string | number, nowMs: number): string {
	const targetMs = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
	if (!Number.isFinite(targetMs)) return "—";
	const diff = targetMs - nowMs;
	if (diff >= 0) {
		return m.tasks_v2_in_duration({ duration: formatDurationCompact(diff) });
	}
	return m.tasks_v2_ago_duration({ duration: formatDurationCompact(-diff) });
}

export function formatOccurrenceDuration(occurrence: ScheduleOccurrence): string {
	if (!occurrence.startedAt || !occurrence.finishedAt) return "—";
	const start = Date.parse(occurrence.startedAt);
	const end = Date.parse(occurrence.finishedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "—";
	return formatDurationCompact(end - start);
}

export function weekdayShortLabel(day: number): string {
	switch (day) {
		case 0:
			return m.tasks_v2_weekday_sun();
		case 1:
			return m.tasks_v2_weekday_mon();
		case 2:
			return m.tasks_v2_weekday_tue();
		case 3:
			return m.tasks_v2_weekday_wed();
		case 4:
			return m.tasks_v2_weekday_thu();
		case 5:
			return m.tasks_v2_weekday_fri();
		case 6:
			return m.tasks_v2_weekday_sat();
		default:
			return String(day);
	}
}

/** P-TK-04: Single recurrence formatter across sidebar, lists, and detail. */
export function formatRecurrence(recurrence: ScheduleRecurrence): string {
	switch (recurrence.kind) {
		case "once":
			return m.tasks_v2_schedule_recur_once();
		case "interval":
			return m.tasks_v2_schedule_recur_interval({
				duration: formatDurationCompact(recurrence.everyMs),
			});
		case "calendar": {
			const days = recurrence.daysOfWeek;
			if (!days || days.length === 0 || days.length === 7) {
				return m.tasks_v2_schedule_recur_daily({ time: recurrence.time });
			}
			const sorted = [...new Set(days)].toSorted((a, b) => a - b);
			const dayText = sorted.map(weekdayShortLabel).join(m.tasks_v2_weekday_list_sep());
			return m.tasks_v2_schedule_recur_weekly({ days: dayText, time: recurrence.time });
		}
	}
}

export function scheduleActionLabel(kind: ScheduleActionKind): string {
	switch (kind) {
		case "agent_turn":
			return m.tasks_v2_schedule_action_agent();
		case "workspace_turn":
			return m.tasks_v2_schedule_action_workspace();
		case "notify":
			return m.tasks_v2_schedule_action_notify();
	}
}

export function scheduleStatusLabel(status: ScheduleStatus): string {
	switch (status) {
		case "active":
			return m.tasks_status_active();
		case "paused":
			return m.tasks_status_paused();
		case "completed":
			return m.tasks_status_completed();
		case "cancelled":
			return m.tasks_status_cancelled();
		case "failed":
			return m.tasks_status_failed();
	}
}

export function scheduleCatchUpLabel(catchUp: ScheduleCatchUp): string {
	switch (catchUp) {
		case "skip":
			return m.tasks_catch_up_skip();
		case "latest":
			return m.tasks_catch_up_latest();
		case "all":
			return m.tasks_catch_up_all();
	}
}

export function occurrenceTriggerLabel(triggerKind: ScheduleOccurrence["triggerKind"]): string {
	switch (triggerKind) {
		case "manual":
			return m.tasks_v2_schedule_trigger_manual();
		case "catch_up":
			return m.tasks_v2_schedule_trigger_catch_up();
		case "scheduled":
			return m.tasks_v2_schedule_trigger_scheduled();
	}
}

export function taskWakeupLabel(policy: AgentTaskWakeupPolicy): string {
	switch (policy) {
		case "auto_wake":
			return m.tasks_v2_wakeup_auto_wake();
		case "inject_on_next_turn":
			return m.tasks_v2_wakeup_inject_on_next_turn();
		case "silent":
			return m.tasks_v2_wakeup_silent();
	}
}

export function taskSideEffectLabel(effect: AgentTaskSideEffect): string {
	switch (effect) {
		case "read_only":
			return m.tasks_v2_effect_read_only();
		case "idempotent_write":
			return m.tasks_v2_effect_idempotent_write();
		case "mutating":
			return m.tasks_v2_effect_mutating();
	}
}

export function taskProgressSummary(task: Pick<AgentTaskSummary, "progress">): string | null {
	const progress = task.progress;
	if (!progress) return null;
	if (progress.message && progress.message.trim().length > 0) return progress.message.trim();
	if (typeof progress.current === "number" && typeof progress.total === "number") {
		return m.tasks_v2_progress_fraction({
			current: progress.current,
			total: progress.total,
		});
	}
	return null;
}

/** P-TK-01: `maintenance` shows under `all` only. */
export function matchesTaskSource(surface: AgentTaskSurface, filter: TasksSourceFilter): boolean {
	if (filter === "all") return true;
	return surface === filter;
}

export function matchesGoalSource(goal: GoalRecord, filter: TasksSourceFilter): boolean {
	if (filter === "all") return true;
	if (filter === "goal") return true;
	if (filter === "workspace") return goal.originChatKind === "workspace";
	return goal.originChatKind !== "workspace";
}

export function isTaskTerminal(status: AgentTaskStatus): boolean {
	return TERMINAL_AGENT_TASK_STATUSES.includes(status);
}

export function isGoalTerminal(status: GoalRecord["status"]): boolean {
	return TERMINAL_GOAL_STATUSES.has(status);
}

export function localDayKey(ms: number): string {
	const date = new Date(ms);
	const y = date.getFullYear();
	const mo = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	return `${y}-${mo}-${d}`;
}

export function formatDayHeading(ms: number, now: Date = new Date()): string {
	const target = new Date(ms);
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
	const diffDays = Math.round((todayStart - targetStart) / DAY_MS);
	if (diffDays === 0) return m.tasks_v2_day_today();
	if (diffDays === 1) return m.tasks_v2_day_yesterday();
	return formatTimestamp(target.toISOString(), { now });
}

export type NowGroupId = "needsYou" | "inProgress" | "upcoming" | "justFinished";

export interface NowRowGroups {
	readonly needsYouTasks: readonly AgentTaskSummary[];
	readonly needsYouGoals: readonly GoalRecord[];
	readonly inProgressTasks: readonly AgentTaskSummary[];
	readonly inProgressGoals: readonly GoalRecord[];
	readonly upcomingSchedules: readonly ScheduleSummary[];
	readonly justFinished: readonly (
		| { readonly kind: "task"; readonly item: AgentTaskSummary; readonly finishedAtMs: number }
		| { readonly kind: "goal"; readonly item: GoalRecord; readonly finishedAtMs: number }
	)[];
}

export function buildNowGroups({
	tasks,
	goals,
	schedules,
	sourceFilter,
	nowMs,
}: {
	readonly tasks: readonly AgentTaskSummary[];
	readonly goals: readonly GoalRecord[];
	readonly schedules: readonly ScheduleSummary[];
	readonly sourceFilter: TasksSourceFilter;
	readonly nowMs: number;
}): NowRowGroups {
	const visibleTasks = tasks.filter((t) => matchesTaskSource(t.ownerSurface, sourceFilter));
	const visibleGoals = goals.filter((g) => matchesGoalSource(g, sourceFilter));
	const cutoffPast = nowMs - DAY_MS;
	const cutoffFuture = nowMs + DAY_MS;

	const needsYouTasks = visibleTasks.filter((t) => t.status === "waiting_input");
	const needsYouGoals = visibleGoals.filter((g) => g.status === "needs_attention");

	const inProgressTasks = visibleTasks.filter(
		(t) => t.status === "running" || t.status === "queued",
	);
	const inProgressGoals = visibleGoals.filter(
		(g) =>
			g.status === "running" ||
			g.status === "waiting" ||
			g.status === "pending" ||
			g.status === "paused" ||
			g.status === "cancelling",
	);

	const upcomingSchedules =
		sourceFilter === "all"
			? schedules
					.filter((s) => {
						if (s.status !== "active" || s.nextRunAt === null) return false;
						const nextMs = Date.parse(s.nextRunAt);
						return Number.isFinite(nextMs) && nextMs >= nowMs && nextMs <= cutoffFuture;
					})
					.toSorted((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
			: [];

	const finished: Array<
		| { readonly kind: "task"; readonly item: AgentTaskSummary; readonly finishedAtMs: number }
		| { readonly kind: "goal"; readonly item: GoalRecord; readonly finishedAtMs: number }
	> = [];

	for (const task of visibleTasks) {
		if (!isTaskTerminal(task.status)) continue;
		const finishedAtMs = task.completedAtMs ?? task.updatedAtMs;
		if (finishedAtMs >= cutoffPast) {
			finished.push({ kind: "task", item: task, finishedAtMs });
		}
	}
	for (const goal of visibleGoals) {
		if (!isGoalTerminal(goal.status)) continue;
		const finishedAtMs = Date.parse(goal.updatedAt);
		if (Number.isFinite(finishedAtMs) && finishedAtMs >= cutoffPast) {
			finished.push({ kind: "goal", item: goal, finishedAtMs });
		}
	}
	finished.sort((a, b) => b.finishedAtMs - a.finishedAtMs);

	return {
		needsYouTasks,
		needsYouGoals,
		inProgressTasks,
		inProgressGoals,
		upcomingSchedules,
		justFinished: finished.slice(0, 5),
	};
}

export type HistoryEntry =
	| { readonly kind: "task"; readonly item: AgentTaskSummary; readonly timestampMs: number }
	| { readonly kind: "goal"; readonly item: GoalRecord; readonly timestampMs: number };

export interface HistoryDayGroup {
	readonly dayKey: string;
	readonly label: string;
	readonly entries: readonly HistoryEntry[];
}

export function buildHistoryGroups({
	tasks,
	goals,
	sourceFilter,
	now = new Date(),
}: {
	readonly tasks: readonly AgentTaskSummary[];
	readonly goals: readonly GoalRecord[];
	readonly sourceFilter: TasksSourceFilter;
	readonly now?: Date;
}): HistoryDayGroup[] {
	const entries: HistoryEntry[] = [];
	for (const task of tasks) {
		if (!isTaskTerminal(task.status)) continue;
		if (!matchesTaskSource(task.ownerSurface, sourceFilter)) continue;
		entries.push({
			kind: "task",
			item: task,
			timestampMs: task.completedAtMs ?? task.updatedAtMs,
		});
	}
	for (const goal of goals) {
		if (!isGoalTerminal(goal.status)) continue;
		if (!matchesGoalSource(goal, sourceFilter)) continue;
		const parsed = Date.parse(goal.updatedAt);
		entries.push({
			kind: "goal",
			item: goal,
			timestampMs: Number.isFinite(parsed) ? parsed : 0,
		});
	}
	entries.sort((a, b) => b.timestampMs - a.timestampMs);

	const map = new Map<string, { label: string; entries: HistoryEntry[] }>();
	for (const entry of entries) {
		const key = localDayKey(entry.timestampMs);
		let bucket = map.get(key);
		if (!bucket) {
			bucket = { label: formatDayHeading(entry.timestampMs, now), entries: [] };
			map.set(key, bucket);
		}
		bucket.entries.push(entry);
	}
	return [...map.entries()].map(([dayKey, value]) => ({
		dayKey,
		label: value.label,
		entries: value.entries,
	}));
}

const OCCURRENCE_SEVERITY: Record<ScheduleOccurrenceStatus, number> = {
	failed: 6,
	uncertain: 5,
	running: 4,
	claimed: 4,
	pending: 3,
	skipped: 2,
	cancelled: 2,
	succeeded: 1,
};

/**
 * T2: Formats a schedule's next run time with the clock time ALWAYS included
 * (e.g. "今天 08:00", "明天 08:00", "12月29日 08:00" / "Today 08:00", "Tomorrow 08:00", "Dec 29, 08:00").
 */
export function formatNextRunTime(value: string, now: Date = new Date()): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	const locale = getLocale() === "zh-cn" ? "zh-CN" : "en";
	const timePart = new Intl.DateTimeFormat(locale, {
		hour: "2-digit",
		hour12: false,
		minute: "2-digit",
	}).format(date);

	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((dateStart - todayStart) / DAY_MS);

	if (dayDiff === 0) return `${m.tasks_v2_day_today()} ${timePart}`;
	if (dayDiff === 1) return `${m.tasks_v2_day_tomorrow()} ${timePart}`;
	if (dayDiff === -1) return `${m.tasks_v2_day_yesterday()} ${timePart}`;
	if (date.getFullYear() === now.getFullYear()) {
		const datePart = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(
			date,
		);
		return locale === "zh-CN" ? `${datePart} ${timePart}` : `${datePart}, ${timePart}`;
	}
	const datePart = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
	return locale === "zh-CN" ? `${datePart} ${timePart}` : `${datePart}, ${timePart}`;
}

/**
 * T9: Displays an IANA time zone with a readable localized name and UTC offset
 * (e.g. "上海 (GMT+8)" or "Shanghai (GMT+8)").
 */
export function formatTimeZoneLabel(timeZone: string, now: Date = new Date()): string {
	if (!timeZone || timeZone === "UTC") return "UTC";
	const locale = getLocale() === "zh-cn" ? "zh-CN" : "en";
	const city = timeZone.split("/").pop()?.replace(/_/g, " ") ?? timeZone;
	try {
		const parts = new Intl.DateTimeFormat(locale, {
			timeZone,
			timeZoneName: "shortOffset",
		}).formatToParts(now);
		const offset = parts.find((part) => part.type === "timeZoneName")?.value;
		const longParts = new Intl.DateTimeFormat(locale, {
			timeZone,
			timeZoneName: "longGeneric",
		}).formatToParts(now);
		const longName = longParts.find((part) => part.type === "timeZoneName")?.value;
		const label = longName && longName.length > 0 ? longName : city;
		return offset ? `${label} (${offset})` : label;
	} catch {
		return timeZone;
	}
}

export interface DayOccurrenceSummary {
	readonly dayKey: string;
	readonly label: string;
	readonly worstStatus: ScheduleOccurrenceStatus | null;
	readonly count: number;
}

/** Seven-day strip showing the worst occurrence status of each day (oldest → today). */
export function buildLast7Days(
	occurrences: readonly ScheduleOccurrence[],
	now: Date = new Date(),
): DayOccurrenceSummary[] {
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const byDay = new Map<string, { worst: ScheduleOccurrenceStatus | null; count: number }>();

	for (const occ of occurrences) {
		const ms = Date.parse(occ.scheduledFor);
		if (!Number.isFinite(ms)) continue;
		const key = localDayKey(ms);
		const existing = byDay.get(key) ?? { worst: null, count: 0 };
		const nextWorst =
			existing.worst === null ||
			OCCURRENCE_SEVERITY[occ.status] > OCCURRENCE_SEVERITY[existing.worst]
				? occ.status
				: existing.worst;
		byDay.set(key, { worst: nextWorst, count: existing.count + 1 });
	}

	const result: DayOccurrenceSummary[] = [];
	for (let offset = 6; offset >= 0; offset -= 1) {
		const dayMs = todayStart - offset * DAY_MS;
		const dayDate = new Date(dayMs);
		const key = localDayKey(dayMs);
		const bucket = byDay.get(key);
		result.push({
			dayKey: key,
			label: offset === 0 ? m.tasks_v2_day_today() : weekdayShortLabel(dayDate.getDay()),
			worstStatus: bucket?.worst ?? null,
			count: bucket?.count ?? 0,
		});
	}
	return result;
}
