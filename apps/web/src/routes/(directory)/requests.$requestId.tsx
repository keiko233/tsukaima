import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(directory)/requests/$requestId")({
	beforeLoad: ({ params, search }) => {
		throw redirect({
			params: { requestId: params.requestId },
			replace: true,
			search,
			to: "/contacts/requests/$requestId",
		});
	},
});
