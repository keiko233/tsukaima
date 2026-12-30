import type { GoalCheckpoint, GoalEvent, GoalRecord, GoalUsage } from "@tsukaima/contracts";
import type { GoalStepOutcome } from "./goal-adapter.ts";
import type { GoalNotifier } from "./goal-notifier.ts";
import type { GoalRecoveryController } from "./goal-recovery-controller.ts";
import {
	cancelPendingGoalRecovery,
	clearGoalRecovery,
	recordFatalGoalRecovery,
	takeGoalRecoveryForReset,
} from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";

export interface GoalStepOutcomeDeps {
	readonly emitUpdate: (goal: GoalRecord, event?: GoalEvent) => void;
	readonly notifier: GoalNotifier;
	readonly now: () => number;
	readonly recovery: GoalRecoveryController;
	readonly repo: GoalRepository;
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
		// Notification delivery is best-effort and must not block the Goal worker.
	}
}

function resetRecoveryCheckpoint(
	latest: GoalRecord,
	outcomeCheckpoint: GoalCheckpoint | undefined,
) {
	const reset = takeGoalRecoveryForReset(outcomeCheckpoint ?? latest.checkpoint);
	return {
		checkpoint:
			outcomeCheckpoint === undefined && reset.recovery === undefined
				? undefined
				: reset.checkpoint,
		recovery: reset.recovery,
	};
}

