"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Inbox, Search } from "lucide-react";
import { useState } from "react";
import { EmptyState, ErrorState, Input, ListRow, ListRowIconTile } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import {
	requestIcon,
	requestKindLabel,
	requestStatusClass,
	requestStatusLabel,
} from "./request-meta";

export function RequestsSidebar({
	basePath = "/contacts/requests",
	onNavigate,
	selectedId,
	title,
}: {
	basePath?: "/contacts/requests" | "/inbox";
	onNavigate: () => void;
	selectedId?: string;
	title?: string;
}) {
	const [view, setView] = useState<"pending" | "processed">("pending");
	const [search, setSearch] = useState("");
	const requests = useQuery(orpc.admin.requests.list.queryOptions({ input: { status: "all" } }));
	const query = search.trim().toLowerCase();
	const pendingCount = requests.data?.filter((request) => request.status === "pending").length ?? 0;
	const filtered = (requests.data ?? []).filter((request) => {
		const inView = view === "pending" ? request.status === "pending" : request.status !== "pending";
		if (!inView) return false;
		if (query.length === 0) return true;
		return (
			request.requesterExternalId.toLowerCase().includes(query) ||
			request.requesterDisplayName?.toLowerCase().includes(query) ||
			request.comment?.toLowerCase().includes(query) ||
			request.groupExternalId?.toLowerCase().includes(query)
		);
	});

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-2 px-3 pt-3 pb-2">
				<div className="flex items-center justify-between gap-2">
					<h1 className="text-base font-semibold">{title ?? m.tab_requests()}</h1>
					{pendingCount > 0 ? (
						<span className="grid min-w-4 place-items-center rounded-full bg-ink px-1 font-mono text-xs leading-4 text-background">
							{pendingCount > 99 ? "99+" : pendingCount}
						</span>
					) : null}
				</div>
				<Input aria-label={m.search_requests()} placeholder={m.search_requests()} value={search} onValueChange={setSearch} leadingIcon={<Search />} />
				<div className="flex gap-1">
					{(["pending", "processed"] as const).map((value) => (
						<button
							key={value}
							type="button"
							aria-pressed={view === value}
							onClick={() => setView(value)}
							className={cn(
								"h-7 rounded-lg px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
								view === value
									? "bg-line2 text-ink"
									: "text-muted-foreground hover:bg-hover hover:text-ink",
							)}
						>
							{value === "pending" ? m.pending_requests() : m.processed_requests()}
						</button>
					))}
				</div>
			</div>
			<div
				role="list"
				aria-label={m.tab_requests()}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
			>
				{requests.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : requests.isError ? (
					<ErrorState
						variant="row"
						title={requests.error.message}
						onRetry={() => void requests.refetch()}
					/>
				) : filtered.length === 0 ? (
					<EmptyState
						icon={<Inbox />}
						title={m.requests_empty_title()}
					/>
				) : (
					<ul className="flex flex-col gap-0.5">
						{filtered.map((request) => {
							const Icon = requestIcon(request.kind);
							const selected = request.id === selectedId;
							return (
								<ListRow
									key={request.id}
									selected={selected}
									leading={<ListRowIconTile icon={<Icon />} />}
									title={request.requesterDisplayName ?? request.requesterExternalId}
									description={
										request.comment ??
										`${requestKindLabel(request.kind)}${request.groupExternalId ? ` · ${request.groupExternalId}` : ""}`
									}
									meta={
										request.status === "failed" || request.status === "uncertain" ? (
											<span className={requestStatusClass(request.status)}>
												{requestStatusLabel(request.status)}
											</span>
										) : undefined
									}
									render={
										basePath === "/inbox" ? (
											<Link
												to="/inbox/$itemId"
												params={{ itemId: `request:${request.id}` }}
												onClick={onNavigate}
											/>
										) : (
											<Link
												to="/contacts/requests/$requestId"
												params={{ requestId: request.id }}
												onClick={onNavigate}
											/>
										)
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
