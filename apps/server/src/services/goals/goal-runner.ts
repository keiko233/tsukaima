import type { GoalEvent, GoalRecord } from "@tsukaima/contracts";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";
import type { GoalAdapterRegistry, GoalTurnImage } from "./goal-adapter.ts";
import { verifyGoalCapabilities } from "./goal-authorization.ts";
import type { GoalNotifier } from "./goal-notifier.ts";
import type { GoalRepository } from "./goal-repository.ts";
import { evaluateGoalBudget } from "./goal-state-machine.ts";
import { createGoalStepWatchdog, type GoalToolActivitySubscriber } from "./goal-step-watchdog.ts";

export interface GoalModelTurnPort {
	runGoalTurn(input: {
		readonly goal: GoalRecord;
		readonly images?: readonly GoalTurnImage[] | undefined;
		readonly prompt: string;
		readonly signal: AbortSignal;
	}): Promise<{ readonly text: string }>;
}

const DEFAULT_STEP_TIMEOUT_MS = 180_000;
const DEFAULT_STEP_MAX_MS = 600_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

export interface GoalRunnerOptions {
	readonly adapters: GoalAdapterRegistry;
	readonly activeCapabilities?: (() => ReadonlySet<string>) | undefined;
	readonly heartbeatIntervalMs?: number | undefined;
	readonly modelPort: GoalModelTurnPort;
	readonly notifier: GoalNotifier;
	readonly onGoalUpdated?: ((goal: GoalRecord, event?: GoalEvent) => void) | undefined;
	readonly onStepError?: ((goalId: string, reason: string) => void) | undefined;
	readonly repo: GoalRepository;
	readonly stepMaxMs?: number | undefined;
	readonly stepTimeoutMs?: number | undefined;
	readonly subscribeToolActivity?: GoalToolActivitySubscriber | undefined;
}

/**
 * Independent, non-blocking per-Goal worker.
 * - Never acquires parent chat locks.
 * - Serializes execution per goalId via its own mutex map.
 * - Executes bounded steps and parks on timers or external watcher events.
 */
export class GoalRunner {
	private readonly activeCapabilities: (() => ReadonlySet<string>) | undefined;
	private readonly adapters: GoalAdapterRegistry;
	private readonly controllers = new Map<string, AbortController>();
	private readonly goalLocks = new Map<string, Promise<void>>();
	private readonly heartbeatIntervalMs: number;
	private readonly modelPort: GoalModelTurnPort;
	private readonly notifier: GoalNotifier;
	private readonly onGoalUpdated: GoalRunnerOptions["onGoalUpdated"];
	private readonly onStepError: GoalRunnerOptions["onStepError"];
	private readonly pendingMessages = new Map<string, string[]>();
	private readonly repo: GoalRepository;
	private shuttingDown = false;
	private readonly stepMaxMs: number;
	private readonly stepTimeoutMs: number;
	private readonly subscribeToolActivity: GoalRunnerOptions["subscribeToolActivity"];
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(options: GoalRunnerOptions) {
		this.adapters = options.adapters;
		this.activeCapabilities = options.activeCapabilities;
		this.heartbeatIntervalMs = Math.max(
			1,
			options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
		);
		this.modelPort = options.modelPort;
		this.notifier = options.notifier;
		this.onGoalUpdated = options.onGoalUpdated;
		this.onStepError = options.onStepError;
		this.repo = options.repo;
		this.stepTimeoutMs = Math.max(1, options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS);
		this.stepMaxMs = Math.max(this.stepTimeoutMs, options.stepMaxMs ?? DEFAULT_STEP_MAX_MS);
		this.subscribeToolActivity = options.subscribeToolActivity;
	}

	enqueueMessage(goalId: string, message: string): void {
		const queue = this.pendingMessages.get(goalId) ?? [];
		queue.push(message);
		this.pendingMessages.set(goalId, queue);
	}

