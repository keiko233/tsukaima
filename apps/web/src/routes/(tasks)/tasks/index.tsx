import { createFileRoute } from "@tanstack/react-router";
import {
	AGENT_TASK_DRIVERS,
	AGENT_TASK_STATUSES,
	type AgentTaskDriver,
	type AgentTaskStatus,
} from "@tsukaima/contracts";
import type { TasksTab } from "@/lib/agent-task-display";
import { AgentTasksPanel, TasksTabBar } from "../_modules/agent-tasks-panel";
import { TasksIndexPage } from "../_modules/tasks-page";

export type TasksPageSearch = {
	create?: boolean;
	driver?: AgentTaskDriver;
	sessionId?: string;
	status?: AgentTaskStatus;
	tab?: TasksTab;
	taskId?: string;
};

function isDriver(value: unknown): value is AgentTaskDriver {
	return typeof value === "string" && (AGENT_TASK_DRIVERS as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is AgentTaskStatus {
	return typeof value === "string" && (AGENT_TASK_STATUSES as readonly string[]).includes(value);
}

function TasksRouteComponent() {
	const search = Route.useSearch();
	const activeTab: TasksTab = search.tab === "schedules" ? "schedules" : "live";
	return (
		<div className="flex h-full min-h-0 flex-col">
			<TasksTabBar activeTab={activeTab} sessionId={search.sessionId} />
			<div className="min-h-0 flex-1 overflow-y-auto">
				{activeTab === "live" ? <AgentTasksPanel /> : <TasksIndexPage />}
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(tasks)/tasks/")({
	component: TasksRouteComponent,
	validateSearch: (search: Record<string, unknown>): TasksPageSearch => {
		const out: TasksPageSearch = {};
		if (typeof search.sessionId === "string" && search.sessionId.length > 0) {
			out.sessionId = search.sessionId;
		}
		if (search.create === true || search.create === "true" || search.create === "1") {
			out.create = true;
		}
		if (search.tab === "live" || search.tab === "schedules") out.tab = search.tab;
		if (typeof search.taskId === "string" && search.taskId.length > 0) out.taskId = search.taskId;
		if (isStatus(search.status)) out.status = search.status;
		if (isDriver(search.driver)) out.driver = search.driver;
		return out;
	},
});
