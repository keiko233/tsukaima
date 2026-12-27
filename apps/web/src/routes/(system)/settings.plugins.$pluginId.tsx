import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/plugins/$pluginId")({
	beforeLoad: ({ params, search }) => {
		if (params.pluginId === "sticker-meme") {
			throw redirect({ replace: true, search, to: "/library/stickers" });
		}
		throw redirect({
			params: { pluginId: params.pluginId },
			replace: true,
			search,
			to: "/plugins/$pluginId",
		});
	},
});
