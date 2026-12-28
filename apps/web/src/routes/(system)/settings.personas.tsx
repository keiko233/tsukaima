import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { PromptSettings } from "./_modules/prompt-settings";

function SettingsPersonasPage() {
	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.shell_settings_personas()} />
			<PromptSettings />
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/personas")({
	component: SettingsPersonasPage,
});
