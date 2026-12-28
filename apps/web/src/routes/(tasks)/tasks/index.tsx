import { createFileRoute, redirect } from "@tanstack/react-router";
import {
	AGENT_TASK_DRIVERS,
	AGENT_TASK_STATUSES,
	type AgentTaskDriver,
	type AgentTaskStatus,
} from "@tsukaima/contracts";
import { NowPage } from "../_modules/now-page";
import type { TasksSourceFilter } from "../_modules/tasks-format";

export type TasksPageSearch = {
	create?: boolean;
	driver?: AgentTaskDriver;
	sessionId?: string;
	source?: TasksSourceFilter;
	status?: AgentTaskStatus;
	tab?: "live" | "schedules";
	taskId?: string;
};

function isDriver(value: unknown): value is AgentTaskDriver {
	return typeof value === "string" && (AGENT_TASK_DRIVERS as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is AgentTaskStatus {
	return typeof value === "string" && (AGENT_TASK_STATUSES as readonly string[]).includes(value);
}

function isSource(value: unknown): value is TasksSourceFilter {
	return value === "all" || value === "chat" || value === "workspace" || value === "goal";
}

function TasksRouteComponent() {
	return <NowPage />;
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
		...(isSource(search.source) ? { source: search.source } : {}),
		...(isStatus(search.status) ? { status: search.status } : {}),
		...(search.tab === "live" || search.tab === "schedules" ? { tab: search.tab } : {}),
		...(typeof search.taskId === "string" && search.taskId.length > 0
			? { taskId: search.taskId }
			: {}),
	}),
});