	schedule(goalId: string, delayMs = 0): void {
		if (this.shuttingDown) return;
		this.clearTimer(goalId);
		const timer = setTimeout(
			() => {
				this.timers.delete(goalId);
				void this.runBoundedStep(goalId);
			},
			Math.max(0, delayMs),
		);
		this.timers.set(goalId, timer);
	}

	abortInFlight(goalId: string, reason: string): void {
		this.clearTimer(goalId);
		const controller = this.controllers.get(goalId);
		if (controller !== undefined && !controller.signal.aborted) {
			controller.abort(new Error(reason));
		}
	}

	async recoverOnStartup(
		onRecover?: ((goal: GoalRecord) => Promise<void> | void) | undefined,
	): Promise<readonly GoalRecord[]> {
		this.shuttingDown = false;
		const recoverable = this.repo.listRecoverable();
		const results: GoalRecord[] = [];
		for (const goal of recoverable) {
			await onRecover?.(goal);
			if (goal.status === "cancelling") {
				const cancelled = this.repo.transition(
					goal.id,
					goal.version,
					{ activeExecutionId: null, status: "cancelled" },
					{ eventType: "cancelled", payload: { reason: "recovered_cancelling" } },
				);
				if (cancelled !== null) {
					results.push(cancelled.goal);
					this.emitUpdate(cancelled.goal, cancelled.event);
				}
				continue;
			}
			if (goal.status === "running") {
				// Never auto-replay a mutating action whose outcome was unknown before crash.
				if (goal.checkpoint.sideEffectPending) {
					const attention = this.repo.transition(
						goal.id,
						goal.version,
						{
							activeExecutionId: null,
							checkpoint: {
								...goal.checkpoint,
								lastReason: "unknown_action_outcome_after_restart",
								sideEffectPending: false,
								updatedAt: new Date().toISOString(),
							},
							failureReason: "unknown_action_outcome_after_restart",
							status: "needs_attention",
						},
						{
							eventType: "needs_attention",
							idempotencyKey: `recover-unknown:${goal.id}:v${goal.version}`,
							payload: { reason: "unknown_action_outcome_after_restart" },
						},
					);
					if (attention !== null) {
						results.push(attention.goal);
						this.emitUpdate(attention.goal, attention.event);
						if (attention.event !== undefined) {
							await this.notify(attention.goal, attention.event);
						}
					}
					continue;
				}
				const paused = this.repo.transition(
					goal.id,
					goal.version,
					{
						activeExecutionId: null,
						checkpoint: {
							...goal.checkpoint,
							lastReason: "recovered_paused_after_restart",
							updatedAt: new Date().toISOString(),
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
					this.emitUpdate(paused.goal, paused.event);
				}
				continue;
			}
			if (goal.status === "waiting") {
				results.push(goal);
				const delay =
					goal.nextRunAt === null
						? undefined
						: Math.max(0, Date.parse(goal.nextRunAt) - Date.now());
				this.scheduleIdleAware(goal, delay);
				continue;
			}
			if (goal.status === "pending") {
				results.push(goal);
				this.schedule(goal.id, 10);
			}
		}
		return results;
	}

	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		for (const controller of this.controllers.values()) {
			if (!controller.signal.aborted) controller.abort(new Error("server_shutdown"));
		}
		await Promise.allSettled(this.goalLocks.values());
		this.controllers.clear();
		this.pendingMessages.clear();
	}

	private clearTimer(goalId: string): void {
		const timer = this.timers.get(goalId);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(goalId);
		}
	}

	private emitUpdate(goal: GoalRecord, event?: GoalEvent): void {
		this.onGoalUpdated?.(goal, event);
	}

	private async notify(goal: GoalRecord, event: GoalEvent): Promise<void> {
		try {
			await this.notifier.maybeNotify(goal, event);
		} catch {
			// Notification delivery is best-effort. The notifier reports failures and clears its
			// in-process request id so a later transition can retry.
		}
	}

