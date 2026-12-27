import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(directory)/groups/$groupId")({
	beforeLoad: ({ params, search }) => {
		throw redirect({
			params: { groupId: params.groupId },
			replace: true,
			search,
			to: "/contacts/groups/$groupId",
		});
	},
});
