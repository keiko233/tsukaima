import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/channels")({
	beforeLoad: () => {
		throw redirect({ replace: true, search: { surface: "channel" }, to: "/plugins" });
	},
});
