import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/memories")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search, to: "/library/memories" });
	},
});
