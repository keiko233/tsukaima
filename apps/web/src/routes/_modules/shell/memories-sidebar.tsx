"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { Brain, Clock, Globe, Layers, MessageSquare, User } from "lucide-react";
import type { MemoryScope } from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { PENDING_MEMORY_BADGE_CAP, formatPendingMemoryBadge } from "./pending-badge";

const SCOPE_ITEMS: readonly { readonly icon: typeof Globe; readonly scope: MemoryScope }[] = [
	{ icon: Globe, scope: "global" },
	{ icon: Brain, scope: "persona" },
	{ icon: User, scope: "user" },
	{ icon: MessageSquare, scope: "conversation" },
	{ icon: Layers, scope: "project" },
];

export function MemoriesSidebar({ onNavigate }: { readonly onNavigate: () => void }) {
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
	const activeScope = search.scope ?? "";
	const activeStatus = search.status ?? "";

	return (
		<nav aria-label={m.nav_memories()} className="flex min-h-0 flex-1 flex-col px-2.5 py-4">
			<h1 className="shrink-0 px-2.5 pb-3 text-[15px] font-semibold text-ink">
				{m.nav_memories()}
			</h1>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="px-2.5 pt-1 pb-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
					{m.memories_sidebar_review()}
				</div>
				<ul className="space-y-px">
					<li>
						<Link
							to="/memories"
							search={{}}
							onClick={onNavigate}
							className={cn(
								"flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-[13px] text-ink-soft transition-colors hover:bg-hover hover:text-ink",
								activeScope === "" && activeStatus === "" && "bg-line2 font-medium text-ink",
							)}
						>
							<Brain aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
							<span className="min-w-0 flex-1 truncate">{m.memories_sidebar_all()}</span>
						</Link>
					</li>
					<li>
						<Link
							to="/memories"
							search={{ status: "pending" }}
							onClick={onNavigate}
							className={cn(
								"flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-[13px] text-ink-soft transition-colors hover:bg-hover hover:text-ink",
								activeStatus === "pending" && "bg-line2 font-medium text-ink",
							)}
						>
							<Clock aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
							<span className="min-w-0 flex-1 truncate">{m.memories_sidebar_pending()}</span>
							{pendingCount > 0 ? (
								<span className="rounded-full bg-warning-soft px-1.5 font-mono text-[10.5px] text-warning tabular-nums">
									{formatPendingMemoryBadge(pendingCount)}
								</span>
							) : null}
						</Link>
					</li>
				</ul>

				<div className="mx-2.5 my-2.5 h-px bg-border" aria-hidden="true" />
				<div className="px-2.5 pt-1 pb-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
					{m.memories_sidebar_scopes()}
				</div>
				<ul className="space-y-px">
					{SCOPE_ITEMS.map(({ icon: Icon, scope }) => {
						const selected = activeScope === scope && activeStatus === "";
						return (
							<li key={scope}>
								<Link
									to="/memories"
									search={{ scope }}
									onClick={onNavigate}
									className={cn(
										"flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-[13px] text-ink-soft transition-colors hover:bg-hover hover:text-ink",
										selected && "bg-line2 font-medium text-ink",
									)}
								>
									<Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
									<span className="min-w-0 flex-1 truncate">{m.memories_scope({ scope })}</span>
								</Link>
							</li>
						);
					})}
				</ul>
			</div>
		</nav>
	);
}
