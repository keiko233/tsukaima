"use client";

import { useRouterState } from "@tanstack/react-router";
import { Blocks } from "lucide-react";
import { m } from "@/paraglide/messages";
import { PluginsSidebar } from "../plugins-sidebar";
import type { Destination } from "./types";

function PluginsDestinationSidebar({ onNavigate }: { onNavigate: () => void }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const prefix = "/plugins/";
	const selectedId = pathname.startsWith(prefix)
		? decodeURIComponent(pathname.slice(prefix.length).split("/")[0] ?? "")
		: undefined;
	return (
		<PluginsSidebar
			onNavigate={onNavigate}
			{...(selectedId ? { selectedPluginId: selectedId } : {})}
		/>
	);
}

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
	Sidebar: PluginsDestinationSidebar,
};
