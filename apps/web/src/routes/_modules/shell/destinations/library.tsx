"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
	Brain,
	Clock,
	Globe,
	Images,
	Layers,
	MessageSquare,
	Search,
	Smile,
	User,
} from "lucide-react";
import type { MemoryScope } from "@tsukaima/contracts";
import { IconButton, ListRow, SectionLabel, SidebarHeader } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { PENDING_MEMORY_BADGE_CAP, formatPendingMemoryBadge } from "../pending-badge";
import { useShellActions } from "../shell-navigation";
import type { Destination } from "./types";

const SCOPE_ITEMS: readonly { readonly icon: typeof Globe; readonly scope: MemoryScope }[] = [
	{ icon: Globe, scope: "global" },
	{ icon: Brain, scope: "persona" },
	{ icon: User, scope: "user" },
	{ icon: MessageSquare, scope: "conversation" },
	{ icon: Layers, scope: "project" },
];

function LibrarySidebar({ onNavigate }: { onNavigate: () => void }) {
	const { openPalette } = useShellActions();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const search = useRouterState({
		select: (state) =>
			state.location.search as { readonly scope?: string; readonly status?: string },
	});
	const pendingQuery = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { limit: PENDING_MEMORY_BADGE_CAP + 1, status: "pending" },
		}),
	);
	const pendingCount = pendingQuery.data?.length ?? 0;
	const isStickers = pathname.startsWith("/library/stickers");
	const isMemories = pathname.startsWith("/library/memories") || pathname.startsWith("/memories");
	const activeScope = search.scope ?? "";
	const activeStatus = search.status ?? "";

	return (
		<nav aria-label={m.shell_nav_library()} className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.shell_nav_library()}
				actions={
					<IconButton
						label={m.shell_search()}
						onClick={openPalette}
						size="sm"
						icon={<Search />}
					/>
				}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				<SectionLabel>{m.shell_library_media()}</SectionLabel>
				<ul className="flex flex-col gap-0.5">
					<ListRow
						variant="nav"
						selected={isStickers}
						leading={<Smile />}
						title={m.shell_library_stickers()}
						render={<Link to="/library/stickers" onClick={onNavigate} />}
					/>
				</ul>

				<SectionLabel>{m.shell_library_memories()}</SectionLabel>
				<ul className="flex flex-col gap-0.5">
					<ListRow
						variant="nav"
						selected={isMemories && activeScope === "" && activeStatus === ""}
						leading={<Brain />}
						title={m.memories_sidebar_all()}
						render={<Link to="/library/memories" search={{}} onClick={onNavigate} />}
					/>
					<ListRow
						variant="nav"
						selected={isMemories && activeStatus === "pending"}
						leading={<Clock />}
						title={m.shell_library_pending_review()}
						meta={pendingCount > 0 ? formatPendingMemoryBadge(pendingCount) : undefined}
						render={
							<Link
								to="/library/memories"
								search={{ status: "pending" }}
								onClick={onNavigate}
							/>
						}
					/>
				</ul>

				<SectionLabel>{m.memories_sidebar_scopes()}</SectionLabel>
				<ul className="flex flex-col gap-0.5">
					{SCOPE_ITEMS.map(({ icon: Icon, scope }) => (
						<ListRow
							key={scope}
							variant="nav"
							selected={isMemories && activeScope === scope && activeStatus === ""}
							leading={<Icon />}
							title={m.memories_scope({ scope })}
							render={<Link to="/library/memories" search={{ scope }} onClick={onNavigate} />}
						/>
					))}
				</ul>
			</div>
		</nav>
	);
}

export const libraryDestination: Destination = {
	id: "library",
	icon: Images,
	label: () => m.shell_nav_library(),
	to: { to: "/library/memories" },
	match: (pathname) =>
		pathname === "/library" ||
		pathname.startsWith("/library/") ||
		pathname === "/memories" ||
		pathname.startsWith("/memories/") ||
		pathname === "/plugins/sticker-meme" ||
		pathname.startsWith("/plugins/sticker-meme/"),
	isDetail: (pathname) =>
		pathname.startsWith("/library/media/") ||
		pathname.startsWith("/library/stickers"),
	Sidebar: LibrarySidebar,
};
