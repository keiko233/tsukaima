import { createFileRoute } from "@tanstack/react-router";
import { m } from "@/paraglide/messages";
import { PluginListPage } from "./_modules/plugin-list";

export const Route = createFileRoute("/(system)/settings/plugins/")({
	component: () => <PluginListPage title={m.nav_plugins()} />,
});
