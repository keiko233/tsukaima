"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CheckCircle2, RefreshCw, TriangleAlert } from "lucide-react";
import { useState } from "react";
import {
	Button,
	ConfirmDialog,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	ErrorState,
	RunLedger,
	SettingsGroup,
	StatusBadge,
	Tag,
	type LedgerStep,
} from "@tsukaima/ui";
import { orpc, type UpgradeCheck, type UpgradeRecord } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import { runningTasksWarning, upgradeStatusKey } from "./system-format";

function shortCommit(commit: string): string {
	return commit.length > 12 ? commit.slice(0, 12) : commit;
}

function recordStatusLabel(status: UpgradeRecord["status"]): string {
	switch (status) {
		case "running":
			return m.upgrade_status_running();
		case "ready":
			return m.upgrade_status_ready();
		case "merging":
			return m.upgrade_status_merging();
		case "restarting":
			return m.upgrade_status_restarting();
		case "completed":
			return m.upgrade_status_completed();
		case "cancelled":
			return m.upgrade_status_cancelled();
		default:
			return m.upgrade_status_failed();
	}
}

function modeLabel(mode: UpgradeRecord["mode"]): string {
	switch (mode) {
		case "fast_forward":
			return m.upgrade_mode_fast_forward();
		case "image":
			return m.upgrade_mode_image();
		default:
			return m.upgrade_mode_workspace();
	}
}

export function upgradeReasonLabel(reason: string | undefined): string | undefined {
	switch (reason) {
		case "detached_head":
			return m.upgrade_reason_detached_head();
		case "fetch_failed":
			return m.upgrade_reason_fetch_failed();
		case "current_version_invalid":
			return m.upgrade_reason_current_version_invalid();
		case "image_repository_not_configured":
			return m.upgrade_reason_image_repository_not_configured();
		case "image_updater_not_running":
			return m.upgrade_reason_image_updater_not_running();
		case "no_release_tags":
			return m.upgrade_reason_no_release_tags();
		case "registry_unreachable":
			return m.upgrade_reason_registry_unreachable();
		case "invalid_branch":
			return m.upgrade_reason_invalid_branch();
		case "remote_not_configured":
			return m.upgrade_reason_remote_not_configured();
		case "upstream_branch_missing":
			return m.upgrade_reason_upstream_branch_missing();
		case "working_tree_dirty":
			return m.upgrade_reason_working_tree_dirty();
		default:
			return reason;
	}
}

function modeDescription(mode: UpgradeCheck["mode"]): string {
	if (mode === "fast_forward") return m.upgrade_fast_forward_description();
	if (mode === "image") return m.upgrade_image_description();
	return m.upgrade_workspace_description();
}

export function canStartUpgrade(
	check: UpgradeCheck | undefined,
	latest: UpgradeRecord | null | undefined,
	disconnected: boolean,
	starting: boolean,
): boolean {
	return (
		!disconnected &&
		check !== undefined &&
		check.canUpgrade &&
		!starting &&
		latest !== undefined &&
		(latest === null ||
			latest.status === "completed" ||
			latest.status === "failed" ||
			latest.status === "cancelled")
	);
}

export interface UpgradeCardViewProps {
	readonly check: UpgradeCheck | undefined;
	readonly latest: UpgradeRecord | null | undefined;
	readonly isError: boolean;
	readonly errorText?: string | undefined;
	readonly checking: boolean;
	readonly disconnected: boolean;
	readonly starting: boolean;
	readonly finalizing: boolean;
	readonly onCheck: () => void;
	readonly onRequestStart: () => void;
	readonly onRequestFinalize: () => void;
	readonly onOpenWorkspace: (sessionId: string) => void;
}