export async function applyGoalStepOutcome(
	deps: GoalStepOutcomeDeps,
	latest: GoalRecord,
	outcome: GoalStepOutcome,
	nextUsage: GoalUsage,
	options?: { readonly hasPendingWakeup?: boolean | undefined },
): Promise<void> {
	const nowIso = new Date(deps.now()).toISOString();
	const hasPendingWakeup = options?.hasPendingWakeup === true;

	if (outcome.kind === "complete") {
		const reset = resetRecoveryCheckpoint(latest, outcome.checkpoint);
		const done = deps.repo.transition(
			latest.id,
			latest.version,
			{
				activeExecutionId: null,
				...(reset.checkpoint === undefined ? {} : { checkpoint: reset.checkpoint }),
				...(reset.recovery === undefined ? {} : { failureReason: null }),
				lastHeartbeatAt: nowIso,
				stage: "completed",
				status: "completed",
				summary: outcome.summary,
				usage: nextUsage,
			},
			{ eventType: "completed", payload: { summary: outcome.summary } },
		);
		if (done !== null) {
			deps.emitUpdate(done.goal, done.event);
			if (reset.recovery !== undefined) {
				deps.recovery.recordReset(done.goal, reset.recovery);
			}
			await notifyBestEffort(deps.notifier, done.goal, done.event);
		}
		return;
	}

	if (outcome.kind === "needs_attention") {
		const recoveryResult = await deps.recovery.handleFailure({
			checkpoint: outcome.checkpoint ?? latest.checkpoint,
			failureReason: outcome.reason,
			goal: latest,
			reason: outcome.reason,
			usage: nextUsage,
		});
		if (recoveryResult.handled) return;
		const checkpoint = recoveryResult.checkpoint ?? outcome.checkpoint;
		const attn = deps.repo.transition(
			latest.id,
			latest.version,
			{
				...(checkpoint === undefined ? {} : { checkpoint }),
				failureReason: outcome.reason,
				lastHeartbeatAt: nowIso,
				nextRunAt: null,
				status: "needs_attention",
				usage: nextUsage,
			},
			{ eventType: "needs_attention", payload: { reason: outcome.reason } },
		);
		if (attn !== null) {
			deps.emitUpdate(attn.goal, attn.event);
			await notifyBestEffort(deps.notifier, attn.goal, attn.event);
		}
		return;
	}

	if (outcome.kind === "pause") {
		const baseCheckpoint = outcome.checkpoint ?? latest.checkpoint;
		const checkpoint =
			latest.stopPolicy.autoRecover?.enabled === true
				? recordFatalGoalRecovery(baseCheckpoint, outcome.reason, deps.now())
				: cancelPendingGoalRecovery(baseCheckpoint);
		const paused = deps.repo.transition(
			latest.id,
			latest.version,
			{
				checkpoint,
				lastHeartbeatAt: nowIso,
				nextRunAt: null,
				status: "paused",
				usage: nextUsage,
			},
			{ eventType: "pause_requested", payload: { reason: outcome.reason } },
		);
		if (paused !== null) deps.emitUpdate(paused.goal, paused.event);
		return;
	}

	if (outcome.kind === "fail") {
		const failed = deps.repo.transition(
			latest.id,
			latest.version,
			{
				activeExecutionId: null,
				checkpoint: clearGoalRecovery(outcome.checkpoint ?? latest.checkpoint),
				failureReason: outcome.reason,
				lastHeartbeatAt: nowIso,
				nextRunAt: null,
				status: "failed",
				usage: nextUsage,
			},
			{ eventType: "failed", payload: { reason: outcome.reason } },
		);
		if (failed !== null) {
			deps.emitUpdate(failed.goal, failed.event);
			await notifyBestEffort(deps.notifier, failed.goal, failed.event);
		}
		return;
	}

	if (outcome.kind === "wait") {
		const reset = resetRecoveryCheckpoint(latest, outcome.checkpoint);
		// If a watcher or steer arrived while this step was running, park only briefly (nextRunAt=now)
		// so the wakeup is never lost and survives restart recovery.
		const effectiveDelayMs = hasPendingWakeup ? 0 : outcome.nextRunAfterMs;
		const nextRunAt =
			effectiveDelayMs === undefined ? null : new Date(deps.now() + effectiveDelayMs).toISOString();
		const waiting = deps.repo.transition(
			latest.id,
			latest.version,
			{
				...(outcome.activeExecutionId === undefined
					? {}
					: { activeExecutionId: outcome.activeExecutionId }),
				...(reset.checkpoint === undefined ? {} : { checkpoint: reset.checkpoint }),
				...(reset.recovery === undefined ? {} : { failureReason: null }),
				lastHeartbeatAt: nowIso,
				nextRunAt,
				stage: outcome.stage ?? "waiting",
				status: "waiting",
				usage: nextUsage,
			},
			{
				eventType: "waiting",
				payload: {
					...(hasPendingWakeup ? { immediateWakeup: true } : {}),
					nextRunAt,
					reason: outcome.reason,
				},
			},
		);
		if (waiting !== null) {
			deps.emitUpdate(waiting.goal, waiting.event);
			if (reset.recovery !== undefined) {
				deps.recovery.recordReset(waiting.goal, reset.recovery);
			}
			deps.scheduleIdleAware(waiting.goal, effectiveDelayMs);
		}
		return;
	}

	const delayMs = hasPendingWakeup ? 0 : (outcome.nextRunAfterMs ?? 250);
	const nextRunAt = new Date(deps.now() + delayMs).toISOString();
	const reset = resetRecoveryCheckpoint(latest, outcome.checkpoint);
	const continued = deps.repo.transition(
		latest.id,
		latest.version,
		{
			...(outcome.activeExecutionId === undefined
				? {}
				: { activeExecutionId: outcome.activeExecutionId }),
			...(reset.checkpoint === undefined ? {} : { checkpoint: reset.checkpoint }),
			...(reset.recovery === undefined ? {} : { failureReason: null }),
			lastHeartbeatAt: nowIso,
			nextRunAt,
			stage: outcome.stage ?? latest.stage,
			status: "waiting",
			...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
			usage: nextUsage,
		},
		{
			eventType: "progress",
			payload: { stage: outcome.stage ?? latest.stage, summary: outcome.summary },
		},
	);
	if (continued !== null) {
		deps.emitUpdate(continued.goal, continued.event);
		if (reset.recovery !== undefined) {
			deps.recovery.recordReset(continued.goal, reset.recovery);
		}
		deps.scheduleIdleAware(continued.goal, delayMs);
	}
}

