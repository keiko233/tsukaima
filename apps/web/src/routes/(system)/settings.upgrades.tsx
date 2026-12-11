import { createFileRoute } from "@tanstack/react-router";
import { m } from "@/paraglide/messages";
import { GitHubActivityCard, GitHubCard } from "./_modules/github-card";
import { SystemPage } from "./_modules/page-header";
import { RepositoryFetchButton, RepositoryStatusCard } from "./_modules/repository-status-card";
import { UpgradeCenter } from "./_modules/upgrade-center";

function SettingsUpgradesPage() {
	return (
		<SystemPage title={m.settings_tab_upgrades()}>
			<div className="space-y-7">
				<RepositoryStatusCard showFetch={false} />
				<UpgradeCenter fetchAction={<RepositoryFetchButton />} />
				<GitHubCard />
				<GitHubActivityCard />
			</div>
		</SystemPage>
	);
}

export const Route = createFileRoute("/(system)/settings/upgrades")({
	component: SettingsUpgradesPage,
});