/** Single-card upgrade summary matching SettingsSystem.png (P-SE-36, P-SE-38, P-SE-52, P-SE-53). */
export function UpgradeCardView({
	check,
	latest,
	isError,
	errorText,
	checking,
	disconnected,
	starting,
	finalizing,
	onCheck,
	onRequestStart,
	onRequestFinalize,
	onOpenWorkspace,
}: UpgradeCardViewProps) {
	if (isError) {
		return (
			<div className="overflow-hidden rounded-xl border border-border bg-card">
				<ErrorState variant="row" title={errorText ?? m.upgrade_status_unavailable()} onRetry={onCheck} />
			</div>
		);
	}

	if (check === undefined) {
		return (
			<div className="rounded-xl border border-border bg-card px-5 py-4 text-sm text-muted-foreground">
				{m.loading()}
			</div>
		);
	}

	const showFinalize =
		latest !== null &&
		latest !== undefined &&
		latest.mode !== "image" &&
		(latest.status === "ready" || latest.status === "running");
	const canStart = canStartUpgrade(check, latest, disconnected, starting);
	const canFinalize = !disconnected && showFinalize && !finalizing;
	const hasUpdate = check.status === "available";
	const targetVersion = check.upstreamVersion ?? check.currentVersion;
	const commitTag =
		check.behind === 1
			? m.settings_system_commits_count_one({ count: "1" })
			: m.settings_system_commits_count_other({ count: String(check.behind) });

	return (
		<section
			aria-label={m.upgrade_title()}
			className="overflow-hidden rounded-xl border border-border bg-card"
		>
			{showFinalize ? (
				<div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
					<div className="flex min-w-0 flex-1 flex-col gap-1">
						<div className="flex flex-wrap items-center gap-2">
							<h2 className="text-base font-semibold text-ink">
								{latest.status === "ready"
									? m.settings_system_upgrade_ready_title()
									: m.settings_system_upgrade_running_title()}
							</h2>
							<StatusBadge
								state={upgradeStatusKey(latest.status)}
								label={recordStatusLabel(latest.status)}
							/>
						</div>
						<p className="font-mono text-xs text-muted-foreground tabular-nums">
							{latest.currentVersion} → {latest.targetVersion} · {modeLabel(latest.mode)}
						</p>
					</div>
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						{latest.mode === "workspace" && latest.workspaceSessionId !== null ? (
							<Button
								size="sm"
								variant="secondary"
								onClick={() => onOpenWorkspace(latest.workspaceSessionId ?? "")}
							>
								{m.upgrade_open_workspace()}
							</Button>
						) : null}
						<Button
							size="sm"
							variant="secondary"
							disabled={!canFinalize}
							loading={finalizing}
							leadingIcon={<CheckCircle2 aria-hidden="true" />}
							onClick={onRequestFinalize}
						>
							{m.upgrade_finalize()}
						</Button>
					</div>
				</div>
			) : hasUpdate ? (
				<div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
					<div className="flex min-w-0 flex-1 flex-col gap-1">
						<div className="flex flex-wrap items-center gap-2">
							<h2 className="text-base font-semibold text-ink">
								{m.settings_system_upgrade_new_version({ version: targetVersion })}
							</h2>
							{check.behind > 0 ? <Tag>{commitTag}</Tag> : null}
						</div>
						<p className="text-xs text-muted-foreground">{modeDescription(check.mode)}</p>
					</div>
					<Button
						size="sm"
						variant="primary"
						disabled={!canStart}
						loading={starting}
						onClick={onRequestStart}
					>
						{m.settings_system_upgrade_now()}
					</Button>
				</div>
			) : (
				<div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
						<StatusBadge
							state={check.status === "up_to_date" ? "ok" : "unknown"}
							label={
								check.status === "up_to_date"
									? m.settings_system_upgrade_up_to_date()
									: check.status === "diverged"
										? m.upgrade_status_diverged()
										: m.upgrade_status_unavailable()
							}
						/>
						<span className="text-xs text-muted-foreground">
							{check.status === "up_to_date"
								? m.settings_system_upgrade_up_to_date_hint({ version: check.currentVersion || "—" })
								: (upgradeReasonLabel(check.reason) ?? modeDescription(check.mode))}
						</span>
					</div>
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || checking}
						loading={checking}
						leadingIcon={<RefreshCw aria-hidden="true" className={checking ? "animate-spin" : undefined} />}
						onClick={onCheck}
					>
						{checking ? m.upgrade_checking() : m.upgrade_check()}
					</Button>
				</div>
			)}

			{check.dirty ? (
				<p className="flex items-start gap-1.5 border-t border-border bg-sunk px-5 py-2.5 text-xs text-warning">
					<TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
					<span>{m.upgrade_dirty_description()}</span>
				</p>
			) : null}

			{latest?.error ? (
				<p className="border-t border-border bg-sunk px-5 py-2.5 text-xs text-destructive">
					{latest.error}
				</p>
			) : null}
		</section>
	);
}

