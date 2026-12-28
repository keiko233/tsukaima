"use client";

import { Link, useRouterState } from "@tanstack/react-router";
import {
	Activity,
	CalendarClock,
	History,
	ListChecks,
	Search,
	Target,
} from "lucide-react";
import { IconButton, ListRow, SidebarHeader } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { GoalsSidebar } from "../../../(goals)/_modules/goals-sidebar";
import { AgentTasksSidebar } from "../../../(tasks)/_modules/agent-tasks-sidebar";
import { TasksSidebar as SchedulesSidebar } from "../../../(tasks)/_modules/tasks-page";
import { useShellActions } from "../shell-navigation";
import type { Destination } from "./types";

function selectedSegment(pathname: string, prefix: string): string | undefined {
	if (!pathname.startsWith(prefix)) return undefined;
	const encoded = pathname.slice(prefix.length).split("/")[0];
	if (encoded === undefined || encoded.length === 0) return undefined;
	try {
		return decodeURIComponent(encoded);
	} catch {
		return encoded;
	}
}

function TasksDestinationSidebar({ onNavigate }: { onNavigate: () => void }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const { openPalette } = useShellActions();

	const isSchedules =
		pathname === "/tasks/schedules" || pathname.startsWith("/tasks/schedules/");
	const isGoals =
		pathname === "/tasks/goals" ||
		pathname.startsWith("/tasks/goals/") ||
		pathname === "/goals" ||
		pathname.startsWith("/goals/");
	const isHistory = pathname === "/tasks/history" || pathname.startsWith("/tasks/history/");
	const isNow = !isSchedules && !isGoals && !isHistory;

	const scheduleId = selectedSegment(pathname, "/tasks/schedules/");
	const goalId =
		selectedSegment(pathname, "/tasks/goals/") ?? selectedSegment(pathname, "/goals/");

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.shell_nav_tasks()}
				actions={
					<IconButton
						label={m.shell_search()}
						onClick={openPalette}
						size="sm"
						icon={<Search />}
					/>
				}
			>
				<nav aria-label={m.shell_nav_tasks()}>
					<ul className="flex flex-col gap-0.5">
						<ListRow
							variant="nav"
							selected={isNow}
							leading={<Activity />}
							title={m.shell_tasks_now()}
							render={<Link to="/tasks" onClick={onNavigate} />}
						/>
						<ListRow
							variant="nav"
							selected={isSchedules}
							leading={<CalendarClock />}
							title={m.shell_tasks_schedules()}
							render={<Link to="/tasks/schedules" onClick={onNavigate} />}
						/>
						<ListRow
							variant="nav"
							selected={isGoals}
							leading={<Target />}
							title={m.shell_tasks_goals()}
							render={<Link to="/tasks/goals" onClick={onNavigate} />}
						/>
						<ListRow
							variant="nav"
							selected={isHistory}
							leading={<History />}
							title={m.shell_tasks_history()}
							render={<Link to="/tasks/history" onClick={onNavigate} />}
						/>
					</ul>
				</nav>
			</SidebarHeader>
			<div className="min-h-0 flex-1 overflow-hidden border-t border-border">
				{isSchedules ? (
					<SchedulesSidebar
						onNavigate={onNavigate}
						{...(scheduleId ? { selectedId: scheduleId } : {})}
					/>
				) : isGoals ? (
					<GoalsSidebar
						onNavigate={onNavigate}
						{...(goalId ? { selectedId: goalId } : {})}
					/>
				) : (
					<AgentTasksSidebar onNavigate={onNavigate} />
				)}
			</div>
		</div>
	);
}

export const tasksDestination: Destination = {
	id: "tasks",
	icon: ListChecks,
	label: () => m.shell_nav_tasks(),
	to: { to: "/tasks" },
	match: (pathname) =>
		pathname === "/tasks" ||
		pathname.startsWith("/tasks/") ||
		pathname === "/goals" ||
		pathname.startsWith("/goals/"),
	isDetail: (pathname, search) => {
		if (
			pathname.startsWith("/tasks/schedules") ||
			pathname.startsWith("/tasks/goals") ||
			pathname.startsWith("/goals") ||
			pathname.startsWith("/tasks/history")
		) {
			return true;
		}
		if (pathname === "/tasks" || pathname === "/tasks/") {
			return typeof search?.taskId === "string" && search.taskId.length > 0;
		}
		return false;
	},
	Sidebar: TasksDestinationSidebar,
};
