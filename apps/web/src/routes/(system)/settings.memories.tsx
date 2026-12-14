import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/memories")({
	beforeLoad: () => {
		throw redirect({ replace: true, to: "/memories" });
	},
});
