import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(library)/library/")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search, to: "/library/memories" });
	},
});
