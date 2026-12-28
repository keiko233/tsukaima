import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(goals)/goals/$goalId")({
	beforeLoad: ({ params, search }) => {
		throw redirect({
			params: { goalId: params.goalId },
			replace: true,
			search,
			to: "/tasks/goals/$goalId",
		});
	},
});
