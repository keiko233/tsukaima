import { useNavigate } from "@tanstack/react-router";
import { createFileRoute } from "@tanstack/react-router";
import { Button, EmptyState, ErrorState, PageHeader, Skeleton } from "@tsukaima/ui";
import { CircleCheck } from "lucide-react";
import { useEffect } from "react";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../_modules/shell/shell-navigation";
import { useInboxFeed } from "./_modules/inbox-data";
import {
	filterInboxItems,
	parseInboxKindSearch,
	partitionInboxItems,
} from "./_modules/inbox-helpers";

interface InboxSearch {
	readonly kind?: "approval" | "request";
}

function validateInboxSearch(search: Record<string, unknown>): InboxSearch {
	const kind = parseInboxKindSearch(search.kind);
	return kind === "all" ? {} : { kind };
}

function InboxIndexRoute() {
	const navigate = useNavigate();
	const { mobile } = useShellNavigation();
	const search = Route.useSearch();
	const kindFilter = parseInboxKindSearch(search.kind);
	const inbox = useInboxFeed();

	const allItems = inbox.data?.items ?? [];
	const failedSources = inbox.data?.failedSources ?? [];
	const filtered = filterInboxItems(allItems, kindFilter);
	const { blocking, later } = partitionInboxItems(filtered);
	const firstOpen = blocking[0] ?? later[0] ?? null;

	useEffect(() => {
		if (mobile || inbox.isPending || inbox.isError || firstOpen === null) return;
		void navigate({
			to: "/inbox/$itemId",
			params: { itemId: firstOpen.id },
			search: kindFilter === "all" ? {} : { kind: kindFilter },
			replace: true,
		});
	}, [firstOpen, inbox.isError, inbox.isPending, kindFilter, mobile, navigate]);

	if (inbox.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.inbox_title()} list />
				<div className="max-w-reading px-6 py-6">
					<Skeleton variant="text" count={6} />
				</div>
			</div>
		);
	}

	if (inbox.isError) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.inbox_title()} list />
				<div className="grid flex-1 place-items-center p-6">
					<ErrorState
						variant="block"
						title={m.inbox_error_title()}
						description={inbox.error.message}
						onRetry={() => void inbox.refetch()}
					/>
				</div>
			</div>
		);
	}

	const isFilteredEmpty = allItems.length > 0 && filtered.length === 0;
	const onlyPartialFailure = allItems.length === 0 && failedSources.length > 0;

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader title={m.inbox_title()} list />
			<div className="grid flex-1 place-items-center p-6">
				{onlyPartialFailure ? (
					<ErrorState
						variant="block"
						title={m.inbox_partial_warning()}
						onRetry={() => void inbox.refetch()}
					/>
				) : isFilteredEmpty ? (
					<EmptyState
						icon={<CircleCheck aria-hidden="true" />}
						title={m.inbox_filtered_empty_title()}
						action={
							<Button
								variant="secondary"
								size="sm"
								onClick={() => void navigate({ to: "/inbox", search: {} })}
							>
								{m.inbox_action_clear_filter()}
							</Button>
						}
					/>
				) : (
					<EmptyState
						icon={<CircleCheck aria-hidden="true" />}
						title={m.inbox_empty_title()}
						description={m.inbox_empty_description()}
					/>
				)}
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(inbox)/inbox/")({
	component: InboxIndexRoute,
	validateSearch: validateInboxSearch,
});
