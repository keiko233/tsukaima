import { createFileRoute } from "@tanstack/react-router";
import { TasksIndexPage } from "../_modules/tasks-page";

export type SchedulesPageSearch = {
	create?: boolean;
	sessionId?: string;
};

function SchedulesIndexRoute() {
	return <TasksIndexPage />;
}

export const Route = createFileRoute("/(tasks)/tasks/schedules/")({
	component: SchedulesIndexRoute,
	validateSearch: (search: Record<string, unknown>): SchedulesPageSearch => ({
		...(search.create === true || search.create === "true" ? { create: true } : {}),
		...(typeof search.sessionId === "string" && search.sessionId.length > 0
			? { sessionId: search.sessionId }
			: {}),
	}),
});
