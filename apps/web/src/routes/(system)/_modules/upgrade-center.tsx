"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowDownToLine,
	ArrowUpFromLine,
	CheckCircle2,
	GitBranch,
	RefreshCw,
	TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@tsukaima/ui/components/button";
import { ErrorState, KeyValue, PreferenceRow, SettingsGroup } from "@tsukaima/ui";
import { orpc, type UpgradeCheck, type UpgradeRecord } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { ConfirmDialog } from "../../_modules/ui/confirm-dialog";

function shortCommit(commit: string): string {
	return commit.length > 12 ? commit.slice(0, 12) : commit;
}

function recordTone(status: UpgradeRecord["status"]): string {
	switch (status) {
		case "completed":
			return "text-ink";
		case "failed":
			return "text-destructive";
		default:
			return "text-muted-foreground";
	}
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
	const mode = check.mode === "none" ? undefined : modeLabel(check.mode);
	const items = [
		...(check.status === "up_to_date"
			? []
			: [
					{
						id: "status",
						label: m.request_status(),
						value: (
							<span className={check.status === "available" ? undefined : "text-warning"}>
								{statusLabel(check.status)}
							</span>
						),
						...(mode === undefined ? {} : { title: mode }),
					},
				]),
		{ id: "branch", label: m.upgrade_branch(), value: check.branch || "—", mono: true },
		{ id: "remote", label: m.upgrade_remote(), value: check.remote, mono: true },
		{ id: "current", label: m.upgrade_current_version(), value: check.currentVersion || "—", mono: true },
		{ id: "target", label: m.upgrade_target_version(), value: check.upstreamVersion || "—", mono: true },
		{ id: "commit", label: m.upgrade_commit(), value: shortCommit(check.currentCommit) || "—", mono: true },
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
				<p className="px-4 py-3 text-xs text-warning">{reasonLabel(check.reason)}</p>
			)}
		</>
	);
}

