"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Users } from "lucide-react";
import { useState } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { Avatar, InlineError, RowText, SidebarEmpty, SidebarSearch, rowClass } from "./primitives";

export function UsersSidebar({
	onNavigate,
	selectedId,
}: {
	onNavigate: () => void;
	selectedId?: string;
}) {
	const [search, setSearch] = useState("");
	const users = useQuery(orpc.admin.users.list.queryOptions());
	const query = search.trim().toLowerCase();
	const filtered = (users.data ?? []).filter((user) => {
		if (query.length === 0) return true;
		return (
			user.displayName.toLowerCase().includes(query) ||
			user.preferredName?.toLowerCase().includes(query) ||
			user.identities.some(
				(identity) =>
					identity.externalId.toLowerCase().includes(query) ||
					identity.displayName?.toLowerCase().includes(query),
			)
		);
	});

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-2 px-3 pt-3 pb-2">
				<h1 className="text-base font-semibold">{m.tab_users()}</h1>
				<SidebarSearch label={m.search_users()} value={search} onChange={setSearch} />
			</div>
			<div
				role="list"
				aria-label={m.tab_users()}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
			>
				{users.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : users.isError ? (
					<InlineError
						message={users.error.message}
						onRetry={() => void users.refetch()}
						retryLabel={m.retry()}
					/>
				) : filtered.length === 0 ? (
					<SidebarEmpty
						icon={Users}
						title={query.length > 0 ? m.users_no_results() : m.users_empty_title()}
					/>
				) : (
					filtered.map((user) => {
						const selected = user.id === selectedId;
						return (
							<Link
								key={user.id}
								to="/users/$userId"
								params={{ userId: user.id }}
								aria-current={selected ? "page" : undefined}
								onClick={onNavigate}
								className={rowClass(selected)}
							>
								<Avatar kind={user.kind === "bot" ? "bot" : "human"} name={user.displayName} />
								<RowText
									preview={user.identities[0]?.externalId ?? user.id}
									title={user.displayName}
								/>
							</Link>
						);
					})
				)}
			</div>
		</div>
	);
}
