import type { GoalRecord, GoalRecoveryClass } from "@tsukaima/contracts";
import { KeyValue, StatusBadge } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";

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
	return m.goals_recovery_retry_at({ time: formatDateTime(new Date(targetMs).toISOString()) });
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
		<section className="space-y-2 border-t border-border pt-4">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-sm font-semibold text-ink">{m.goals_recovery_heading()}</h3>
				<StatusBadge
					state={enabled ? "on" : "pause"}
					label={enabled ? m.goals_recovery_enabled() : m.goals_recovery_disabled()}
				/>
			</div>
			<KeyValue
				items={[
					{
						id: "attempts",
						label: m.goals_recovery_attempts(),
						value: m.goals_recovery_attempts_value({
							attempts: String(attempts),
							max: String(maxAttempts),
						}),
					},
					{
						id: "nextRetry",
						label: m.goals_recovery_next_retry(),
						value: nextRetryLabel(goal),
					},
					{
						id: "classification",
						label: m.goals_recovery_classification(),
						value: classificationLabel(recovery?.lastClassification),
					},
					...(reason
						? [
								{
									id: "reason",
									label: m.goals_recovery_reason(),
									value: reason,
									mono: true,
								},
							]
						: []),
				]}
			/>
		</section>
	);
}
