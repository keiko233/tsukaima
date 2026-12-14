import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/plugins/")({
	beforeLoad: () => {
		throw redirect({ replace: true, to: "/plugins" });
	},
});
