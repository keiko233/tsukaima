import { ACTIVE_GOAL_STATUSES, type GoalEvent, type GoalRecord } from "@tsukaima/contracts";
import type { GoalRecoveryController } from "./goal-recovery-controller.ts";
import { cancelPendingGoalRecovery, recordFatalGoalRecovery } from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";

export interface GoalExternalFailureDeps {
	readonly emit: (goal: GoalRecord, event?: GoalEvent) => void;
	readonly notify: (goal: GoalRecord, event: GoalEvent) => Promise<void>;
	readonly recovery: GoalRecoveryController;
	readonly repo: GoalRepository;
	readonly runner: {
		abortInFlight(goalId: string, reason: string): void;
		cancelAutoRecovery(goalId: string): void;
	};
}

export interface ActionPolicyTerminalFailureInput {
	readonly executionId?: string | undefined;
	readonly payload?: Readonly<Record<string, unknown>> | undefined;
	readonly reason?: string | undefined;
	readonly status: "budget_exhausted" | "failed";
}

export function formatWatcherWakeupDetail(event: {
	readonly payload?: Readonly<Record<string, unknown>> | undefined;
	readonly targetId?: string | undefined;
}): string {
	const watcherId =
		typeof event.payload?.watcherId === "string" ? event.payload.watcherId : undefined;
	const detail = typeof event.payload?.detail === "string" ? event.payload.detail : undefined;
	const parts = [
		"watcher.triggered",
		...(watcherId === undefined ? [] : [`watcherId=${watcherId}`]),
		...(event.targetId === undefined ? [] : [`target=${event.targetId}`]),
	];
	return detail === undefined ? parts.join(" ") : `${parts.join(" ")}: ${detail}`;
}

export function formatActionFinishedWakeupDetail(
	event: {
		readonly executionId?: string | undefined;
		readonly reason?: string | undefined;
		readonly targetId?: string | undefined;
	},
	status: string,
): string {
	const parts = [
		"action_finished",
		`status=${status}`,
		...(event.executionId === undefined ? [] : [`executionId=${event.executionId}`]),
		...(event.targetId === undefined ? [] : [`target=${event.targetId}`]),
	];
	return event.reason === undefined ? parts.join(" ") : `${parts.join(" ")}: ${event.reason}`;
}

export async function handleActionPolicyTerminalFailure(
	deps: GoalExternalFailureDeps,
	goal: GoalRecord,
	input: ActionPolicyTerminalFailureInput,
): Promise<void> {
	const latest = deps.repo.get(goal.id);
	if (latest === null || !ACTIVE_GOAL_STATUSES.has(latest.status)) return;
	const recoveryEnabled = latest.stopPolicy.autoRecover?.enabled === true;
	const reason =
		input.status === "budget_exhausted"
			? (input.reason ?? "device_action_budget_exhausted")
			: (input.reason ?? "device_action_failed");
	deps.runner.cancelAutoRecovery(goal.id);

	if (input.status === "failed") {
		const sideEffectPending = latest.checkpoint.sideEffectPending === true;
		const failureReason = sideEffectPending
			? `unknown_action_outcome_after_error:${reason}`
			: reason;
		const checkpoint = sideEffectPending
			? {
					...latest.checkpoint,
					lastReason: failureReason,
					sideEffectPending: false,
					updatedAt: new Date().toISOString(),
				}
			: latest.checkpoint;
		const recoveryResult = await deps.recovery.handleFailure({
			checkpoint,
			...(sideEffectPending ? { classificationContext: { sideEffectUnknown: true } } : {}),
			clearActiveExecutionId: true,
			failureReason,
			goal: latest,
			reason: failureReason,
			usage: latest.usage,
		});
		if (recoveryResult.handled) return;
		const nextCheckpoint =
			recoveryResult.checkpoint ??
			(sideEffectPending ? checkpoint : cancelPendingGoalRecovery(latest.checkpoint));
		const updated = deps.repo.transition(
			latest.id,
			latest.version,
			{
				activeExecutionId: null,
				checkpoint: nextCheckpoint,
				failureReason,
				nextRunAt: null,
				status: "needs_attention",
			},
			{
				actorKind: "device",
				eventType: "needs_attention",
				payload: {
					executionId: input.executionId,
					reason: failureReason,
					status: input.status,
					...input.payload,
				},
			},
		);
		if (updated !== null) {
			deps.emit(updated.goal, updated.event);
			if (updated.event !== undefined) await deps.notify(updated.goal, updated.event);
		}
		return;
	}

	const checkpoint = recoveryEnabled
		? recordFatalGoalRecovery(latest.checkpoint, reason, Date.now())
		: cancelPendingGoalRecovery(latest.checkpoint);
	const updated = deps.repo.transition(
		latest.id,
		latest.version,
		{
			activeExecutionId: null,
			checkpoint,
			failureReason: reason,
			nextRunAt: null,
			status: "needs_attention",
		},
		{
			actorKind: "device",
			eventType: "budget_exhausted",
			payload: {
				executionId: input.executionId,
				reason,
				status: input.status,
				...input.payload,
			},
		},
	);
	if (updated !== null) {
		deps.emit(updated.goal, updated.event);
		if (updated.event !== undefined) await deps.notify(updated.goal, updated.event);
	}
}

export async function handleDeviceNodeDisconnect(
	deps: GoalExternalFailureDeps,
	goalId: string,
	input: {
		readonly payload?: Readonly<Record<string, unknown>> | undefined;
		readonly reason?: string | undefined;
	},
): Promise<void> {
	deps.runner.abortInFlight(goalId, "node_disconnected");
	const latest = deps.repo.get(goalId);
	if (latest === null || !ACTIVE_GOAL_STATUSES.has(latest.status)) return;
	const baseReason = input.reason ?? "device_node_disconnected";
	const sideEffectPending = latest.checkpoint.sideEffectPending === true;
	const reason = sideEffectPending
		? `unknown_action_outcome_after_error:${baseReason}`
		: baseReason;
	const checkpoint = sideEffectPending
		? {
				...latest.checkpoint,
				lastReason: reason,
				sideEffectPending: false,
				updatedAt: new Date().toISOString(),
			}
		: latest.checkpoint;
	const recoveryResult = await deps.recovery.handleFailure({
		checkpoint,
		classification: sideEffectPending ? "recoverable_unknown_inflight" : "recoverable_transient",
		clearActiveExecutionId: true,
		failureReason: reason,
		goal: latest,
		reason,
		usage: latest.usage,
	});
	if (recoveryResult.handled) return;
	const nextCheckpoint =
		recoveryResult.checkpoint ??
		(sideEffectPending ? checkpoint : cancelPendingGoalRecovery(latest.checkpoint));
	const updated = deps.repo.transition(
		latest.id,
		latest.version,
		{
			activeExecutionId: null,
			checkpoint: nextCheckpoint,
			failureReason: reason,
			nextRunAt: null,
			status: "needs_attention",
		},
		{
			actorKind: "device",
			eventType: "needs_attention",
			payload: { reason, ...input.payload },
		},
	);
	if (updated !== null) {
		deps.emit(updated.goal, updated.event);
		if (updated.event !== undefined) await deps.notify(updated.goal, updated.event);
	}
}
