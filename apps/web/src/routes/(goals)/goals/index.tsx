import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(goals)/goals/")({
	beforeLoad: ({ search }) => {
		throw redirect({ replace: true, search, to: "/tasks/goals" });
	},
});
