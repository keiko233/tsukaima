import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(tasks)/tasks/$scheduleId")({
	beforeLoad: ({ params, search }) => {
		throw redirect({
			params: { scheduleId: params.scheduleId },
			replace: true,
			search,
			to: "/tasks/schedules/$scheduleId",
		});
	},
});
