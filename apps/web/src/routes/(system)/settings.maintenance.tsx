import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { DataHygieneCard } from "./_modules/data-hygiene-card";
import { RuntimeMaintenanceCard } from "./_modules/runtime-maintenance-card";
import { m } from "@/paraglide/messages";

function SettingsMaintenancePage() {
	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.settings_tab_maintenance()} />
			<div className="flex flex-col gap-7">
				<DataHygieneCard />
				<RuntimeMaintenanceCard />
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/maintenance")({
	component: SettingsMaintenancePage,
});
