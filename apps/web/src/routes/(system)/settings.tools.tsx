import { createFileRoute } from "@tanstack/react-router";
import { SystemPage } from "./_modules/page-header";
import { ToolCompressionSettings } from "./_modules/tool-compression-settings";
import { m } from "@/paraglide/messages";

export const Route = createFileRoute("/(system)/settings/tools")({
	component: () => (
		<SystemPage description={m.settings_tools_description()} title={m.settings_tab_tools()}>
			<ToolCompressionSettings />
		</SystemPage>
	),
});
