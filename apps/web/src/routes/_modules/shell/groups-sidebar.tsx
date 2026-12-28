"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Search, Users } from "lucide-react";
import { useState } from "react";
import { Avatar, EmptyState, ErrorState, Input, ListRow } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../lib/format";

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
				<Input aria-label={m.search_groups()} placeholder={m.search_groups()} value={search} onValueChange={setSearch} leadingIcon={<Search />} />
			</div>
			<div
				role="list"
				aria-label={m.tab_groups()}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
			>
				{groups.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : groups.isError ? (
					<ErrorState
						variant="row"
						title={groups.error.message}
						onRetry={() => void groups.refetch()}
					/>
				) : filtered.length === 0 ? (
					<EmptyState
						icon={<Users />}
						title={query.length > 0 ? m.groups_no_results() : m.groups_empty_title()}
					/>
				) : (
					<ul className="flex flex-col gap-0.5">
						{filtered.map((group) => {
							const selected = group.id === selectedId;
							return (
								<ListRow
									key={group.id}
									selected={selected}
									leading={<Avatar decorative name={group.title} />}
									title={group.title}
									description={`${group.memberCount} ${m.group_members()}`}
									meta={formatTimestamp(group.updatedAt)}
									render={
										<Link
											to="/contacts/groups/$groupId"
											params={{ groupId: group.id }}
											onClick={onNavigate}
										/>
									}
								/>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