export async function applyGoalStepError(
	deps: GoalStepOutcomeDeps,
	latest: GoalRecord,
	input: {
		readonly error: unknown;
		readonly onStepError?: ((goalId: string, reason: string) => void) | undefined;
		readonly stepStartMs: number;
		readonly timedOut: boolean;
		readonly timeoutReason: string;
		readonly toolCalls: number;
		readonly turnStarted: boolean;
	},
): Promise<{ readonly clearWakeups: boolean }> {
	const errorReason = input.timedOut
		? input.timeoutReason
		: input.error instanceof Error
			? input.error.message
			: String(input.error);
	const failures = latest.usage.consecutiveFailures + 1;
	const exceeded = failures >= latest.budget.maxConsecutiveFailures;
	const unknownSideEffect = latest.checkpoint.sideEffectPending;
	const reason = unknownSideEffect
		? `unknown_action_outcome_after_error:${errorReason}`
		: errorReason;
	const autoRecoverEnabled = latest.stopPolicy.autoRecover?.enabled === true;
	const requiresAttention = exceeded || unknownSideEffect;
	const nowMs = deps.now();
	const nowIso = new Date(nowMs).toISOString();
	const failureUsage: GoalUsage = {
		...latest.usage,
		consecutiveFailures: failures,
		modelTurns: latest.usage.modelTurns + (input.turnStarted ? 1 : 0),
		toolCalls: latest.usage.toolCalls + input.toolCalls,
		wallTimeMs: latest.usage.wallTimeMs + (nowMs - input.stepStartMs),
	};
	const failureCheckpoint: GoalCheckpoint = unknownSideEffect
		? {
				...latest.checkpoint,
				lastReason: reason,
				sideEffectPending: false,
				updatedAt: nowIso,
			}
		: latest.checkpoint;
	input.onStepError?.(latest.id, reason);
	const failureEventPayload = {
		consecutiveFailures: failures,
		error: reason,
		...(input.timedOut ? { ranMs: nowMs - input.stepStartMs, toolCalls: input.toolCalls } : {}),
	};

	if (autoRecoverEnabled) {
		const recoveryResult = await deps.recovery.handleFailure({
			checkpoint: failureCheckpoint,
			classificationContext: {
				consecutiveFailuresExhausted: exceeded,
				sideEffectUnknown: unknownSideEffect,
			},
			failureReason: reason,
			goal: latest,
			reason,
			usage: failureUsage,
		});
		if (recoveryResult.handled) return { clearWakeups: true };
		const checkpoint = recoveryResult.checkpoint ?? failureCheckpoint;
		const updated = deps.repo.transition(
			latest.id,
			latest.version,
			{
				checkpoint,
				failureReason: reason,
				lastHeartbeatAt: nowIso,
				nextRunAt: null,
				status: "needs_attention",
				usage: failureUsage,
			},
			{ eventType: "needs_attention", payload: failureEventPayload },
		);
		if (updated !== null) {
			deps.emitUpdate(updated.goal, updated.event);
			await notifyBestEffort(deps.notifier, updated.goal, updated.event);
		}
		return { clearWakeups: true };
	}

	if (requiresAttention) {
		const updated = deps.repo.transition(
			latest.id,
			latest.version,
			{
				checkpoint: failureCheckpoint,
				failureReason: reason,
				lastHeartbeatAt: nowIso,
				nextRunAt: null,
				status: "needs_attention",
				usage: failureUsage,
			},
			{ eventType: "needs_attention", payload: failureEventPayload },
		);
		if (updated !== null) {
			deps.emitUpdate(updated.goal, updated.event);
			await notifyBestEffort(deps.notifier, updated.goal, updated.event);
		}
		return { clearWakeups: true };
	}

	const retryDelayMs = Math.min(5_000, failures * 500);
	const nextRunAt = new Date(nowMs + retryDelayMs).toISOString();
	const updated = deps.repo.transition(
		latest.id,
		latest.version,
		{
			checkpoint: failureCheckpoint,
			failureReason: reason,
			lastHeartbeatAt: nowIso,
			nextRunAt,
			status: "waiting",
			usage: failureUsage,
		},
		{ eventType: "progress", payload: failureEventPayload },
	);
	if (updated !== null) {
		deps.emitUpdate(updated.goal, updated.event);
		deps.scheduleIdleAware(updated.goal, retryDelayMs);
	}
	return { clearWakeups: false };
}
