import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { PolicyDefaultsCard } from "./_modules/policy-defaults-card";
import { ToolCompressionSettings } from "./_modules/tool-compression-settings";
import { m } from "@/paraglide/messages";

function SettingsPoliciesPage() {
	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.settings_nav_sessions()} />
			<div className="flex flex-col gap-8">
				<PolicyDefaultsCard />
				<ToolCompressionSettings />
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/policies")({
	component: SettingsPoliciesPage,
});
