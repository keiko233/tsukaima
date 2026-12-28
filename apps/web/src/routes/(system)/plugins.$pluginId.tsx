import { createFileRoute, redirect } from "@tanstack/react-router";
import { PluginRoute } from "./_modules/plugin-route";

interface PluginDetailSearch {
	readonly panel?: string;
	readonly view?: string;
}

export const Route = createFileRoute("/(system)/plugins/$pluginId")({
	beforeLoad: ({ params, search }) => {
		if (params.pluginId === "sticker-meme") {
			throw redirect({ replace: true, search, to: "/library/stickers" });
		}
	},
	component: PluginRoute,
	validateSearch: (search: Record<string, unknown>): PluginDetailSearch => ({
		...(typeof search.panel === "string" && search.panel.length > 0 ? { panel: search.panel } : {}),
		...(typeof search.view === "string" && search.view.length > 0 ? { view: search.view } : {}),
	}),
});
