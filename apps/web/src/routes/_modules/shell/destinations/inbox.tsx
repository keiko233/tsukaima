"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { RequestsSidebar } from "../requests-sidebar";
import type { Destination } from "./types";

function startOfLocalDayIso(): string {
	const now = new Date();
	now.setHours(0, 0, 0, 0);
	return now.toISOString();
}

function useInboxBadge(): number {
	const inbox = useQuery(
		orpc.admin.inbox.list.queryOptions({
			input: { handledSince: startOfLocalDayIso() },
		}),
	);
	if (inbox.isError || inbox.isPending) return 0;
	return inbox.data?.items.length ?? 0;
}

function InboxSidebar({ onNavigate }: { onNavigate: () => void }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const prefix = "/inbox/";
	const selectedId = pathname.startsWith(prefix)
		? decodeURIComponent(pathname.slice(prefix.length).split("/")[0] ?? "")
		: undefined;
	return (
		<RequestsSidebar
			basePath="/inbox"
			onNavigate={onNavigate}
			title={m.shell_nav_inbox()}
			{...(selectedId ? { selectedId } : {})}
		/>
	);
}

export const inboxDestination: Destination = {
	id: "inbox",
	icon: Inbox,
	label: () => m.shell_nav_inbox(),
	to: { to: "/inbox" },
	match: (pathname) => pathname === "/inbox" || pathname.startsWith("/inbox/"),
	isDetail: (pathname) => pathname.startsWith("/inbox/") && pathname.length > "/inbox/".length,
	Sidebar: InboxSidebar,
	useBadge: useInboxBadge,
};
