import { createFileRoute } from "@tanstack/react-router";
import { RequestDetailPage } from "../_modules/directory/request-detail-page";

function ContactsRequestRoute() {
	const { requestId } = Route.useParams();
	return <RequestDetailPage requestId={requestId} />;
}

export const Route = createFileRoute("/(contacts)/contacts/requests/$requestId")({
	component: ContactsRequestRoute,
});