	private scheduleIdleAware(goal: GoalRecord, delayMs?: number): void {
		const heartbeatMs =
			goal.lastHeartbeatAt === null ? Date.parse(goal.createdAt) : Date.parse(goal.lastHeartbeatAt);
		const idleDeadlineMs =
			(Number.isFinite(heartbeatMs) ? heartbeatMs : Date.now()) + goal.budget.maxIdleMs;
		const remainingIdleMs = Math.max(0, idleDeadlineMs - Date.now());
		this.schedule(
			goal.id,
			delayMs === undefined ? remainingIdleMs : Math.min(delayMs, remainingIdleMs),
		);
	}

	private async withGoalLock<T>(goalId: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.goalLocks.get(goalId) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = previous.then(() => next);
		this.goalLocks.set(goalId, chained);
		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (this.goalLocks.get(goalId) === chained) {
				this.goalLocks.delete(goalId);
			}
		}
	}

	async runBoundedStep(goalId: string): Promise<void> {
		if (this.shuttingDown) return;
		await this.withGoalLock(goalId, async () => {
			if (this.shuttingDown) return;
			const current = this.repo.get(goalId);
			if (current === null) return;
			if (
				TERMINAL_GOAL_STATUSES.has(current.status) ||
				current.status === "paused" ||
				current.status === "needs_attention" ||
				current.status === "cancelling"
			) {
				return;
			}

			// Verify capabilities have not been revoked since creation.
			if (this.activeCapabilities !== undefined && current.allowedCapabilities.length > 0) {
				const capCheck = verifyGoalCapabilities(current, this.activeCapabilities());
				if (!capCheck.allowed) {
					const denied = this.repo.transition(
						current.id,
						current.version,
						{ failureReason: capCheck.reason, status: "needs_attention" },
						{ eventType: "needs_attention", payload: { reason: capCheck.reason } },
					);
					if (denied !== null) {
						this.emitUpdate(denied.goal, denied.event);
						if (denied.event !== undefined) await this.notify(denied.goal, denied.event);
					}
					return;
				}
			}

			// Check budgets before spending another model turn.
			const nowMs = Date.now();
			const budgetCheck = evaluateGoalBudget({
				budget: current.budget,
				createdAtMs: Date.parse(current.createdAt) || nowMs,
				lastHeartbeatAtMs:
					current.lastHeartbeatAt === null ? undefined : Date.parse(current.lastHeartbeatAt),
				nowMs,
				usage: current.usage,
			});
			if (budgetCheck.exhausted) {
				const targetStatus =
					current.stopPolicy.onBudgetExhausted === "complete"
						? "completed"
						: current.stopPolicy.onBudgetExhausted === "needs_attention"
							? "needs_attention"
							: "paused";
				const updated = this.repo.transition(
					current.id,
					current.version,
					{
						checkpoint: {
							...current.checkpoint,
							lastReason: budgetCheck.reason ?? "budget_exhausted",
							updatedAt: new Date().toISOString(),
						},
						status: targetStatus,
						summary:
							targetStatus === "completed"
								? `Budget reached (${budgetCheck.reason ?? "limit"})`
								: current.summary,
					},
					{
						eventType: "budget_exhausted",
						idempotencyKey: `budget:${current.id}:v${current.version}`,
						payload: { reason: budgetCheck.reason, targetStatus },
					},
				);
				if (updated !== null) {
					this.emitUpdate(updated.goal, updated.event);
					if (updated.event !== undefined) await this.notify(updated.goal, updated.event);
				}
				return;
			}

			const adapter = this.adapters.get(current.adapterKind);
			if (adapter === undefined) {
				const failed = this.repo.transition(
					current.id,
					current.version,
					{ failureReason: `unknown_goal_adapter:${current.adapterKind}`, status: "failed" },
					{
						eventType: "failed",
						payload: { reason: `unknown_goal_adapter:${current.adapterKind}` },
					},
				);
				if (failed !== null) {
					this.emitUpdate(failed.goal, failed.event);
					if (failed.event !== undefined) await this.notify(failed.goal, failed.event);
				}
				return;
			}

			const started = this.repo.transition(
				current.id,
				current.version,
				{ lastHeartbeatAt: new Date().toISOString(), nextRunAt: null, status: "running" },
				current.status === "pending" ? { eventType: "started", payload: {} } : undefined,
			);
			if (started === null) return;
			let runningGoal = started.goal;
			this.emitUpdate(runningGoal, started.event);
			let sideEffectMarked = false;

			const controller = new AbortController();
			this.controllers.set(goalId, controller);
			const queued = this.pendingMessages.get(goalId) ?? [];
			this.pendingMessages.delete(goalId);
			const stepStartMs = Date.now();
			let timedOut = false;
			let timeoutReason = `step_timeout:${this.stepTimeoutMs}ms`;
			let turnStarted = false;
			const watchdog = createGoalStepWatchdog({
				idleMs: this.stepTimeoutMs,
				maxMs: this.stepMaxMs,
				onExpire: (reason) => {
					timedOut = true;
					timeoutReason = reason;
					if (!controller.signal.aborted) controller.abort(new Error(reason));
				},
				subscribeActivity: (listener) =>
					this.subscribeToolActivity?.(runningGoal.durableConversationId, listener),
			});
			const timeoutPromise = watchdog.expired;
			const heartbeatTimer = setInterval(() => {
				if (this.shuttingDown || controller.signal.aborted) return;
				try {
					this.repo.touchHeartbeat(goalId, runningGoal.version);
				} catch {
					// Best-effort heartbeat; never crash the background interval.
				}
			}, this.heartbeatIntervalMs);
			heartbeatTimer.unref?.();

			try {
				const stepPromise = adapter.executeStep({
					goal: runningGoal,
					pendingMessages: queued,
					persistCheckpoint: (nextCheckpoint) => {
						const ok = this.repo.updateRunningCheckpoint(
							runningGoal.id,
							runningGoal.version,
							nextCheckpoint,
						);
						if (ok) {
							runningGoal = { ...runningGoal, checkpoint: nextCheckpoint };
							if (nextCheckpoint.sideEffectPending) sideEffectMarked = true;
						}
						return ok;
					},
					runModelTurn: async (prompt, options) => {
						turnStarted = true;
						watchdog.rearm();
						if (
							!sideEffectMarked &&
							runningGoal.adapterKind === "device" &&
							runningGoal.targetId !== null
						) {
							// The model turn can dispatch mutating device tools. Persist the unknown-outcome
							// flag before the turn; observation before this point has no side effect.
							const marked = this.repo.transition(runningGoal.id, runningGoal.version, {
								checkpoint: {
									...runningGoal.checkpoint,
									sideEffectPending: true,
									updatedAt: new Date().toISOString(),
								},
							});
							if (marked === null) {
								throw new Error("goal_state_changed_before_side_effect");
							}
							runningGoal = marked.goal;
							sideEffectMarked = true;
							this.emitUpdate(runningGoal, marked.event);
						}
						return this.modelPort.runGoalTurn({
							goal: runningGoal,
							...(options?.images === undefined || options.images.length === 0
								? {}
								: { images: options.images }),
							prompt,
							signal: controller.signal,
						});
					},
					signal: controller.signal,
				});
				stepPromise.catch(() => {});
				const outcome = await Promise.race([stepPromise, timeoutPromise]);

				if (timedOut) {
					throw new Error(timeoutReason);
				}
				if (controller.signal.aborted || this.shuttingDown) {
					// Preserve Goal intent cleanly on shutdown/abort without failing it.
					if (this.shuttingDown) {
						const latest = this.repo.get(goalId);
						if (latest !== null && latest.status === "running") {
							this.repo.transition(latest.id, latest.version, {
								checkpoint: {
									...latest.checkpoint,
									lastReason: "interrupted_by_shutdown",
									updatedAt: new Date().toISOString(),
								},
								status: "paused",
							});
						}
					}
					return;
				}

				const latest = this.repo.get(goalId);
				if (latest === null) {
					return;
				}
				if (latest.version !== runningGoal.version) {
					// Stale worker result: the goal was concurrently paused/stopped or its objective
					// was updated. An objective update leaves it running, so resume the loop instead
					// of stranding it with no timer.
					if (latest.status === "running") this.schedule(goalId, 0);
					return;
				}

				const nextUsage = {
					...latest.usage,
					actions: latest.usage.actions + (outcome.actionsDelta ?? 0),
					consecutiveFailures: 0,
					estimatedCostUsd:
						latest.usage.estimatedCostUsd +
						("costDeltaUsd" in outcome && outcome.costDeltaUsd !== undefined
							? outcome.costDeltaUsd
							: 0),
					modelTurns: latest.usage.modelTurns + 1,
					stagnantObservations:
						"stagnantObservations" in outcome && outcome.stagnantObservations !== undefined
							? outcome.stagnantObservations
							: "checkpoint" in outcome &&
								  outcome.checkpoint?.lastFrameHash !== undefined &&
								  outcome.checkpoint.lastFrameHash === latest.checkpoint.lastFrameHash
								? latest.usage.stagnantObservations + 1
								: 0,
					wallTimeMs: latest.usage.wallTimeMs + (Date.now() - stepStartMs),
				};

				if (outcome.kind === "complete") {
					const done = this.repo.transition(
						latest.id,
						latest.version,
						{
							activeExecutionId: null,
							...(outcome.checkpoint === undefined ? {} : { checkpoint: outcome.checkpoint }),
							lastHeartbeatAt: new Date().toISOString(),
							stage: "completed",
							status: "completed",
							summary: outcome.summary,
							usage: nextUsage,
						},
						{ eventType: "completed", payload: { summary: outcome.summary } },
					);
					if (done !== null) {
						this.emitUpdate(done.goal, done.event);
						if (done.event !== undefined) await this.notify(done.goal, done.event);
					}
				} else if (outcome.kind === "needs_attention") {
					const attn = this.repo.transition(
						latest.id,
						latest.version,
						{
							...(outcome.checkpoint === undefined ? {} : { checkpoint: outcome.checkpoint }),
							failureReason: outcome.reason,
							lastHeartbeatAt: new Date().toISOString(),
							status: "needs_attention",
							usage: nextUsage,
						},
						{ eventType: "needs_attention", payload: { reason: outcome.reason } },
					);
					if (attn !== null) {
						this.emitUpdate(attn.goal, attn.event);
						if (attn.event !== undefined) await this.notify(attn.goal, attn.event);
					}
				} else if (outcome.kind === "pause") {
					const paused = this.repo.transition(
						latest.id,
						latest.version,
						{
							...(outcome.checkpoint === undefined ? {} : { checkpoint: outcome.checkpoint }),
							lastHeartbeatAt: new Date().toISOString(),
							status: "paused",
							usage: nextUsage,
						},
						{ eventType: "pause_requested", payload: { reason: outcome.reason } },
					);
					if (paused !== null) this.emitUpdate(paused.goal, paused.event);
				} else if (outcome.kind === "fail") {
					const failed = this.repo.transition(
						latest.id,
						latest.version,
						{
							activeExecutionId: null,
							failureReason: outcome.reason,
							lastHeartbeatAt: new Date().toISOString(),
							status: "failed",
							usage: nextUsage,
						},
						{ eventType: "failed", payload: { reason: outcome.reason } },
					);
					if (failed !== null) {
						this.emitUpdate(failed.goal, failed.event);
						if (failed.event !== undefined) await this.notify(failed.goal, failed.event);
					}
				} else if (outcome.kind === "wait") {
					const nextRunAt =
						outcome.nextRunAfterMs === undefined
							? null
							: new Date(Date.now() + outcome.nextRunAfterMs).toISOString();
					const waiting = this.repo.transition(
						latest.id,
						latest.version,
						{
							...(outcome.activeExecutionId === undefined
								? {}
								: { activeExecutionId: outcome.activeExecutionId }),
							...(outcome.checkpoint === undefined ? {} : { checkpoint: outcome.checkpoint }),
							lastHeartbeatAt: new Date().toISOString(),
							nextRunAt,
							stage: outcome.stage ?? "waiting",
							status: "waiting",
							usage: nextUsage,
						},
						{ eventType: "waiting", payload: { nextRunAt, reason: outcome.reason } },
					);
					if (waiting !== null) {
						this.emitUpdate(waiting.goal, waiting.event);
						this.scheduleIdleAware(waiting.goal, outcome.nextRunAfterMs);
					}
				} else {
					const delayMs = outcome.nextRunAfterMs ?? 250;
					const nextRunAt = new Date(Date.now() + delayMs).toISOString();
					const cont = this.repo.transition(
						latest.id,
						latest.version,
						{
							...(outcome.activeExecutionId === undefined
								? {}
								: { activeExecutionId: outcome.activeExecutionId }),
							...(outcome.checkpoint === undefined ? {} : { checkpoint: outcome.checkpoint }),
							lastHeartbeatAt: new Date().toISOString(),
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
					if (cont !== null) {
						this.emitUpdate(cont.goal, cont.event);
						this.scheduleIdleAware(cont.goal, delayMs);
					}
				}
			} catch (error) {
				if (this.shuttingDown || (controller.signal.aborted && !timedOut)) return;
				const latest = this.repo.get(goalId);
				if (latest === null) return;
				if (latest.version !== runningGoal.version) {
					if (latest.status === "running") this.schedule(goalId, 0);
					return;
				}
				const errorReason = timedOut
					? timeoutReason
					: error instanceof Error
						? error.message
						: String(error);
				const failures = latest.usage.consecutiveFailures + 1;
				const exceeded = failures >= latest.budget.maxConsecutiveFailures;
				const unknownSideEffect = latest.checkpoint.sideEffectPending;
				const requiresAttention = exceeded || unknownSideEffect;
				const reason = unknownSideEffect
					? `unknown_action_outcome_after_error:${errorReason}`
					: errorReason;
				this.onStepError?.(goalId, reason);
				const updated = this.repo.transition(
					latest.id,
					latest.version,
					{
						...(unknownSideEffect
							? {
									checkpoint: {
										...latest.checkpoint,
										lastReason: reason,
										sideEffectPending: false,
										updatedAt: new Date().toISOString(),
									},
								}
							: {}),
						failureReason: reason,
						lastHeartbeatAt: new Date().toISOString(),
						status: requiresAttention ? "needs_attention" : "waiting",
						usage: {
							...latest.usage,
							consecutiveFailures: failures,
							modelTurns: latest.usage.modelTurns + (turnStarted ? 1 : 0),
							wallTimeMs: latest.usage.wallTimeMs + (Date.now() - stepStartMs),
						},
					},
					{
						eventType: requiresAttention ? "needs_attention" : "progress",
						payload: {
							consecutiveFailures: failures,
							error: reason,
							...(timedOut
								? { ranMs: Date.now() - stepStartMs, toolCalls: watchdog.signals() }
								: {}),
						},
					},
				);
				if (updated !== null) {
					this.emitUpdate(updated.goal, updated.event);
					if (requiresAttention && updated.event !== undefined) {
						await this.notify(updated.goal, updated.event);
					} else if (!requiresAttention) {
						this.scheduleIdleAware(updated.goal, Math.min(5_000, failures * 500));
					}
				}
			} finally {
				watchdog.dispose();
				clearInterval(heartbeatTimer);
				if (this.controllers.get(goalId) === controller) {
					this.controllers.delete(goalId);
				}
			}
		});
	}
}
