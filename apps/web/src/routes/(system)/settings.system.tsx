import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCw, ScrollText } from "lucide-react";
import { useId } from "react";
import {
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	PageHeader,
	PreferenceRow,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
	StatusBadge,
} from "@tsukaima/ui";
import { logLevels as LOG_LEVELS, orpc, type LogLevel } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../_modules/hooks/use-media-query";
import { useShellActions } from "../_modules/shell/shell-navigation";
import { DataHygieneCard } from "./_modules/data-hygiene-card";
import { GitHubActivityCard, GitHubCard } from "./_modules/github-card";
import { RepositoryStatusCard } from "./_modules/repository-status-card";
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

	const channels =
		(
			diagnosticsQuery.data as
				| {
						channels?: readonly {
							id: string;
							displayName?: string;
							connected?: boolean;
							reconnectAttempts?: number;
							restartRequired?: boolean;
						}[];
				  }
				| undefined
		)?.channels ?? [];

	// Show "检查更新" exactly once: in the header when an update is available, else inside the card.
	const headerHasCheck = upgradeCheck.data?.status === "available";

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
				actions={
					headerHasCheck
						? [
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
							]
						: undefined
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto flex w-full max-w-form flex-col gap-7 pb-8">
					<UpgradeCenter runningTaskCount={runningTaskCount} />
					<SystemHealthGroup runningTaskCount={runningTaskCount} />
					<UpgradeHistoryGroup />

					<div className="rounded-xl border border-border bg-card px-4 py-2">
						<Disclosure>
							<DisclosureTrigger className="py-2 text-sm font-medium text-ink">
								{m.settings_system_advanced()}
							</DisclosureTrigger>
							<DisclosurePanel className="ps-0 pt-2 pb-3">
								<div className="flex flex-col gap-7">
									<p className="text-xs text-muted-foreground">
										{m.settings_system_advanced_hint()}
									</p>
									{channels.length > 0 ? (
										<SettingsGroup title={m.settings_system_health_channels()}>
											{channels.map((channel) => {
												const hints: string[] = [];
												if (
													channel.reconnectAttempts !== undefined &&
													channel.reconnectAttempts > 0
												) {
													hints.push(
														channel.reconnectAttempts === 1
															? m.settings_system_health_reconnects_one({ count: "1" })
															: m.settings_system_health_reconnects_other({
																	count: String(channel.reconnectAttempts),
																}),
													);
												}
												if (channel.restartRequired) {
													hints.push(m.settings_system_health_restart_needed());
												}
												return (
													<PreferenceRow
														key={channel.id}
														label={channel.displayName ?? channel.id}
														hint={hints.length > 0 ? hints.join(" · ") : undefined}
													>
														<StatusBadge
															state={channel.connected ? "on" : "off"}
															label={
																channel.connected
																	? m.ui_status_on()
																	: m.ui_status_label_disconnected()
															}
														/>
													</PreferenceRow>
												);
											})}
										</SettingsGroup>
									) : null}
									<DataHygieneCard />
									<RepositoryStatusCard showFetch runningTaskCount={runningTaskCount} />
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
												onValueChange={(value) =>
													updateSettings.mutate({ logLevel: value as LogLevel })
												}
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
										<PreferenceRow
											label={m.shell_logs_title()}
											hint={m.shell_settings_logs_hint()}
										>
											<Button
												variant="secondary"
												size="sm"
												leadingIcon={<ScrollText aria-hidden="true" />}
												onClick={toggleLogs}
											>
												{logsOpen
													? m.shell_settings_close_logs()
													: m.shell_settings_open_logs()}
											</Button>
										</PreferenceRow>
									</SettingsGroup>
								</div>
							</DisclosurePanel>
						</Disclosure>
					</div>
				</div>
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/system")({
	component: SettingsSystemPage,
});
