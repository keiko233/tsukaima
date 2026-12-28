import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/channels")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search: { ...search, surface: "channel" }, to: "/plugins" });
	},
});
