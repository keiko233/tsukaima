"use client";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { DataHygieneState, ModelCatalogEntry } from "@tsukaima/contracts";
import { ErrorState, SettingsGroup, cn } from "@tsukaima/ui";
import type { ReactNode } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { formatAmount, formatDateMs } from "./data-hygiene-shared";
import { HygieneRunsSection } from "./data-hygiene-runs";
import { HygieneSettingsSection } from "./data-hygiene-settings";

function formatReason(reason: string): string {
	switch (reason) {
		case "memory_candidates":
			return m.hygiene_reason_memory_candidates();
		case "sticker_candidates":
			return m.hygiene_reason_sticker_candidates();
		case "embedding_backlog":
			return m.hygiene_reason_embedding_backlog();
		case "migration_outdated":
			return m.hygiene_reason_migration_outdated();
		default:
			return reason;
	}
}

function Stat({
	label,
	tone,
	value,
}: {
	label: string;
	tone?: "danger" | "warning" | undefined;
	value: ReactNode;
}) {
	return (
		<span className="text-muted-foreground">
			{label}{" "}
			<span
				className={cn(
					"font-mono tabular-nums",
					tone === "danger" ? "text-destructive" : tone === "warning" ? "text-warning" : "text-ink",
				)}
			>
				{value}
			</span>
		</span>
	);
}

function HygieneSummary({
	health,
	runtime,
}: {
	health: DataHygieneState["health"];
	runtime: DataHygieneState["runtime"];
}) {
	const unknown = m.hygiene_unknown();
	return (
		<div className="flex flex-col gap-2 px-4 py-3 text-xs">
			{health === null ? (
				<p className="text-sm text-muted-foreground">{m.hygiene_not_checked_title()}</p>
			) : health.healthy ? null : (
				<div className="flex flex-col gap-1">
					<p className="text-sm text-warning">{m.hygiene_needs_attention_title()}</p>
					<ul className="flex list-disc flex-col gap-0.5 ps-5 text-sm text-warning">
						{health.reasons.map((reason) => (
							<li key={reason}>{formatReason(reason)}</li>
						))}
					</ul>
				</div>
			)}
			<div className="flex flex-wrap gap-x-4 gap-y-1">
				<Stat
					label={m.hygiene_stat_memory_candidates()}
					tone={
						health !== null &&
						health.metrics.memoryCandidateCount >= health.thresholds.memoryCandidates
							? "warning"
							: undefined
					}
					value={health === null ? unknown : formatAmount(health.metrics.memoryCandidateCount)}
				/>
				<Stat
					label={m.hygiene_stat_embedding_pending()}
					tone={health !== null && health.metrics.embeddingPendingRows > 0 ? "warning" : undefined}
					value={health === null ? unknown : formatAmount(health.metrics.embeddingPendingRows)}
				/>
				<Stat
					label={m.hygiene_stat_sticker_candidates()}
					tone={
						health !== null &&
						health.metrics.stickerCandidateCount >= health.thresholds.stickerCandidates
							? "warning"
							: undefined
					}
					value={health === null ? unknown : formatAmount(health.metrics.stickerCandidateCount)}
				/>
				<Stat
					label={m.hygiene_stat_migration_current()}
					tone={health?.metrics.migrationCurrent === false ? "warning" : undefined}
					value={
						health === null
							? unknown
							: health.metrics.migrationCurrent
								? m.hygiene_current()
								: m.hygiene_outdated()
					}
				/>
				<Stat
					label={m.hygiene_stat_consecutive_failures()}
					tone={runtime.consecutiveFailures === 0 ? undefined : "danger"}
					value={formatAmount(runtime.consecutiveFailures)}
				/>
				<Stat
					label={m.hygiene_stat_zero_progress_streak()}
					tone={runtime.zeroProgressStreak === 0 ? undefined : "warning"}
					value={formatAmount(runtime.zeroProgressStreak)}
				/>
			</div>
			<div className="flex flex-wrap gap-x-4 gap-y-1">
				<Stat
					label={m.hygiene_stat_last_checked()}
					value={formatDateMs(runtime.lastCheckedAtMs, m.hygiene_never())}
				/>
				<Stat
					label={m.hygiene_stat_last_completed()}
					value={formatDateMs(runtime.lastCompletedAtMs, m.hygiene_never())}
				/>
				<Stat
					label={m.hygiene_stat_next_run()}
					value={formatDateMs(runtime.scheduleNextRunAtMs, m.hygiene_not_scheduled())}
				/>
				<Stat
					label={m.hygiene_stat_cooldown_until()}
					value={formatDateMs(runtime.cooldownUntilMs, m.hygiene_none())}
				/>
			</div>
			{runtime.lastSpawnedSessionId === null ? null : (
				<p className="text-muted-foreground">
					{m.hygiene_last_spawned()}
					{runtime.lastSpawnedAtMs === null ? null : (
						<span> · {formatDateMs(runtime.lastSpawnedAtMs, m.hygiene_never())}</span>
					)}
					<span> · </span>
					<Link
						className="text-accent-ink underline-offset-4 hover:underline"
						params={{ sessionId: runtime.lastSpawnedSessionId }}
						to="/workspace/$sessionId"
					>
						{m.hygiene_open_session()}
					</Link>
				</p>
			)}
		</div>
	);
}

export function DataHygieneCardView({
	availableModels = [],
	state,
}: {
	availableModels?: readonly ModelCatalogEntry[];
	state: DataHygieneState;
}) {
	return (
		<div className="flex flex-col gap-7">
			<SettingsGroup title={m.hygiene_title()}>
				<HygieneSummary health={state.health} runtime={state.runtime} />
			</SettingsGroup>
			<HygieneRunsSection initialDryRunDefault={state.settings.dryRunDefault} />
			<HygieneSettingsSection availableModels={availableModels} state={state} />
		</div>
	);
}

export function DataHygieneCard() {
	const state = useQuery(orpc.admin.hygiene.status.queryOptions());
	const settings = useQuery(orpc.admin.settings.get.queryOptions());
	if (state.isPending) {
		return <p className="py-6 text-sm text-muted-foreground">{m.hygiene_loading()}</p>;
	}
	if (state.isError) {
		return (
			<SettingsGroup title={m.hygiene_title()}>
				<ErrorState
					variant="row"
					title={state.error.message}
					onRetry={() => void state.refetch()}
				/>
			</SettingsGroup>
		);
	}
	return (
		<DataHygieneCardView
			availableModels={settings.data?.availableModels ?? []}
			state={state.data}
		/>
	);
}
