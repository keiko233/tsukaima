import { createFileRoute } from "@tanstack/react-router";
import { RequestDetailPage } from "../_modules/directory/request-detail-page";

function InboxItemRoute() {
	const { itemId } = Route.useParams();
	const requestId = itemId.startsWith("request:") ? itemId.slice("request:".length) : itemId;
	return <RequestDetailPage requestId={requestId} />;
}

export const Route = createFileRoute("/(inbox)/inbox/$itemId")({
	component: InboxItemRoute,
});
