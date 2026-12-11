import { createFileRoute } from "@tanstack/react-router";
import { m } from "@/paraglide/messages";
import { PluginListPage } from "./_modules/plugin-list";

export const Route = createFileRoute("/(system)/settings/channels")({
	component: () => <PluginListPage channelsOnly title={m.settings_nav_channels()} />,
});
