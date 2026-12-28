import { createFileRoute } from "@tanstack/react-router";
import { ScheduleDetailPage } from "../_modules/schedule-detail-page";

export const Route = createFileRoute("/(tasks)/tasks/schedules/$scheduleId")({
	component: ScheduleDetailPage,
});
