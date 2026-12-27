import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/maintenance")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search, to: "/settings/system" });
	},
});
