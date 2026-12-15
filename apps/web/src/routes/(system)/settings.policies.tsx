import { createFileRoute } from "@tanstack/react-router";
import { SystemPage } from "./_modules/page-header";
import { PolicyDefaultsCard } from "./_modules/policy-defaults-card";
import { ToolCompressionSettings } from "./_modules/tool-compression-settings";
import { m } from "@/paraglide/messages";

function SettingsPoliciesPage() {
	return (
		<SystemPage title={m.settings_nav_sessions()}>
			<div className="flex flex-col gap-8">
				<PolicyDefaultsCard />
				<ToolCompressionSettings />
			</div>
		</SystemPage>
	);
}

export const Route = createFileRoute("/(system)/settings/policies")({
	component: SettingsPoliciesPage,
});
