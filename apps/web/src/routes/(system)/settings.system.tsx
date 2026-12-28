import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCw, ScrollText } from "lucide-react";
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
import { useMediaQuery } from "../_modules/hooks/use-media-query";
import { useShellActions } from "../_modules/shell/shell-navigation";
import { DataHygieneCard } from "./_modules/data-hygiene-card";
import { GitHubActivityCard, GitHubCard } from "./_modules/github-card";
import { RepositoryFetchButton, RepositoryStatusCard } from "./_modules/repository-status-card";
import { RuntimeMaintenanceCard } from "./_modules/runtime-maintenance-card";
import { formatUptime } from "./_modules/system-format";
import { SystemHealthGroup } from "./_modules/system-health-group";
import { UpgradeCenter, UpgradeHistoryGroup } from "./_modules/upgrade-center";

function SettingsSystemPage() {
	const navigate = useNavigate();
	const toast = useToast();
	const queryClient = useQueryClient();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const { logsOpen, toggleLogs } = useShellActions();
	const logLevelId = useId();

	const settingsQuery = useQuery(orpc.admin.settings.get.queryOptions());
	const repoQuery = useQuery({
		...orpc.admin.repository.status.queryOptions(),
		staleTime: 15_000,
	});
	const diagnosticsQuery = useQuery(orpc.admin.diagnostics.status.queryOptions());
	const upgradeCheck = useQuery({
		...orpc.admin.upgrade.check.queryOptions(),
		staleTime: 15_000,
	});
	const runningTasksQuery = useQuery(
		orpc.admin.tasks.list.queryOptions({ input: { statuses: ["running"] } }),
	);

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

	const runningTaskCount = runningTasksQuery.data?.tasks.length ?? 0;
	const version = repoQuery.data?.version;
	const startedAt = (diagnosticsQuery.data as { startedAt?: string } | undefined)?.startedAt;
	const uptime = formatUptime(startedAt);
	const meta =
		version === undefined
			? undefined
			: uptime === null
				? [m.settings_system_meta_version({ version })]
				: [m.settings_system_meta({ version, duration: uptime })];

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				title={m.shell_settings_system()}
				meta={meta}
				back={
					compact
						? { label: m.shell_nav_settings(), onBack: () => void navigate({ to: "/settings" }) }
						: undefined
				}
				actions={[
					{
						id: "check-updates",
						label: upgradeCheck.isFetching ? m.upgrade_checking() : m.upgrade_check(),
						icon: (
							<RefreshCw
								aria-hidden="true"
								className={upgradeCheck.isFetching ? "animate-spin" : undefined}
							/>
						),
						disabled: disconnected || upgradeCheck.isFetching,
						loading: upgradeCheck.isFetching,
						onSelect: () => void upgradeCheck.refetch(),
					},
				]}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto flex w-full max-w-form flex-col gap-7 pb-8">
					<UpgradeCenter
						fetchAction={<RepositoryFetchButton />}
						runningTaskCount={runningTaskCount}
					/>
					<SystemHealthGroup />
					<DataHygieneCard />
					<RuntimeMaintenanceCard runningTaskCount={runningTaskCount} />
					<RepositoryStatusCard showFetch={false} runningTaskCount={runningTaskCount} />
					<GitHubCard />
					<GitHubActivityCard />
					<SettingsGroup title={m.settings_system_log_level_title()}>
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
								leadingIcon={<ScrollText aria-hidden="true" />}
								onClick={toggleLogs}
							>
								{logsOpen ? m.shell_settings_close_logs() : m.shell_settings_open_logs()}
							</Button>
						</PreferenceRow>
					</SettingsGroup>
					<UpgradeHistoryGroup />
				</div>
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/system")({
	component: SettingsSystemPage,
});
