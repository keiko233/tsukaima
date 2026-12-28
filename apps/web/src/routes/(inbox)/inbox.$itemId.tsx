import { createFileRoute } from "@tanstack/react-router";
import { InboxDetailPage } from "./_modules/inbox-detail-page";
import { parseInboxKindSearch } from "./_modules/inbox-helpers";

interface InboxItemSearch {
	readonly kind?: "approval" | "request";
}

function InboxItemRoute() {
	const { itemId } = Route.useParams();
	return <InboxDetailPage itemId={itemId} />;
}

export const Route = createFileRoute("/(inbox)/inbox/$itemId")({
	component: InboxItemRoute,
	validateSearch: (search: Record<string, unknown>): InboxItemSearch => {
		const kind = parseInboxKindSearch(search.kind);
		return kind === "all" ? {} : { kind };
	},
});
