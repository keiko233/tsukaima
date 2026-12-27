"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { m } from "@/paraglide/messages";
import { inboxFeedQueryOptions } from "../../../(inbox)/_modules/inbox-data";
import { InboxSidebarContent } from "../../../(inbox)/_modules/inbox-sidebar-content";
import type { Destination } from "./types";

function useInboxBadge(): number {
	const inbox = useQuery(inboxFeedQueryOptions());
	if (inbox.isError || inbox.isPending) return 0;
	return inbox.data?.items.length ?? 0;
}

function selectedInboxId(pathname: string): string | undefined {
	const prefix = "/inbox/";
	if (!pathname.startsWith(prefix)) return undefined;
	const raw = pathname.slice(prefix.length).split("/")[0];
	if (!raw) return undefined;
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

function InboxSidebar({ onNavigate }: { onNavigate: () => void }) {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const selectedId = selectedInboxId(pathname);
	return (
		<InboxSidebarContent
			onNavigate={onNavigate}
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