export function UpgradeCenter({ runningTaskCount = 0 }: { readonly runningTaskCount?: number } = {}) {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [pendingAction, setPendingAction] = useState<"start" | "finalize" | null>(null);
	const check = useQuery({
		...orpc.admin.upgrade.check.queryOptions(),
		staleTime: 15_000,
	});
	const status = useQuery({
		...orpc.admin.upgrade.status.queryOptions(),
		refetchInterval: (query) => {
			const value = query.state.data?.status;
			return value === "running" ||
				value === "ready" ||
				value === "merging" ||
				value === "restarting"
				? 5_000
				: false;
		},
	});
	const invalidate = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.upgrade.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.runtime.key() }),
		]);
	};
	const start = useMutation(
		orpc.admin.upgrade.start.mutationOptions({
			onError: (error) =>
				toast.error(m.upgrade_start_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				setPendingAction(null);
				toast.success(
					result.workspace === null ? m.upgrade_started() : m.upgrade_started_workspace(),
				);
				await invalidate();
				if (result.workspace !== null) {
					await navigate({
						params: { sessionId: result.workspace.sessionId },
						to: "/workspace/$sessionId",
					});
				}
			},
		}),
	);
	const finalize = useMutation(
		orpc.admin.upgrade.finalize.mutationOptions({
			onError: (error) =>
				toast.error(m.upgrade_finalize_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setPendingAction(null);
				toast.success(m.upgrade_finalized());
				await invalidate();
			},
		}),
	);

	const tasksWarn = runningTasksWarning(runningTaskCount);

	return (
		<>
			<UpgradeCardView
				check={check.data}
				latest={status.data}
				isError={check.isError}
				errorText={check.error?.message}
				checking={check.isFetching}
				disconnected={disconnected}
				starting={start.isPending}
				finalizing={finalize.isPending}
				onCheck={() => void check.refetch()}
				onRequestStart={() => setPendingAction("start")}
				onRequestFinalize={() => setPendingAction("finalize")}
				onOpenWorkspace={(sessionId) =>
					void navigate({ params: { sessionId }, to: "/workspace/$sessionId" })
				}
			/>

			<ConfirmDialog
				open={pendingAction !== null}
				onOpenChange={(open) => {
					if (!open) setPendingAction(null);
				}}
				title={
					pendingAction === "finalize"
						? m.upgrade_finalize()
						: m.settings_system_upgrade_now()
				}
				description={
					<>
						<span className="block">
							{pendingAction === "finalize"
								? m.upgrade_finalize_confirm()
								: m.upgrade_start_confirm()}
						</span>
						{tasksWarn === null ? null : (
							<span className="mt-2 block text-warning">{tasksWarn}</span>
						)}
					</>
				}
				confirmLabel={
					pendingAction === "finalize"
						? m.upgrade_finalize()
						: m.settings_system_upgrade_now()
				}
				onConfirm={async () => {
					if (pendingAction === "start") await start.mutateAsync({ autoFinalize: true });
					if (pendingAction === "finalize") await finalize.mutateAsync({});
				}}
			/>
		</>
	);
}

/** Recent upgrade history rendered with RunLedger (ST-12, SettingsSystem). */
export function UpgradeHistoryGroup() {
	const history = useQuery(orpc.admin.upgrade.history.queryOptions());
	const records = history.data ?? [];

	const steps: LedgerStep[] = records.map((record) => ({
		id: record.id,
		state: upgradeStatusKey(record.status),
		title: (
			<Disclosure>
				<DisclosureTrigger className="py-0 text-sm font-normal">
					<span>
						{record.currentVersion} → {record.targetVersion}
					</span>
					<span className="ms-2 text-xs text-muted-foreground">
						{recordStatusLabel(record.status)}
					</span>
				</DisclosureTrigger>
				<DisclosurePanel className="py-1.5 ps-5 font-mono text-xs text-muted-foreground">
					{`${modeLabel(record.mode)} · ${shortCommit(record.currentCommit)} → ${shortCommit(record.targetCommit)}`}
				</DisclosurePanel>
			</Disclosure>
		),
		meta: formatTimestamp(record.createdAt),
		...(record.error !== null ? { detail: record.error } : {}),
	}));

	return (
		<SettingsGroup title={m.settings_system_recent_updates()}>
			{history.isError ? (
				<ErrorState
					variant="row"
					title={history.error.message}
					onRetry={() => void history.refetch()}
				/>
			) : records.length === 0 ? (
				<p className="px-4 py-4 text-sm text-muted-foreground">{m.upgrade_history_empty()}</p>
			) : (
				<div className="p-4">
					<RunLedger label={m.settings_system_recent_updates()} steps={steps} density="standard" />
				</div>
			)}
		</SettingsGroup>
	);
}
