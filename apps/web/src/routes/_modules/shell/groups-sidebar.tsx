"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Users } from "lucide-react";
import { useState } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../lib/format";
import { Avatar, InlineError, RowText, SidebarEmpty, SidebarSearch, rowClass } from "./primitives";

export function GroupsSidebar({
	onNavigate,
	selectedId,
}: {
	onNavigate: () => void;
	selectedId?: string;
}) {
	const [search, setSearch] = useState("");
	const groups = useQuery(orpc.admin.groups.list.queryOptions());
	const query = search.trim().toLowerCase();
	const filtered = (groups.data ?? []).filter(
		(group) =>
			query.length === 0 ||
			group.title.toLowerCase().includes(query) ||
			group.platformConversationId?.toLowerCase().includes(query),
	);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-2 px-3 pt-3 pb-2">
				<h1 className="text-base font-semibold">{m.tab_groups()}</h1>
				<SidebarSearch label={m.search_groups()} value={search} onChange={setSearch} />
			</div>
			<div
				role="list"
				aria-label={m.tab_groups()}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
			>
				{groups.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : groups.isError ? (
					<InlineError
						message={groups.error.message}
						onRetry={() => void groups.refetch()}
						retryLabel={m.retry()}
					/>
				) : filtered.length === 0 ? (
					<SidebarEmpty
						icon={Users}
						title={query.length > 0 ? m.groups_no_results() : m.groups_empty_title()}
					/>
				) : (
					filtered.map((group) => {
						const selected = group.id === selectedId;
						return (
							<Link
								key={group.id}
								to="/groups/$groupId"
								params={{ groupId: group.id }}
								aria-current={selected ? "page" : undefined}
								onClick={onNavigate}
								className={rowClass(selected)}
							>
								<Avatar kind="group" name={group.title} />
								<RowText
									preview={`${group.memberCount} ${m.group_members()}`}
									time={formatTimestamp(group.updatedAt)}
									title={group.title}
								/>
							</Link>
						);
					})
				)}
			</div>
		</div>
	);
}
