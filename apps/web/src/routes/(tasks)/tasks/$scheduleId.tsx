import { createFileRoute } from "@tanstack/react-router";
import { TasksTabBar } from "../_modules/agent-tasks-panel";
import { TaskDetailPage } from "../_modules/tasks-page";

function TaskDetailRouteComponent() {
	return (
		<div className="flex h-full min-h-0 flex-col">
			<TasksTabBar activeTab="schedules" />
			<div className="min-h-0 flex-1 overflow-y-auto">
				<TaskDetailPage />
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(tasks)/tasks/$scheduleId")({
	component: TaskDetailRouteComponent,
});
