import { createFileRoute } from "@tanstack/react-router";
import { SchedulesListPage } from "../_modules/schedules-list-page";

export type SchedulesPageSearch = {
	create?: boolean;
	sessionId?: string;
};

export const Route = createFileRoute("/(tasks)/tasks/schedules/")({
	component: SchedulesListPage,
	validateSearch: (search: Record<string, unknown>): SchedulesPageSearch => ({
		...(search.create === true || search.create === "true" ? { create: true } : {}),
		...(typeof search.sessionId === "string" && search.sessionId.length > 0
			? { sessionId: search.sessionId }
			: {}),
	}),
});
