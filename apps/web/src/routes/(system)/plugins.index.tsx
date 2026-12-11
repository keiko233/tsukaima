import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/plugins/")({
	beforeLoad: () => {
		throw redirect({ replace: true, to: "/settings/plugins" });
	},
});
