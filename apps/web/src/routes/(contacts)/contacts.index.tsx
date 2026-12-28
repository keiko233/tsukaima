import { createFileRoute } from "@tanstack/react-router";
import { EmptyState } from "@tsukaima/ui";
import { Users } from "lucide-react";
import { m } from "@/paraglide/messages";

type ContactsFilter = "people" | "groups";

interface ContactsSearch {
	readonly filter?: ContactsFilter;
}

const VALID_FILTERS = new Set<string>(["people", "groups"]);

function ContactsIndexRoute() {
	return (
		<div className="grid h-full place-items-center bg-background p-6">
			<EmptyState icon={<Users aria-hidden="true" />} title={m.contacts_empty_pick()} />
		</div>
	);
}

export const Route = createFileRoute("/(contacts)/contacts/")({
	component: ContactsIndexRoute,
	validateSearch: (search: Record<string, unknown>): ContactsSearch =>
		typeof search.filter === "string" && VALID_FILTERS.has(search.filter)
			? { filter: search.filter as ContactsFilter }
			: {},
});
