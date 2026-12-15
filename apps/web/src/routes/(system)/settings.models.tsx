import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { EditorialGroup } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { AiProviderCards } from "./_modules/ai-provider-cards";
import { ModelRoleCards } from "./_modules/model-role-cards";
import { ModelUsageGroup } from "./_modules/model-usage-group";
import { SystemPage } from "./_modules/page-header";

const MULTIMODAL_PLUGIN_IDS = new Set([
	"image-generation",
	"media-understanding",
	"speech-generation",
	"video-generation",
]);

function MultimodalPluginLinks() {
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const plugins = (pluginsQuery.data ?? []).filter((plugin) =>
		MULTIMODAL_PLUGIN_IDS.has(plugin.id),
	);
	if (plugins.length === 0) return null;
	return (
		<EditorialGroup framed title={m.settings_models_plugins_title()}>
			{plugins.map((plugin) => (
				<div
					key={plugin.id}
					className="flex items-center justify-between gap-4 border-t border-border py-3 first:border-t-0"
				>
					<div className="min-w-0">
						<span className="block truncate text-[13px] font-medium text-ink">{plugin.name}</span>
						<span className="block truncate font-mono text-xs text-muted-foreground">
							{plugin.id}
						</span>
					</div>
					<Link
						to="/plugins/$pluginId"
						params={{ pluginId: plugin.id }}
						className="shrink-0 text-xs font-medium text-accent-ink underline-offset-4 hover:underline"
					>
						{m.settings_models_plugins_open()} →
					</Link>
				</div>
			))}
		</EditorialGroup>
	);
}

function SettingsModelsPage() {
	return (
		<SystemPage description={m.settings_models_description()} title={m.settings_tab_models()}>
			<div className="flex flex-col gap-7">
				<AiProviderCards />
				<ModelUsageGroup />
				<ModelRoleCards />
				<MultimodalPluginLinks />
			</div>
		</SystemPage>
	);
}

export const Route = createFileRoute("/(system)/settings/models")({
	component: SettingsModelsPage,
});
