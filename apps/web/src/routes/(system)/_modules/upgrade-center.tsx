"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	ArrowDownToLine,
	ArrowUpFromLine,
	CheckCircle2,
	GitBranch,
	RefreshCw,
	TriangleAlert,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import {
	Button,
	ConfirmDialog,
	ErrorState,
	KeyValue,
	PreferenceRow,
	RunLedger,
	SettingsGroup,
	StatusBadge,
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

function statusLabel(status: UpgradeCheck["status"]): string {
	switch (status) {
		case "available":
			return m.upgrade_status_available();
		case "diverged":
			return m.upgrade_status_diverged();
		case "up_to_date":
			return m.upgrade_status_up_to_date();
		default:
			return m.upgrade_status_unavailable();
	}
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

function reasonLabel(reason: string | undefined): string | undefined {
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

function CheckSummary({ check }: { readonly check: UpgradeCheck }) {
	const items = [
		...(check.status === "up_to_date"
			? []
			: [
					{
						id: "status",
						label: m.request_status(),
						value: (
							<StatusBadge
								state={check.status === "available" ? "wait" : "unknown"}
								label={statusLabel(check.status)}
							/>
						),
					},
				]),
		{ id: "branch", label: m.upgrade_branch(), value: check.branch || "—", mono: true },
		{ id: "remote", label: m.upgrade_remote(), value: check.remote, mono: true },
		{
			id: "current",
			label: m.upgrade_current_version(),
			value: check.currentVersion || "—",
			mono: true,
		},
		{
			id: "target",
			label: m.upgrade_target_version(),
			value: check.upstreamVersion || "—",
			mono: true,
		},
		{
			id: "commit",
			label: m.upgrade_commit(),
			value: shortCommit(check.currentCommit) || "—",
			mono: true,
		},
		{
			id: "commits",
			label: m.upgrade_upstream_commits(),
			value: (
				<span className="inline-flex items-center gap-1.5">
					<ArrowUpFromLine className="size-3" /> {check.ahead}
					<ArrowDownToLine className="size-3" /> {check.behind}
				</span>
			),
			mono: true,
		},
	];
	return (
		<>
			<KeyValue className="border-t-0 px-4 py-1" items={items} />
			{check.reason === undefined ? null : (
				<p className="border-t border-border px-4 py-3 text-xs text-warning">
					{reasonLabel(check.reason)}
				</p>
			)}
		</>
	);
}

export function UpgradeCenter({
	fetchAction,
	runningTaskCount = 0,
}: {
	readonly fetchAction?: ReactNode;
	readonly runningTaskCount?: number;
} = {}) {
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
	const latest = status.data;
	const checking = check.isFetching && !check.isPending;
	const canStart =
		!disconnected &&
		check.data?.canUpgrade === true &&
		start.isPending === false &&
		latest !== undefined &&
		(latest === null ||
			latest.status === "completed" ||
			latest.status === "failed" ||
			latest.status === "cancelled");
	const canFinalize =
		!disconnected &&
		latest !== null &&
		latest !== undefined &&
		latest.mode !== "image" &&
		(latest.status === "ready" || latest.status === "running") &&
		finalize.isPending === false;
	const tasksWarn = runningTasksWarning(runningTaskCount);

	return (
		<div className="flex flex-col gap-3">
			<SettingsGroup title={m.upgrade_title()}>
				{check.isError ? (
					<ErrorState
						variant="row"
						title={check.error.message}
						onRetry={() => void check.refetch()}
					/>
				) : check.data === undefined ? (
					<p className="px-4 py-3 text-xs text-muted-foreground">{m.loading()}</p>
				) : (
					<CheckSummary check={check.data} />
				)}
				{check.data?.mode === "fast_forward" ? (
					<p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
						{m.upgrade_fast_forward_description()}
					</p>
				) : null}
				{check.data?.mode === "image" ? (
					<p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
						{m.upgrade_image_description()}
					</p>
				) : null}
				{check.data?.mode === "workspace" ? (
					<p className="flex items-start gap-1.5 border-t border-border px-4 py-2.5 text-xs text-warning">
						<TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
						{m.upgrade_workspace_description()}
					</p>
				) : null}
				{check.data?.dirty === true ? (
					<p className="flex items-start gap-1.5 border-t border-border px-4 py-2.5 text-xs text-warning">
						<TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
						{m.upgrade_dirty_description()}
					</p>
				) : null}
				{latest !== null && latest !== undefined && latest.mode === "workspace" && latest.workspaceSessionId !== null ? (
					<PreferenceRow label={m.upgrade_proposal_required()}>
						<Button
							size="sm"
							variant="secondary"
							onClick={() =>
								void navigate({
									params: { sessionId: latest.workspaceSessionId ?? "" },
									to: "/workspace/$sessionId",
								})
							}
						>
							{m.upgrade_open_workspace()}
						</Button>
					</PreferenceRow>
				) : null}
				{latest?.error ? (
					<p className="border-t border-border px-4 py-2.5 text-xs text-destructive">
						{latest.error}
					</p>
				) : null}
			</SettingsGroup>

			<div className="flex flex-wrap items-center gap-2">
				{fetchAction}
				<Button
					leadingIcon={<RefreshCw aria-hidden="true" className={checking ? "animate-spin" : undefined} />}
					size="sm"
					variant="secondary"
					disabled={check.isFetching}
					onClick={() => void check.refetch()}
				>
					{checking ? m.upgrade_checking() : m.upgrade_check()}
				</Button>
				<Button
					variant="primary"
					disabled={!canStart}
					leadingIcon={<GitBranch aria-hidden="true" />}
					size="sm"
					loading={start.isPending}
					onClick={() => setPendingAction("start")}
				>
					{m.upgrade_start()}
				</Button>
				<Button
					disabled={!canFinalize}
					leadingIcon={<CheckCircle2 aria-hidden="true" />}
					size="sm"
					variant="secondary"
					loading={finalize.isPending}
					onClick={() => setPendingAction("finalize")}
				>
					{m.upgrade_finalize()}
				</Button>
			</div>

			<ConfirmDialog
				open={pendingAction !== null}
				onOpenChange={(open) => {
					if (!open) setPendingAction(null);
				}}
				title={pendingAction === "finalize" ? m.upgrade_finalize() : m.upgrade_start()}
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
				confirmLabel={pendingAction === "finalize" ? m.upgrade_finalize() : m.upgrade_start()}
				onConfirm={async () => {
					if (pendingAction === "start") await start.mutateAsync({ autoFinalize: true });
					if (pendingAction === "finalize") await finalize.mutateAsync({});
				}}
			/>
		</div>
	);
}

/** Recent upgrade history rendered with RunLedger (ST-12, SettingsSystem). */
export function UpgradeHistoryGroup() {
	const history = useQuery(orpc.admin.upgrade.history.queryOptions());
	const records = history.data ?? [];

	const steps: LedgerStep[] = records.map((record) => ({
		id: record.id,
		state: upgradeStatusKey(record.status),
		title: `${record.currentVersion} → ${record.targetVersion}`,
		meta: formatTimestamp(record.createdAt),
		detail:
			record.error !== null
				? record.error
				: `${recordStatusLabel(record.status)} · ${modeLabel(record.mode)} · ${shortCommit(record.currentCommit)} → ${shortCommit(record.targetCommit)}`,
	}));

	return (
		<SettingsGroup title={m.upgrade_history()}>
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
					<RunLedger label={m.upgrade_history()} steps={steps} density="standard" />
				</div>
			)}
		</SettingsGroup>
	);
}
