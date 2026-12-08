import { createFileRoute } from "@tanstack/react-router";
import { AiProviderCards } from "./_modules/ai-provider-cards";
import { ConversationModelCards, ModelRoleCards } from "./_modules/model-role-cards";
import { SystemPage } from "./_modules/page-header";
import { m } from "@/paraglide/messages";

function SettingsModelsPage() {
	return (
		<SystemPage description={m.settings_models_description()} title={m.settings_tab_models()}>
			<div className="space-y-7">
				<AiProviderCards />
				<ConversationModelCards />
				<ModelRoleCards />
			</div>
		</SystemPage>
	);
}

export const Route = createFileRoute("/(system)/settings/models")({
	component: SettingsModelsPage,
});
