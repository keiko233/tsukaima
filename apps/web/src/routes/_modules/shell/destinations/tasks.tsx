"use client";

import { ListChecks } from "lucide-react";
import { m } from "@/paraglide/messages";
import { TasksSidebar } from "../../../(tasks)/_modules/tasks-sidebar";
import type { Destination } from "./types";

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
	Sidebar: TasksSidebar,
};
