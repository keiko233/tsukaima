import { createFileRoute } from "@tanstack/react-router";
import { Inbox, Users, UsersRound } from "lucide-react";
import { m } from "@/paraglide/messages";
import { DirectoryEmptyState } from "../_modules/directory/directory-page";

type ContactsFilter = "all" | "people" | "groups" | "requests";

interface ContactsSearch {
	readonly filter?: ContactsFilter;
}

const VALID_FILTERS = new Set<string>(["all", "people", "groups", "requests"]);

function ContactsIndexRoute() {
	const search = Route.useSearch();
	if (search.filter === "groups") {
		return (
			<DirectoryEmptyState
				description={m.groups_select_description()}
				icon={Users}
				title={m.groups_select_title()}
			/>
		);
	}
	if (search.filter === "requests") {
		return (
			<DirectoryEmptyState
				description={m.requests_select_description()}
				icon={Inbox}
				title={m.requests_select_title()}
			/>
		);
	}
	if (search.filter === "people") {
		return (
			<DirectoryEmptyState
				description={m.users_select_description()}
				icon={UsersRound}
				title={m.users_select_title()}
			/>
		);
	}
	return (
		<DirectoryEmptyState
			description={m.shell_contacts_select_description()}
			icon={Users}
			title={m.shell_contacts_select_title()}
		/>
	);
}

export const Route = createFileRoute("/(contacts)/contacts/")({
	component: ContactsIndexRoute,
	validateSearch: (search: Record<string, unknown>): ContactsSearch =>
		typeof search.filter === "string" && VALID_FILTERS.has(search.filter)
			? { filter: search.filter as ContactsFilter }
			: {},
});
