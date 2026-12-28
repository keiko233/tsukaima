import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { ToolCompressionSettings } from "./_modules/tool-compression-settings";

function SettingsToolsPage() {
	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.shell_settings_tools()} />
			<ToolCompressionSettings />
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/tools")({
	component: SettingsToolsPage,
});
