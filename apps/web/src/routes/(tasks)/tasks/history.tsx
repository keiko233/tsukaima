import { createFileRoute } from "@tanstack/react-router";
import { HistoryPage } from "../_modules/history-page";
import type { TasksSourceFilter } from "../_modules/tasks-format";

export type HistoryPageSearch = {
	source?: TasksSourceFilter;
	taskId?: string;
};

function isSource(value: unknown): value is TasksSourceFilter {
	return value === "all" || value === "chat" || value === "workspace" || value === "goal";
}

export const Route = createFileRoute("/(tasks)/tasks/history")({
	component: HistoryPage,
	validateSearch: (search: Record<string, unknown>): HistoryPageSearch => ({
		...(isSource(search.source) ? { source: search.source } : {}),
		...(typeof search.taskId === "string" && search.taskId.length > 0
			? { taskId: search.taskId }
			: {}),
	}),
});
