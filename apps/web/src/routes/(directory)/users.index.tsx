import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(directory)/users/")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search: { ...search, filter: "people" }, to: "/contacts" });
	},
});
