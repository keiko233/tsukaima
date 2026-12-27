import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { PolicyDefaultsCard } from "./_modules/policy-defaults-card";

function SettingsSessionsPage() {
	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.shell_settings_sessions()} />
			<PolicyDefaultsCard />
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/sessions")({
	component: SettingsSessionsPage,
});
