"use client";

import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Search, Users } from "lucide-react";
import { useState } from "react";
import { IconButton, SegmentedControl, SidebarHeader } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { GroupsSidebar } from "../groups-sidebar";
import { RequestsSidebar } from "../requests-sidebar";
import { useShellActions } from "../shell-navigation";
import { UsersSidebar } from "../users-sidebar";
import type { Destination } from "./types";

type ContactsTab = "people" | "groups" | "requests";

function selectedIdAfter(pathname: string, prefix: string): string | undefined {
	if (!pathname.startsWith(prefix)) return undefined;
	const encoded = pathname.slice(prefix.length).split("/")[0];
	if (encoded === undefined || encoded.length === 0) return undefined;
	try {
		return decodeURIComponent(encoded);
	} catch {
		return encoded;
	}
}

function ContactsSidebar({ onNavigate }: { onNavigate: () => void }) {
	const { openPalette } = useShellActions();
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const filter = useRouterState({
		select: (state) => (state.location.search as { filter?: string }).filter,
	});
	const [overrideTab, setOverrideTab] = useState<ContactsTab | null>(null);
	const requestsQuery = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "pending" } }),
	);
	const pendingCount = requestsQuery.data?.length ?? 0;

	const derivedTab: ContactsTab = pathname.startsWith("/contacts/groups") || pathname.startsWith("/groups") || filter === "groups"
		? "groups"
		: pathname.startsWith("/contacts/requests") || pathname.startsWith("/requests") || filter === "requests"
			? "requests"
			: "people";
	const activeTab = overrideTab ?? derivedTab;

	const userId = selectedIdAfter(pathname, "/contacts/people/") ?? selectedIdAfter(pathname, "/users/");
	const groupId = selectedIdAfter(pathname, "/contacts/groups/") ?? selectedIdAfter(pathname, "/groups/");
	const requestId = selectedIdAfter(pathname, "/contacts/requests/") ?? selectedIdAfter(pathname, "/requests/");

	const changeTab = (next: ContactsTab) => {
		setOverrideTab(next);
		void navigate({
			to: "/contacts",
			search: { filter: next },
		});
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.shell_nav_contacts()}
				actions={
					<IconButton
						label={m.shell_search()}
						onClick={openPalette}
						size="sm"
						icon={<Search />}
					/>
				}
			>
				<SegmentedControl<ContactsTab>
					size="sm"
					fullWidth
					aria-label={m.shell_nav_contacts()}
					value={activeTab}
					onValueChange={changeTab}
					options={[
						{ value: "people", label: m.shell_contacts_people() },
						{ value: "groups", label: m.shell_contacts_groups() },
						{
							value: "requests",
							label:
								pendingCount > 0
									? `${m.shell_contacts_requests()} ${pendingCount}`
									: m.shell_contacts_requests(),
						},
					]}
				/>
			</SidebarHeader>
			<div className="min-h-0 flex-1 overflow-hidden">
				{activeTab === "people" ? (
					<UsersSidebar onNavigate={onNavigate} {...(userId ? { selectedId: userId } : {})} />
				) : activeTab === "groups" ? (
					<GroupsSidebar onNavigate={onNavigate} {...(groupId ? { selectedId: groupId } : {})} />
				) : (
					<RequestsSidebar
						basePath="/contacts/requests"
						onNavigate={onNavigate}
						title={m.shell_contacts_requests()}
						{...(requestId ? { selectedId: requestId } : {})}
					/>
				)}
			</div>
		</div>
	);
}

export const contactsDestination: Destination = {
	id: "contacts",
	icon: Users,
	label: () => m.shell_nav_contacts(),
	to: { to: "/contacts" },
	match: (pathname) =>
		pathname === "/contacts" ||
		pathname.startsWith("/contacts/") ||
		pathname === "/users" ||
		pathname.startsWith("/users/") ||
		pathname === "/groups" ||
		pathname.startsWith("/groups/") ||
		pathname === "/requests" ||
		pathname.startsWith("/requests/"),
	isDetail: (pathname) =>
		pathname.startsWith("/contacts/people/") ||
		pathname.startsWith("/contacts/groups/") ||
		pathname.startsWith("/contacts/requests/") ||
		pathname.startsWith("/users/") ||
		pathname.startsWith("/groups/") ||
		pathname.startsWith("/requests/"),
	Sidebar: ContactsSidebar,
};
