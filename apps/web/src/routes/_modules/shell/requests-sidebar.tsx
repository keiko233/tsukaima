"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { useState } from "react";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { IconTile, InlineError, SidebarEmpty, SidebarSearch, rowClass } from "./primitives";
import {
	requestIcon,
	requestKindLabel,
	requestStatusClass,
	requestStatusLabel,
} from "./request-meta";

export function RequestsSidebar({
	onNavigate,
	selectedId,
}: {
	onNavigate: () => void;
	selectedId?: string;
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
					<h1 className="text-sm font-semibold">{m.tab_requests()}</h1>
					{pendingCount > 0 ? (
						<span className="grid min-w-4 place-items-center rounded-full bg-ink px-1 font-mono text-[10px] leading-4 text-background">
							{pendingCount > 99 ? "99+" : pendingCount}
						</span>
					) : null}
				</div>
				<SidebarSearch label={m.search_requests()} value={search} onChange={setSearch} />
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
					<InlineError
						message={requests.error.message}
						onRetry={() => void requests.refetch()}
						retryLabel={m.retry()}
					/>
				) : filtered.length === 0 ? (
					<SidebarEmpty
						icon={Inbox}
						title={m.requests_empty_title()}
					/>
				) : (
					filtered.map((request) => {
						const Icon = requestIcon(request.kind);
						const selected = request.id === selectedId;
						return (
							<Link
								key={request.id}
								to="/requests/$requestId"
								params={{ requestId: request.id }}
								aria-current={selected ? "page" : undefined}
								onClick={onNavigate}
								className={rowClass(selected)}
							>
								<IconTile icon={Icon} />
								<span className="min-w-0 flex-1">
									<span className="flex items-baseline justify-between gap-2">
										<span className="truncate text-[13px] font-medium">
											{request.requesterDisplayName ?? request.requesterExternalId}
										</span>
										{request.status === "failed" || request.status === "uncertain" ? (
											<span className={cn("shrink-0 text-xs", requestStatusClass(request.status))}>
												{requestStatusLabel(request.status)}
											</span>
										) : null}
									</span>
									<span className="block truncate text-xs text-muted-foreground">
										{request.comment ??
											`${requestKindLabel(request.kind)}${request.groupExternalId ? ` · ${request.groupExternalId}` : ""}`}
									</span>
								</span>
							</Link>
						);
					})
				)}
			</div>
		</div>
	);
}
