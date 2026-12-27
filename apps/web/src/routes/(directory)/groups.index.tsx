import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(directory)/groups/")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search: { ...search, filter: "groups" }, to: "/contacts" });
	},
});
