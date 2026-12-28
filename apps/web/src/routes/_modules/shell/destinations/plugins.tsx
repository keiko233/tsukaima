"use client";

import { Blocks } from "lucide-react";
import { m } from "@/paraglide/messages";
import type { Destination } from "./types";

/**
 * Plugins list (/plugins) has no sidebar (IA-16); individual plugin pages render
 * their own SidebarFrame with back link, custom sidebar or panel list, and About.
 */
export const pluginsDestination: Destination = {
	id: "plugins",
	icon: Blocks,
	label: () => m.shell_nav_plugins(),
	to: { to: "/plugins" },
	match: (pathname) =>
		(pathname === "/plugins" || pathname.startsWith("/plugins/")) &&
		pathname !== "/plugins/sticker-meme" &&
		!pathname.startsWith("/plugins/sticker-meme/"),
	isDetail: (pathname) =>
		pathname.startsWith("/plugins/") && pathname.length > "/plugins/".length,
};
