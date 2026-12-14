import { createFileRoute } from "@tanstack/react-router";
import type { PluginUiSurface } from "@tsukaima/sdk/ui";
import { m } from "@/paraglide/messages";
import { PluginListPage } from "./_modules/plugin-list";

interface PluginsSearch {
	readonly surface?: PluginUiSurface;
}

const VALID_SURFACES = new Set<string>(["workbench", "channel", "extension"]);

function PluginsIndexRoute() {
	const search = Route.useSearch();
	return (
		<PluginListPage
			{...(search.surface === undefined ? {} : { surfaceFilter: search.surface })}
			title={m.nav_plugins()}
		/>
	);
}

export const Route = createFileRoute("/(system)/plugins/")({
	component: PluginsIndexRoute,
	validateSearch: (search: Record<string, unknown>): PluginsSearch => {
		const raw = typeof search.surface === "string" ? search.surface : undefined;
		return raw !== undefined && VALID_SURFACES.has(raw) ? { surface: raw as PluginUiSurface } : {};
	},
});
