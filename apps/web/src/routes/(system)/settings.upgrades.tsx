import { createFileRoute } from "@tanstack/react-router";
import { PageHeader } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { GitHubActivityCard, GitHubCard } from "./_modules/github-card";
import { RepositoryFetchButton, RepositoryStatusCard } from "./_modules/repository-status-card";
import { UpgradeCenter } from "./_modules/upgrade-center";

function SettingsUpgradesPage() {
	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.settings_nav_updates()} />
			<div className="flex flex-col gap-7">
				<RepositoryStatusCard showFetch={false} />
				<UpgradeCenter fetchAction={<RepositoryFetchButton />} />
				<GitHubCard />
				<GitHubActivityCard />
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/upgrades")({
	component: SettingsUpgradesPage,
});
