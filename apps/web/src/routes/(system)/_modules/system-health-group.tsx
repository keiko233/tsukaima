"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ellipsis, RefreshCw, Rocket, Square } from "lucide-react";
import { useId, useState } from "react";
import type { DataHygieneDeterministicPassResult, DataHygieneScope, DataHygieneState } from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	ErrorState,
	IconButton,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	PreferenceRow,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
	StatusBadge,
	Switch,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { formatAmount } from "./data-hygiene-shared";
import { healthLifecycleStatusKey, runningTasksWarning } from "./system-format";
import { canStartUpgrade, upgradeReasonLabel } from "./upgrade-center";

function localizeRestartReason(reason: string | undefined): string | undefined {
	if (reason === undefined || reason.trim().length === 0) return undefined;
	const lower = reason.trim().toLowerCase();
	if (lower === "restart requested from webui") return m.settings_system_restart_reason_restart();
	if (lower === "update requested from webui") return m.settings_system_restart_reason_update();
	if (lower === "pull and upgrade restart requested from webui") {
		return m.settings_system_restart_reason_pull();
	}
	return undefined;
}

/** Builds a plain-language summary of clean-up items ONLY when known (no "未知" x4). */
export function summarizeCleanupHealth(health: DataHygieneState["health"]): string {
	if (health === null) return m.settings_system_health_cleanup_unchecked();
	const parts: string[] = [];
	const { memoryCandidateCount, embeddingPendingRows, stickerCandidateCount } = health.metrics;
	if (memoryCandidateCount > 0) {
		parts.push(
			memoryCandidateCount === 1
				? m.settings_system_health_cleanup_memories_one({ count: "1" })
				: m.settings_system_health_cleanup_memories_other({ count: formatAmount(memoryCandidateCount) }),
		);
	}
	if (embeddingPendingRows > 0) {
		parts.push(
			embeddingPendingRows === 1
				? m.settings_system_health_cleanup_embeddings_one({ count: "1" })
				: m.settings_system_health_cleanup_embeddings_other({ count: formatAmount(embeddingPendingRows) }),
		);
	}
	if (stickerCandidateCount > 0) {
		parts.push(
			stickerCandidateCount === 1
				? m.settings_system_health_cleanup_stickers_one({ count: "1" })
				: m.settings_system_health_cleanup_stickers_other({ count: formatAmount(stickerCandidateCount) }),
		);
	}
	return parts.length === 0 ? m.settings_system_health_cleanup_clean() : parts.join("，");
}

function DeterministicSummary({ result }: { readonly result: DataHygieneDeterministicPassResult }) {
	const total =
		result.expiredStaleMemories +
		result.embeddedMemories +
		result.missingStickerSemantics +
		result.stickerExpiredSendTokensDeleted +
		result.runtimeAuditLogsDeleted +
		result.runtimePluginTasksDeleted +
		result.runtimeScheduleOccurrencesDeleted;
	return (
		<span>
			{total === 0
				? m.hygiene_deterministic_nothing()
				: m.hygiene_deterministic_summary({
						audit: formatAmount(result.runtimeAuditLogsDeleted),
						embeddings: formatAmount(result.embeddedMemories),
						memories: formatAmount(result.expiredStaleMemories),
						plugins: formatAmount(result.runtimePluginTasksDeleted),
						schedule: formatAmount(result.runtimeScheduleOccurrencesDeleted),
						stickers: formatAmount(result.missingStickerSemantics),
						tokens: formatAmount(result.stickerExpiredSendTokensDeleted),
					})}
		</span>
	);
}

/**
 * Single "健康" group matching SettingsSystem.png: 数据库, 需要清理 (先看清单 / 清理), 重启.
 * Scope and dry-run choices live inside the clean-up ConfirmDialog.
 */
