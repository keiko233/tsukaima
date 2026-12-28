import { createFileRoute } from "@tanstack/react-router";
import { PluginRoute } from "../(system)/_modules/plugin-route";

interface StickersSearch {
	readonly panel?: string;
	readonly view?: string;
}

function LibraryStickersRoute() {
	return <PluginRoute pluginIdOverride="sticker-meme" />;
}

export const Route = createFileRoute("/(library)/library/stickers")({
	component: LibraryStickersRoute,
	validateSearch: (search: Record<string, unknown>): StickersSearch => ({
		...(typeof search.panel === "string" && search.panel.length > 0 ? { panel: search.panel } : {}),
		...(typeof search.view === "string" && search.view.length > 0 ? { view: search.view } : {}),
	}),
});
