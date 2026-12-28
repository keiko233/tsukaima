import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search, to: "/settings/models" });
	},
});
