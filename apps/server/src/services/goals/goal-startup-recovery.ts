import type { GoalEvent, GoalRecord } from "@tsukaima/contracts";
import type { GoalNotifier } from "./goal-notifier.ts";
import type { GoalRecoveryController } from "./goal-recovery-controller.ts";
import { clearGoalRecovery } from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";

const DEFAULT_SETTLED_LOG_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface GoalStartupRecoveryDeps {
	readonly emitUpdate: (goal: GoalRecord, event?: GoalEvent) => void;
	readonly notifier: GoalNotifier;
	readonly now?: (() => number) | undefined;
	readonly onRecover?: ((goal: GoalRecord) => Promise<void> | void) | undefined;
	readonly onSettled?: ((goal: GoalRecord) => Promise<void> | void) | undefined;
	readonly recovery: GoalRecoveryController;
	readonly repo: GoalRepository;
	readonly schedule: (goalId: string, delayMs?: number) => void;
	readonly scheduleIdleAware: (goal: GoalRecord, delayMs?: number) => void;
}

async function notifyBestEffort(
	notifier: GoalNotifier,
	goal: GoalRecord,
	event: GoalEvent | undefined,
): Promise<void> {
	if (event === undefined) return;
	try {
		await notifier.maybeNotify(goal, event);
	} catch {
		// Notification delivery is best-effort and must not block startup recovery.
	}
}

export async function recoverGoalsOnStartup(
	deps: GoalStartupRecoveryDeps,
): Promise<readonly GoalRecord[]> {
	const now = deps.now ?? Date.now;
	const recoverable = deps.repo.listRecoverable();
	const results: GoalRecord[] = [];
	for (const goal of recoverable) {
		await deps.onRecover?.(goal);
		if (goal.status === "cancelling") {
			const cancelled = deps.repo.transition(
				goal.id,
				goal.version,
				{
					activeExecutionId: null,
					checkpoint: clearGoalRecovery(goal.checkpoint),
					status: "cancelled",
				},
				{ eventType: "cancelled", payload: { reason: "recovered_cancelling" } },
			);
			if (cancelled !== null) {
				results.push(cancelled.goal);
				deps.emitUpdate(cancelled.goal, cancelled.event);
			}
			continue;
		}
		if (goal.status === "running") {
			const nowMs = now();
			const nowIso = new Date(nowMs).toISOString();
			if (goal.checkpoint.sideEffectPending) {
				const reason = "unknown_action_outcome_after_restart";
				const checkpoint = {
					...goal.checkpoint,
					lastReason: reason,
					sideEffectPending: false,
					updatedAt: nowIso,
				};
				const recovered = await deps.recovery.handleFailure({
					checkpoint,
					classification: "recoverable_unknown_inflight",
					clearActiveExecutionId: true,
					failureReason: reason,
					goal,
					reason,
				});
				if (recovered.handled) {
					if (recovered.goal !== undefined) results.push(recovered.goal);
					continue;
				}
				const attention = deps.repo.transition(
					goal.id,
					goal.version,
					{
						activeExecutionId: null,
						checkpoint: recovered.checkpoint ?? checkpoint,
						failureReason: reason,
						status: "needs_attention",
					},
					{
						eventType: "needs_attention",
						idempotencyKey: `recover-unknown:${goal.id}:v${goal.version}`,
						payload: { reason },
					},
				);
				if (attention !== null) {
					results.push(attention.goal);
					deps.emitUpdate(attention.goal, attention.event);
					await notifyBestEffort(deps.notifier, attention.goal, attention.event);
				}
				continue;
			}
			if (
				goal.stopPolicy.autoRecover?.enabled === true &&
				goal.checkpoint.recovery !== undefined &&
				goal.checkpoint.recovery.lastClassification !== "fatal"
			) {
				const unknownInflight =
					goal.checkpoint.recovery.lastClassification === "recoverable_unknown_inflight";
				const reason = unknownInflight
					? "unknown_action_outcome_after_restart"
					: "auto_recovery_interrupted_by_restart";
				const recovered = await deps.recovery.handleFailure({
					checkpoint: {
						...goal.checkpoint,
						lastReason: reason,
						sideEffectPending: false,
						updatedAt: nowIso,
					},
					classification: unknownInflight
						? "recoverable_unknown_inflight"
						: "recoverable_transient",
					clearActiveExecutionId: true,
					goal,
					reason,
				});
				if (recovered.handled) {
					if (recovered.goal !== undefined) results.push(recovered.goal);
					continue;
				}
			}
			const paused = deps.repo.transition(
				goal.id,
				goal.version,
				{
					activeExecutionId: null,
					checkpoint: {
						...goal.checkpoint,
						lastReason: "recovered_paused_after_restart",
						updatedAt: nowIso,
					},
					status: "paused",
				},
				{
					eventType: "pause_requested",
					idempotencyKey: `recover-pause:${goal.id}:v${goal.version}`,
					payload: { reason: "recovered_paused_after_restart" },
				},
			);
			if (paused !== null) {
				results.push(paused.goal);
				deps.emitUpdate(paused.goal, paused.event);
			}
			continue;
		}
		if (goal.status === "waiting") {
			results.push(goal);
			const pendingRecovery =
				goal.stopPolicy.autoRecover?.enabled === true && goal.checkpoint.recovery?.pending === true;
			const nextResumeAtMs = pendingRecovery ? goal.checkpoint.recovery?.nextResumeAtMs : undefined;
			const nextRunAtMs = goal.nextRunAt === null ? undefined : Date.parse(goal.nextRunAt);
			const parsedNextRunAtMs =
				nextRunAtMs !== undefined && Number.isFinite(nextRunAtMs) ? nextRunAtMs : undefined;
			if (pendingRecovery) {
				const validatedNextResumeAtMs =
					nextResumeAtMs !== undefined && Number.isFinite(nextResumeAtMs)
						? nextResumeAtMs
						: undefined;
				const targetMs = validatedNextResumeAtMs ?? parsedNextRunAtMs;
				if (targetMs === undefined) {
					deps.schedule(goal.id, 0);
				} else {
					deps.schedule(goal.id, Math.max(0, targetMs - now()));
				}
				continue;
			}
			const delay =
				parsedNextRunAtMs === undefined ? undefined : Math.max(0, parsedNextRunAtMs - now());
			deps.scheduleIdleAware(goal, delay);
			continue;
		}
		if (goal.status === "pending") {
			results.push(goal);
			deps.schedule(goal.id, 10);
		}
	}
	if (deps.onSettled !== undefined) {
		const settledSinceIso = new Date(now() - DEFAULT_SETTLED_LOG_WINDOW_MS).toISOString();
		for (const goal of deps.repo.listRecentSettled(settledSinceIso)) {
			try {
				await deps.onSettled(goal);
			} catch {
				// The fallback log is best-effort and must never fail startup recovery.
			}
		}
	}
	return results;
}
