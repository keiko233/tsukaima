import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/plugins/$pluginId")({
	beforeLoad: ({ params }) => {
		throw redirect({
			params: { pluginId: params.pluginId },
			replace: true,
			to: "/plugins/$pluginId",
		});
	},
});
