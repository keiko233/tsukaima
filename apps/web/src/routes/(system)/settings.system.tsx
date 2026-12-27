import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ScrollText } from "lucide-react";
import { useId } from "react";
import {
	Button,
	PageHeader,
	PreferenceRow,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
} from "@tsukaima/ui";
import { logLevels as LOG_LEVELS, orpc, type LogLevel } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useShellActions } from "../_modules/shell/shell-navigation";
import { DataHygieneCard } from "./_modules/data-hygiene-card";
import { GitHubActivityCard, GitHubCard } from "./_modules/github-card";
import { RepositoryFetchButton, RepositoryStatusCard } from "./_modules/repository-status-card";
import { RuntimeMaintenanceCard } from "./_modules/runtime-maintenance-card";
import { UpgradeCenter } from "./_modules/upgrade-center";

function SettingsSystemPage() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const { logsOpen, toggleLogs } = useShellActions();
	const logLevelId = useId();
	const settingsQuery = useQuery(orpc.admin.settings.get.queryOptions());
	const updateSettings = useMutation(
		orpc.admin.settings.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.key() });
			},
		}),
	);

	return (
		<div className="flex flex-col gap-6">
			<PageHeader title={m.shell_settings_system()} />
			<div className="flex flex-col gap-7">
				<RepositoryStatusCard showFetch={false} />
				<UpgradeCenter fetchAction={<RepositoryFetchButton />} />
				<SettingsGroup title={m.shell_settings_logs()}>
					<PreferenceRow
						label={m.settings_log_level_label()}
						hint={m.shell_settings_log_level_hint()}
						htmlFor={logLevelId}
					>
						<Select
							disabled={disconnected || updateSettings.isPending}
							value={settingsQuery.data?.logLevel ?? "info"}
							onValueChange={(value) => updateSettings.mutate({ logLevel: value as LogLevel })}
						>
							<SelectTrigger id={logLevelId} className="w-36">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{LOG_LEVELS.map((level) => (
									<SelectItem key={level} value={level}>
										{level}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</PreferenceRow>
					<PreferenceRow label={m.shell_logs_title()} hint={m.shell_settings_logs_hint()}>
						<Button
							variant="secondary"
							size="sm"
							leadingIcon={<ScrollText />}
							onClick={toggleLogs}
						>
							{logsOpen ? m.shell_settings_close_logs() : m.shell_settings_open_logs()}
						</Button>
					</PreferenceRow>
				</SettingsGroup>
				<DataHygieneCard />
				<RuntimeMaintenanceCard />
				<GitHubCard />
				<GitHubActivityCard />
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/system")({
	component: SettingsSystemPage,
});