export function UpgradeCenter({ fetchAction }: { fetchAction?: ReactNode } = {}) {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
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
	const history = useQuery(orpc.admin.upgrade.history.queryOptions());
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
		check.data?.canUpgrade === true &&
		start.isPending === false &&
		latest !== undefined &&
		(latest === null ||
			latest.status === "completed" ||
			latest.status === "failed" ||
			latest.status === "cancelled");
	const canFinalize =
		latest !== null &&
		latest !== undefined &&
		latest.mode !== "image" &&
		(latest.status === "ready" || latest.status === "running") &&
		finalize.isPending === false;

	return (
		<div className="flex flex-col gap-7">
			<div className="flex flex-col gap-3">
				<SettingsGroup title={m.upgrade_title()}>
					{check.isError ? (
						<div className="py-3">
							<ErrorState
								variant="row"
								title={check.error.message}
								onRetry={() => void check.refetch()}
							/>
						</div>
					) : check.data === undefined ? (
						<p className="py-3 text-xs text-muted-foreground">{m.loading()}</p>
					) : (
						<CheckSummary check={check.data} />
					)}
					{check.data?.mode === "fast_forward" ? (
						<p className="py-3 text-xs text-muted-foreground">
							{m.upgrade_fast_forward_description()}
						</p>
					) : null}
					{check.data?.mode === "image" ? (
						<p className="py-3 text-xs text-muted-foreground">{m.upgrade_image_description()}</p>
					) : null}
					{check.data?.mode === "workspace" ? (
						<p className="flex items-start gap-1.5 py-3 text-xs text-warning">
							<TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
							{m.upgrade_workspace_description()}
						</p>
					) : null}
					{check.data?.dirty === true ? (
						<p className="flex items-start gap-1.5 py-3 text-xs text-warning">
							<TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
							{m.upgrade_dirty_description()}
						</p>
					) : null}
				</SettingsGroup>
				<div className="flex flex-wrap items-center gap-2">
					{fetchAction}
					<Button leadingIcon={<RefreshCw className={checking ? "animate-spin" : undefined} />} size="sm" variant="secondary" disabled={check.isFetching} onClick={() => void check.refetch()}>
						{checking ? m.upgrade_checking() : m.upgrade_check()}
					</Button>
					<Button variant="primary" disabled={!canStart} leadingIcon={<GitBranch />} size="sm" loading={start.isPending} onClick={() => setPendingAction("start")}>
						{m.upgrade_start()}
					</Button>
					<Button disabled={!canFinalize} leadingIcon={<CheckCircle2 />} size="sm" variant="secondary" loading={finalize.isPending} onClick={() => setPendingAction("finalize")}>
						{m.upgrade_finalize()}
					</Button>
					<ConfirmDialog
						open={pendingAction !== null}
						onOpenChange={(open) => {
							if (!open) setPendingAction(null);
						}}
						title={pendingAction === "finalize" ? m.upgrade_finalize() : m.upgrade_start()}
						description={
							pendingAction === "finalize"
								? m.upgrade_finalize_confirm()
								: m.upgrade_start_confirm()
						}
						actionLabel={pendingAction === "finalize" ? m.upgrade_finalize() : m.upgrade_start()}
						loading={pendingAction === "finalize" ? finalize.isPending : start.isPending}
						onConfirm={() => {
							if (pendingAction === "start") start.mutate({ autoFinalize: true });
							if (pendingAction === "finalize") finalize.mutate({});
						}}
					/>
				</div>
			</div>

			<SettingsGroup title={m.upgrade_status()}>
				{latest === null || latest === undefined ? (
					<p className="py-3 text-xs text-muted-foreground">{m.upgrade_history_empty()}</p>
				) : (
					<>
						<KeyValue
							className="border-t-0 px-4 py-1"
							items={[
								{
									id: "version",
									label: (
										<span className={recordTone(latest.status)}>
											{recordStatusLabel(latest.status)}
										</span>
									),
									value: `${latest.currentVersion} → ${latest.targetVersion}`,
									mono: true,
									title: modeLabel(latest.mode),
								},
								{
									id: "commit",
									label: m.upgrade_commit(),
									value: `${shortCommit(latest.currentCommit)} → ${shortCommit(latest.targetCommit)}`,
									mono: true,
								},
							]}
						/>
						{latest.error === null ? null : (
							<p className="py-3 text-xs text-destructive">{latest.error}</p>
						)}
						{latest.mode === "workspace" && latest.workspaceSessionId !== null ? (
							<PreferenceRow
								className="text-sm text-ink"
								label={m.upgrade_proposal_required()}
							>
								<div className="flex justify-end">
									<Button size="sm" variant="secondary" onClick={() =>
											void navigate({
												params: { sessionId: latest.workspaceSessionId ?? "" },
												to: "/workspace/$sessionId",
											})
										}>
										{m.upgrade_open_workspace()}
									</Button>
								</div>
							</PreferenceRow>
						) : null}
					</>
				)}
			</SettingsGroup>

			<SettingsGroup title={m.upgrade_history()}>
				{history.data === undefined || history.data.length === 0 ? (
					<p className="py-3 text-xs text-muted-foreground">{m.upgrade_history_empty()}</p>
				) : (
					<div className="overflow-x-auto py-3">
						<table
							aria-label={m.upgrade_history()}
							className="w-full whitespace-nowrap text-start text-xs"
						>
							<thead className="border-b border-border text-muted-foreground">
								<tr>
									<th scope="col" className="py-2 pe-4 text-start font-medium">
										{m.request_status()}
									</th>
									<th scope="col" className="py-2 pe-4 text-start font-medium">
										{m.repository_version()}
									</th>
									<th scope="col" className="py-2 pe-4 text-start font-medium">
										{m.upgrade_commit()}
									</th>
									<th scope="col" className="py-2 pe-4 text-start font-medium">
										{m.upgrade_mode()}
									</th>
									<th scope="col" className="py-2 text-start font-medium">
										{m.upgrade_time()}
									</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-border">
								{history.data.map((record) => (
									<tr key={record.id}>
										<td className={`py-2 pe-4 ${recordTone(record.status)}`}>
											{recordStatusLabel(record.status)}
										</td>
										<td className="py-2 pe-4 font-mono tabular-nums">
											{record.currentVersion} → {record.targetVersion}
										</td>
										<td className="py-2 pe-4 font-mono tabular-nums">
											{shortCommit(record.currentCommit)} → {shortCommit(record.targetCommit)}
										</td>
										<td className="py-2 pe-4 text-muted-foreground">
											{modeLabel(record.mode)}
										</td>
										<td className="py-2 font-mono tabular-nums text-muted-foreground">
											{new Date(record.createdAt).toLocaleString()}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</SettingsGroup>
		</div>
	);
}