export function SystemHealthGroup({ runningTaskCount = 0 }: { readonly runningTaskCount?: number }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const scopeId = useId();
	const [cleanupOpen, setCleanupOpen] = useState(false);
	const [cleanupScope, setCleanupScope] = useState<DataHygieneScope>("all");
	const [cleanupDryRun, setCleanupDryRun] = useState(false);
	const [pendingRestartMode, setPendingRestartMode] = useState<"restart" | "update" | null>(null);

	const diagnostics = useQuery(orpc.admin.diagnostics.status.queryOptions());
	const hygiene = useQuery(orpc.admin.hygiene.status.queryOptions());
	const upgradeCheck = useQuery({
		...orpc.admin.upgrade.check.queryOptions(),
		staleTime: 15_000,
	});
	const upgradeStatus = useQuery(orpc.admin.upgrade.status.queryOptions());
	const restart = useQuery({
		...orpc.admin.runtime.restartStatus.queryOptions(),
		refetchInterval: (query) =>
			query.state.data?.status === "scheduled" || query.state.data?.status === "executing"
				? 5_000
				: false,
	});

	const checkHygiene = useMutation(
		orpc.admin.hygiene.check.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_check_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.hygiene_check_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const runCleanup = useMutation(
		orpc.admin.hygiene.runDeterministic.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_deterministic_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				setCleanupOpen(false);
				toast.success(m.hygiene_deterministic_saved(), {
					description: <DeterministicSummary result={result} />,
				});
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const scheduleRestart = useMutation(
		orpc.admin.runtime.scheduleRestart.mutationOptions({
			onError: (error) =>
				toast.error(m.runtime_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (status) => {
				setPendingRestartMode(null);
				toast.success(
					status.mode === "update" ? m.runtime_update_scheduled() : m.runtime_restart_scheduled(),
				);
				await queryClient.invalidateQueries({ queryKey: orpc.admin.runtime.key() });
			},
		}),
	);
	const cancelRestart = useMutation(
		orpc.admin.runtime.cancelRestart.mutationOptions({
			onError: (error) =>
				toast.error(m.runtime_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.runtime_restart_cancelled());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.runtime.key() });
			},
		}),
	);

	const rawDiag = diagnostics.data as { lifecycle?: { state?: string; message?: string } } | undefined;
	const lifecycleState = rawDiag?.lifecycle?.state ?? "ready";
	const migrationOutdated = hygiene.data?.health?.metrics.migrationCurrent === false;
	const dbState = migrationOutdated ? "wait" : healthLifecycleStatusKey(lifecycleState);
	const dbLabel = migrationOutdated
		? m.settings_system_health_db_outdated()
		: lifecycleState === "ready"
			? m.settings_system_health_db_ok()
			: lifecycleState === "starting"
				? m.ui_status_run()
				: lifecycleState === "maintenance"
					? m.ui_status_label_maintenance()
					: lifecycleState === "degraded"
						? m.ui_status_label_degraded()
						: m.ui_status_bad();

	const restartStatus = restart.data;
	const restartActive =
		restartStatus?.status === "scheduled" || restartStatus?.status === "executing";
	const localizedReason = localizeRestartReason(restartStatus?.reason);
	const tasksWarn = runningTasksWarning(runningTaskCount);
	const canScheduleUpgrade = canStartUpgrade(
		upgradeCheck.data,
		upgradeStatus.data,
		disconnected,
		scheduleRestart.isPending,
	);
	const upgradeDisabledReason = canScheduleUpgrade
		? undefined
		: upgradeStatus.data !== null &&
			  upgradeStatus.data !== undefined &&
			  (upgradeStatus.data.status === "running" ||
					upgradeStatus.data.status === "ready" ||
					upgradeStatus.data.status === "merging" ||
					upgradeStatus.data.status === "restarting")
			? upgradeStatus.data.status === "ready"
				? m.settings_system_upgrade_ready_title()
				: m.settings_system_upgrade_running_title()
			: (upgradeReasonLabel(upgradeCheck.data?.reason) ??
				(upgradeCheck.data?.status === "up_to_date"
					? m.settings_system_upgrade_up_to_date()
					: upgradeCheck.data?.status === "diverged"
						? m.upgrade_status_diverged()
						: m.upgrade_status_unavailable()));

	return (
		<>
			<SettingsGroup title={m.settings_system_health_title()}>
				{diagnostics.isError ? (
					<ErrorState
						variant="row"
						title={diagnostics.error.message}
						onRetry={() => void diagnostics.refetch()}
					/>
				) : (
					<PreferenceRow label={m.settings_system_health_db()} hint={rawDiag?.lifecycle?.message}>
						<StatusBadge state={dbState} label={dbLabel} />
					</PreferenceRow>
				)}

				{hygiene.isError ? (
					<ErrorState
						variant="row"
						title={hygiene.error.message}
						onRetry={() => void hygiene.refetch()}
					/>
				) : (
					<PreferenceRow
						label={m.settings_system_health_cleanup()}
						hint={summarizeCleanupHealth(hygiene.data?.health ?? null)}
					>
						<Button
							size="sm"
							variant="secondary"
							disabled={disconnected || checkHygiene.isPending}
							loading={checkHygiene.isPending}
							onClick={() => checkHygiene.mutate()}
						>
							{m.settings_system_cleanup_preview_btn()}
						</Button>
						<Button
							size="sm"
							variant="secondary"
							disabled={disconnected || runCleanup.isPending}
							loading={runCleanup.isPending}
							onClick={() => setCleanupOpen(true)}
						>
							{m.settings_system_cleanup_run_btn()}
						</Button>
					</PreferenceRow>
				)}

				<PreferenceRow
					label={m.runtime_maintenance_title()}
					hint={
						restartActive
							? [
									restartStatus.status === "executing"
										? m.settings_system_restarting()
										: m.runtime_scheduled_for({ time: formatDateTime(restartStatus.executeAt) }),
									localizedReason,
								]
									.filter(Boolean)
									.join(" · ")
							: m.settings_system_restart_hint()
					}
				>
					{restartActive ? (
						<Button
							size="sm"
							variant="danger"
							disabled={disconnected || cancelRestart.isPending}
							leadingIcon={
								cancelRestart.isPending ? (
									<RefreshCw aria-hidden="true" className="animate-spin" />
								) : (
									<Square aria-hidden="true" />
								)
							}
							onClick={() => cancelRestart.mutate()}
						>
							{m.runtime_cancel_restart()}
						</Button>
					) : (
						<div className="flex items-center gap-1.5 touch:gap-2">
							<Button
								size="sm"
								variant="secondary"
								disabled={disconnected || scheduleRestart.isPending}
								onClick={() => setPendingRestartMode("restart")}
							>
								{m.settings_system_restart_button()}
							</Button>
							<Menu>
								<MenuTrigger
									render={
										<IconButton
											size="sm"
											label={m.settings_system_restart_more()}
											disabled={disconnected || scheduleRestart.isPending}
											icon={<Ellipsis aria-hidden="true" />}
										/>
									}
								/>
								<MenuContent align="end">
									<MenuItem
										icon={<Rocket aria-hidden="true" />}
										disabled={!canScheduleUpgrade}
										description={upgradeDisabledReason}
										onSelect={() => setPendingRestartMode("update")}
									>
										{m.runtime_update_in_minute()}
									</MenuItem>
								</MenuContent>
							</Menu>
						</div>
					)}
				</PreferenceRow>
			</SettingsGroup>

			<ConfirmDialog
				open={cleanupOpen}
				onOpenChange={setCleanupOpen}
				title={m.settings_system_hygiene_confirm_title()}
				description={
					<div className="flex flex-col gap-3">
						<p>{m.settings_system_hygiene_confirm_desc()}</p>
						<div className="flex flex-col gap-1.5">
							<label htmlFor={scopeId} className="text-xs font-medium text-ink">
								{m.hygiene_scope_label()}
							</label>
							<Select
								value={cleanupScope}
								onValueChange={(value) => setCleanupScope(value as DataHygieneScope)}
							>
								<SelectTrigger id={scopeId} size="sm" className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">{m.hygiene_scope_all()}</SelectItem>
									<SelectItem value="memory">{m.hygiene_scope_memory()}</SelectItem>
									<SelectItem value="sticker">{m.hygiene_scope_sticker()}</SelectItem>
									<SelectItem value="runtime">{m.hygiene_scope_runtime()}</SelectItem>
								</SelectContent>
							</Select>
						</div>
						<div className="flex items-center justify-between gap-2">
							<span className="text-xs text-ink">{m.hygiene_dry_run()}</span>
							<Switch
								aria-label={m.hygiene_dry_run()}
								checked={cleanupDryRun}
								onCheckedChange={setCleanupDryRun}
							/>
						</div>
						{cleanupDryRun ? (
							<p className="text-xs text-muted-foreground">
								{m.settings_system_cleanup_dry_run_note()}
							</p>
						) : null}
					</div>
				}
				confirmLabel={
					cleanupDryRun
						? m.settings_system_cleanup_preview_btn()
						: m.settings_system_hygiene_confirm_btn()
				}
				onConfirm={async () => {
					if (cleanupDryRun) {
						await checkHygiene.mutateAsync();
						setCleanupOpen(false);
					} else {
						await runCleanup.mutateAsync({ scope: cleanupScope });
					}
				}}
			/>

			<ConfirmDialog
				open={pendingRestartMode !== null}
				onOpenChange={(open) => {
					if (!open) setPendingRestartMode(null);
				}}
				title={
					pendingRestartMode === "update"
						? m.runtime_update_in_minute()
						: m.runtime_restart_in_minute()
				}
				description={
					<>
						<span className="block">
							{pendingRestartMode === "update"
								? m.runtime_update_confirm_description()
								: m.runtime_restart_confirm_description()}
						</span>
						{tasksWarn === null ? null : (
							<span className="mt-2 block text-warning">{tasksWarn}</span>
						)}
					</>
				}
				confirmLabel={
					pendingRestartMode === "update"
						? m.runtime_update_in_minute()
						: m.runtime_restart_in_minute()
				}
				onConfirm={async () => {
					const mode = pendingRestartMode;
					if (mode === null) return;
					await scheduleRestart.mutateAsync({
						delaySeconds: 60,
						mode,
						reason: `${mode} requested from WebUI`,
					});
				}}
			/>
		</>
	);
}
