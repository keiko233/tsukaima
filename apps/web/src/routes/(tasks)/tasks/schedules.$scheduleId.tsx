import { createFileRoute } from "@tanstack/react-router";
import { TaskDetailPage } from "../_modules/tasks-page";

function ScheduleDetailRoute() {
	return (
		<div className="min-h-0 flex-1 overflow-y-auto">
			<TaskDetailPage />
		</div>
	);
}

export const Route = createFileRoute("/(tasks)/tasks/schedules/$scheduleId")({
	component: ScheduleDetailRoute,
});
