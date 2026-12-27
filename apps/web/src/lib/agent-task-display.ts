import type {
	AgentTaskDriver,
	AgentTaskEventKind,
	AgentTaskInputRequest,
	AgentTaskStatus,
} from "@tsukaima/contracts";
import { m } from "@/paraglide/messages";

export type TasksTab = "live" | "schedules";

export const ACTIVE_AGENT_TASK_STATUSES: readonly AgentTaskStatus[] = [
	"queued",
	"running",
	"waiting_input",
	"uncertain",
];

export function resolveTasksTab(pathname: string, rawTab: unknown): TasksTab {
	if (pathname.startsWith("/tasks/")) return "schedules";
	if (rawTab === "schedules") return "schedules";
	return "live";
}

export function isAgentTaskTicking(status: AgentTaskStatus): boolean {
	return status === "queued" || status === "running" || status === "waiting_input";
}

export function isAgentTaskCancellable(status: AgentTaskStatus): boolean {
	return (
		status === "queued" ||
		status === "running" ||
		status === "waiting_input" ||
		status === "uncertain"
	);
}

export function agentTaskStatusLabel(status: AgentTaskStatus): string {
	switch (status) {
		case "queued":
			return m.agent_tasks_status_queued();
		case "running":
			return m.agent_tasks_status_running();
		case "waiting_input":
			return m.agent_tasks_status_waiting_input();
		case "completed":
			return m.agent_tasks_status_completed();
		case "failed":
			return m.agent_tasks_status_failed();
		case "cancelled":
			return m.agent_tasks_status_cancelled();
		case "timed_out":
			return m.agent_tasks_status_timed_out();
		case "uncertain":
			return m.agent_tasks_status_uncertain();
	}
}

export function agentTaskStatusTone(status: AgentTaskStatus): string {
	switch (status) {
		case "queued":
			return "bg-sunk text-muted-foreground";
		case "running":
			return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
		case "waiting_input":
			return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
		case "completed":
			return "bg-sky-500/10 text-sky-700 dark:text-sky-300";
		case "failed":
		case "timed_out":
			return "bg-destructive-soft text-destructive";
		case "cancelled":
			return "bg-sunk text-muted-foreground";
		case "uncertain":
			return "bg-warning-soft text-warning";
	}
}

export function agentTaskDriverLabel(driver: AgentTaskDriver): string {
	switch (driver) {
		case "plugin_tool":
			return m.agent_tasks_driver_plugin_tool();
		case "mcp_native":
			return m.agent_tasks_driver_mcp_native();
		case "mcp_detached":
			return m.agent_tasks_driver_mcp_detached();
		case "exec_process":
			return m.agent_tasks_driver_exec_process();
		case "async_job":
			return m.agent_tasks_driver_async_job();
		case "wait":
			return m.agent_tasks_driver_wait();
	}
}

export function agentTaskEventKindLabel(kind: AgentTaskEventKind): string {
	switch (kind) {
		case "created":
			return m.agent_tasks_event_created();
		case "started":
			return m.agent_tasks_event_started();
		case "detached":
			return m.agent_tasks_event_detached();
		case "progress":
			return m.agent_tasks_event_progress();
		case "input_required":
			return m.agent_tasks_event_input_required();
		case "input_supplied":
			return m.agent_tasks_event_input_supplied();
		case "heartbeat":
			return m.agent_tasks_event_heartbeat();
		case "completed":
			return m.agent_tasks_event_completed();
		case "failed":
			return m.agent_tasks_event_failed();
		case "cancelled":
			return m.agent_tasks_event_cancelled();
		case "timed_out":
			return m.agent_tasks_event_timed_out();
		case "uncertain":
			return m.agent_tasks_event_uncertain();
		case "wakeup_sent":
			return m.agent_tasks_event_wakeup_sent();
		case "reconciled":
			return m.agent_tasks_event_reconciled();
	}
}

export function agentTaskInputKindLabel(kind: AgentTaskInputRequest["kind"]): string {
	switch (kind) {
		case "approval":
			return m.agent_tasks_input_kind_approval();
		case "elicitation":
			return m.agent_tasks_input_kind_elicitation();
		case "input":
			return m.agent_tasks_input_kind_input();
	}
}

export function formatTaskElapsed(
	startedAtMs: number | null,
	createdAtMs: number,
	completedAtMs: number | null,
	nowMs: number,
): string {
	const origin = startedAtMs ?? createdAtMs;
	const end = completedAtMs ?? nowMs;
	const totalSeconds = Math.max(0, Math.floor((end - origin) / 1_000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return `${hours}h ${String(remMinutes).padStart(2, "0")}m`;
}

export function parseTaskInputValue(
	raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return { ok: true, value: undefined };
	if (
		trimmed.startsWith("{") ||
		trimmed.startsWith("[") ||
		trimmed.startsWith('"') ||
		trimmed === "true" ||
		trimmed === "false" ||
		trimmed === "null"
	) {
		try {
			return { ok: true, value: JSON.parse(trimmed) };
		} catch {
			return { ok: false };
		}
	}
	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(trimmed)) {
		return { ok: true, value: Number(trimmed) };
	}
	return { ok: true, value: trimmed };
}

export function formatJsonBlock(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}
