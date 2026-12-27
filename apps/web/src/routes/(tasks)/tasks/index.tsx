import { createFileRoute, redirect } from "@tanstack/react-router";
import {
	AGENT_TASK_DRIVERS,
	AGENT_TASK_STATUSES,
	type AgentTaskDriver,
	type AgentTaskStatus,
} from "@tsukaima/contracts";
import type { TasksTab } from "@/lib/agent-task-display";
import { AgentTasksPanel } from "../_modules/agent-tasks-panel";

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
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="min-h-0 flex-1 overflow-y-auto">
				<AgentTasksPanel />
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(tasks)/tasks/")({
	beforeLoad: ({ search }) => {
		if (search.tab === "schedules") {
			const nextSearch = { ...search };
			delete nextSearch.tab;
			throw redirect({ replace: true, search: nextSearch, to: "/tasks/schedules" });
		}
		if (search.tab === "live") {
			const nextSearch = { ...search };
			delete nextSearch.tab;
			throw redirect({ replace: true, search: nextSearch, to: "/tasks" });
		}
	},
	component: TasksRouteComponent,
	validateSearch: (search: Record<string, unknown>): TasksPageSearch => ({
		...(search.create === true || search.create === "true" ? { create: true } : {}),
		...(isDriver(search.driver) ? { driver: search.driver } : {}),
		...(typeof search.sessionId === "string" && search.sessionId.length > 0
			? { sessionId: search.sessionId }
			: {}),
		...(isStatus(search.status) ? { status: search.status } : {}),
		...(search.tab === "live" || search.tab === "schedules" ? { tab: search.tab } : {}),
		...(typeof search.taskId === "string" && search.taskId.length > 0
			? { taskId: search.taskId }
			: {}),
	}),
});
