"use client";

import { SquareTerminal } from "lucide-react";
import { m } from "@/paraglide/messages";
import { WorkspaceSidebar } from "../workspace-sidebar";
import type { Destination } from "./types";

export const workspaceDestination: Destination = {
	id: "workspace",
	icon: SquareTerminal,
	label: () => m.shell_nav_workspace(),
	to: { to: "/workspace" },
	match: (pathname) => pathname === "/workspace" || pathname.startsWith("/workspace/"),
	isDetail: (pathname) =>
		pathname.startsWith("/workspace/") && pathname.length > "/workspace/".length,
	Sidebar: WorkspaceSidebar,
};
