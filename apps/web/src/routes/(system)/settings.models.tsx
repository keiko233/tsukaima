import { createFileRoute } from "@tanstack/react-router";
import { AiProviderCards } from "./_modules/ai-provider-cards";
import { ModelRoleCards } from "./_modules/model-role-cards";
import { ModelUsageGroup } from "./_modules/model-usage-group";
import { SystemPage } from "./_modules/page-header";
import { m } from "@/paraglide/messages";

function SettingsModelsPage() {
	return (
		<SystemPage description={m.settings_models_description()} title={m.settings_tab_models()}>
			<div className="space-y-7">
				<AiProviderCards />
				<ModelUsageGroup />
				<ModelRoleCards />
			</div>
		</SystemPage>
	);
}

export const Route = createFileRoute("/(system)/settings/models")({
	component: SettingsModelsPage,
});
