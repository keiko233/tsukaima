import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { EmptyState, ListRow, ListRowIconTile, PageHeader } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../_modules/lib/format";
import { requestIcon, requestKindLabel } from "../_modules/shell/request-meta";

interface InboxSearch {
	readonly kind?: string;
}

function InboxIndexRoute() {
	const requests = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "pending" } }),
	);
	const items = requests.data ?? [];

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader title={m.shell_inbox_title()} list />
			<div className="min-h-0 flex-1 overflow-y-auto">
				{items.length === 0 ? (
					<div className="grid h-full place-items-center">
						<EmptyState
							icon={<Inbox />}
							title={m.shell_inbox_empty_title()}
							description={m.shell_inbox_empty_description()}
						/>
					</div>
				) : (
					<ul className="flex flex-col">
						{items.map((request) => {
							const Icon = requestIcon(request.kind);
							return (
								<ListRow
									key={request.id}
									variant="page"
									leading={<ListRowIconTile icon={<Icon />} />}
									title={request.requesterDisplayName ?? request.requesterExternalId}
									description={request.comment ?? requestKindLabel(request.kind)}
									meta={formatTimestamp(request.createdAt)}
									render={
										<Link
											to="/inbox/$itemId"
											params={{ itemId: `request:${request.id}` }}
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

export const Route = createFileRoute("/(inbox)/inbox/")({
	component: InboxIndexRoute,
	validateSearch: (search: Record<string, unknown>): InboxSearch =>
		typeof search.kind === "string" && search.kind.length > 0 ? { kind: search.kind } : {},
});
