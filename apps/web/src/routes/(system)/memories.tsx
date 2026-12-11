import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/memories")({
	beforeLoad: () => {
		throw redirect({ replace: true, to: "/settings/memories" });
	},
});
