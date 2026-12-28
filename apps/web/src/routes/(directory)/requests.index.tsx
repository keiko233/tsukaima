import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(directory)/requests/")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search: { ...search, kind: "request" }, to: "/inbox" });
	},
});
