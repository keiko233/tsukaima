import { createFileRoute } from "@tanstack/react-router";
import { UserDetailPage } from "../_modules/directory/user-detail-page";

function ContactsPersonRoute() {
	const { userId } = Route.useParams();
	return <UserDetailPage userId={userId} />;
}

export const Route = createFileRoute("/(contacts)/contacts/people/$userId")({
	component: ContactsPersonRoute,
});
