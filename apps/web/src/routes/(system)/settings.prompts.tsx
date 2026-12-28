import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/prompts")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search, to: "/settings/personas" });
	},
});
