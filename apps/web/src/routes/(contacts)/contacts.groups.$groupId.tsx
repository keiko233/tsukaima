import { createFileRoute } from "@tanstack/react-router";
import { GroupDetailPage } from "../_modules/directory/group-detail-page";

function ContactsGroupRoute() {
	const { groupId } = Route.useParams();
	return <GroupDetailPage groupId={groupId} />;
}

export const Route = createFileRoute("/(contacts)/contacts/groups/$groupId")({
	component: ContactsGroupRoute,
});
