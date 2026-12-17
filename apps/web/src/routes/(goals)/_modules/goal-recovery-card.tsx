import type { GoalRecord, GoalRecoveryClass } from "@tsukaima/contracts";
import { RefreshCw } from "lucide-react";
import { m } from "@/paraglide/messages";

function classificationLabel(classification: GoalRecoveryClass | undefined): string {
	switch (classification) {
		case "recoverable_transient":
			return m.goals_recovery_class_transient();
		case "recoverable_unknown_inflight":
			return m.goals_recovery_class_unknown_inflight();
		case "fatal":
			return m.goals_recovery_class_fatal();
		default:
			return m.goals_recovery_class_none();
	}
}

function nextRetryLabel(goal: GoalRecord): string {
	const recovery = goal.checkpoint.recovery;
	if (recovery?.pending !== true) return m.goals_recovery_not_scheduled();
	const targetMs =
		recovery.nextResumeAtMs ??
		(goal.nextRunAt === null ? undefined : Date.parse(goal.nextRunAt));
	if (targetMs === undefined || !Number.isFinite(targetMs)) {
		return m.goals_recovery_not_scheduled();
	}
	return m.goals_recovery_retry_at({ time: new Date(targetMs).toLocaleString() });
}

export function GoalRecoveryCard({ goal }: { readonly goal: GoalRecord }) {
	const policy = goal.stopPolicy.autoRecover;
	const recovery = goal.checkpoint.recovery;
	if (policy?.enabled !== true && recovery === undefined) return null;

	const enabled = policy?.enabled === true;
	const maxAttempts = policy?.maxAttempts ?? 5;
	const attempts = recovery?.attempts ?? 0;
	const reason = recovery?.lastReason ?? goal.failureReason;

	return (
		<section className="rounded-lg border border-border bg-card p-3.5 text-xs">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-1.5 font-medium">
					<RefreshCw className="size-3.5 text-primary" />
					{m.goals_recovery_heading()}
				</div>
				<span
					className={
						enabled
							? "rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300"
							: "rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
					}
				>
					{enabled ? m.goals_recovery_enabled() : m.goals_recovery_disabled()}
				</span>
			</div>
			<div className="mt-2.5 grid gap-x-4 gap-y-1.5 sm:grid-cols-3">
				<div>
					<div className="text-[10px] uppercase tracking-wide text-muted-foreground">
						{m.goals_recovery_attempts()}
					</div>
					<div className="font-mono text-[11px]">
						{m.goals_recovery_attempts_value({
							attempts: String(attempts),
							max: String(maxAttempts),
						})}
					</div>
				</div>
				<div>
					<div className="text-[10px] uppercase tracking-wide text-muted-foreground">
						{m.goals_recovery_next_retry()}
					</div>
					<div className="font-mono text-[11px]">{nextRetryLabel(goal)}</div>
				</div>
				<div>
					<div className="text-[10px] uppercase tracking-wide text-muted-foreground">
						{m.goals_recovery_classification()}
					</div>
					<div className="text-[11px]">
						{classificationLabel(recovery?.lastClassification)}
					</div>
				</div>
			</div>
			{reason ? (
				<div className="mt-2.5 border-t border-border/60 pt-2">
					<div className="text-[10px] uppercase tracking-wide text-muted-foreground">
						{m.goals_recovery_reason()}
					</div>
					<code className="mt-0.5 block break-words font-mono text-[11px] text-muted-foreground">
						{reason}
					</code>
				</div>
			) : null}
		</section>
	);
}
