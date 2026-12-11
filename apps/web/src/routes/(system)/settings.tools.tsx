import { createFileRoute } from "@tanstack/react-router";
import { SystemPage } from "./_modules/page-header";
import { ToolCompressionSettings } from "./_modules/tool-compression-settings";
import { m } from "@/paraglide/messages";

export const Route = createFileRoute("/(system)/settings/tools")({
	component: () => (
		<SystemPage title={m.settings_tab_tools()}>
			<ToolCompressionSettings />
		</SystemPage>
	),
});
