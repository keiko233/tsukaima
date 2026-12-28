import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(directory)/users/$userId")({
	beforeLoad: ({ params, search }) => {
		throw redirect({
			params: { userId: params.userId },
			replace: true,
			search,
			to: "/contacts/people/$userId",
		});
	},
});
