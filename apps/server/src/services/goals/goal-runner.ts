import type { GoalEvent, GoalRecord } from "@tsukaima/contracts";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { GoalAdapterRegistry, GoalTurnImage } from "./goal-adapter.ts";
import { verifyGoalCapabilities } from "./goal-authorization.ts";
import type { GoalNotifier } from "./goal-notifier.ts";
import { GoalRecoveryController } from "./goal-recovery-controller.ts";
import { cancelPendingGoalRecovery, resumePendingGoalRecovery } from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";
import { evaluateGoalBudget } from "./goal-state-machine.ts";
import { recoverGoalsOnStartup } from "./goal-startup-recovery.ts";
import { applyGoalStepOutcome } from "./goal-step-outcome.ts";
import { createGoalStepWatchdog, type GoalToolActivitySubscriber } from "./goal-step-watchdog.ts";
import { forwardGoalToolActivity, GoalStepTracer } from "./goal-step-trace.ts";
import { advanceGoalUsage } from "./goal-usage.ts";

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
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly heartbeatIntervalMs?: number | undefined;
	readonly modelPort: GoalModelTurnPort;
	readonly notifier: GoalNotifier;
	readonly now?: (() => number) | undefined;
	readonly onGoalUpdated?: ((goal: GoalRecord, event?: GoalEvent) => void) | undefined;
	readonly onStepError?: ((goalId: string, reason: string) => void) | undefined;
	readonly random?: (() => number) | undefined;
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
	private readonly now: () => number;
	private readonly onGoalUpdated: GoalRunnerOptions["onGoalUpdated"];
	private readonly onStepError: GoalRunnerOptions["onStepError"];
	private readonly pendingMessages = new Map<string, string[]>();
	private readonly repo: GoalRepository;
	readonly recovery: GoalRecoveryController;
	private shuttingDown = false;
	private readonly stepMaxMs: number;
	private readonly stepTracer: GoalStepTracer;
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
		this.now = options.now ?? Date.now;
		this.onGoalUpdated = options.onGoalUpdated;
		this.onStepError = options.onStepError;
		this.repo = options.repo;
		this.stepTracer = new GoalStepTracer(options.repo);
		this.stepTimeoutMs = Math.max(1, options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS);
		this.stepMaxMs = Math.max(this.stepTimeoutMs, options.stepMaxMs ?? DEFAULT_STEP_MAX_MS);
		this.subscribeToolActivity = options.subscribeToolActivity;
		this.recovery = new GoalRecoveryController({
			audit: options.audit,
			emitUpdate: (goal, event) => this.emitUpdate(goal, event),
			notifier: this.notifier,
			now: this.now,
			random: options.random,
			repo: this.repo,
			schedule: (goal, delayMs) => this.schedule(goal.id, delayMs),
			tracer: this.stepTracer,
		});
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

	cancelAutoRecovery(goalId: string): void {
		this.clearTimer(goalId);
	}

	async recoverOnStartup(
		onRecover?: ((goal: GoalRecord) => Promise<void> | void) | undefined,
	): Promise<readonly GoalRecord[]> {
		this.shuttingDown = false;
		return recoverGoalsOnStartup({
			emitUpdate: (goal, event) => this.emitUpdate(goal, event),
			notifier: this.notifier,
			now: this.now,
			...(onRecover === undefined ? {} : { onRecover }),
			recovery: this.recovery,
			repo: this.repo,
			schedule: (goalId, delayMs) => this.schedule(goalId, delayMs),
			scheduleIdleAware: (goal, delayMs) => this.scheduleIdleAware(goal, delayMs),
		});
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
			(Number.isFinite(heartbeatMs) ? heartbeatMs : this.now()) + goal.budget.maxIdleMs;
		const remainingIdleMs = Math.max(0, idleDeadlineMs - this.now());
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
					const recoveryResult = await this.recovery.handleFailure({
						classificationContext: { policyDenied: true },
						failureReason: capCheck.reason,
						goal: current,
						reason: capCheck.reason,
					});
					const denied = this.repo.transition(
						current.id,
						current.version,
						{
							...(recoveryResult.checkpoint === undefined
								? {}
								: { checkpoint: recoveryResult.checkpoint }),
							failureReason: capCheck.reason,
							nextRunAt: null,
							status: "needs_attention",
						},
						{ eventType: "needs_attention", payload: { reason: capCheck.reason } },
					);
					if (denied !== null) {
						this.emitUpdate(denied.goal, denied.event);
						if (denied.event !== undefined) await this.notify(denied.goal, denied.event);
					}
					return;
				}
			}

			const nowMs = this.now();
			const autoResume =
				current.status === "waiting"
					? resumePendingGoalRecovery({
							checkpoint: current.checkpoint,
							nowMs,
							policy: current.stopPolicy.autoRecover,
						})
					: { checkpoint: current.checkpoint };
			const recoveryPending =
				current.status === "waiting" &&
				current.stopPolicy.autoRecover?.enabled === true &&
				current.checkpoint.recovery?.pending === true;

			// Check budgets before spending another model turn. A scheduled auto-recovery is
			// actively waiting for its retry, not idle by neglect.
			const budgetCheck = evaluateGoalBudget({
				budget: current.budget,
				createdAtMs: Date.parse(current.createdAt) || nowMs,
				lastHeartbeatAtMs: recoveryPending
					? undefined
					: current.lastHeartbeatAt === null
						? undefined
						: Date.parse(current.lastHeartbeatAt),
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
						checkpoint: cancelPendingGoalRecovery({
							...current.checkpoint,
							lastReason: budgetCheck.reason ?? "budget_exhausted",
							updatedAt: new Date().toISOString(),
						}),
						nextRunAt: null,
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

			const resuming = autoResume.resume !== undefined;
			const started = this.repo.transition(
				current.id,
				current.version,
				{
					...(resuming
						? {
								checkpoint: autoResume.checkpoint,
								failureReason: null,
								usage: {
									...current.usage,
									consecutiveFailures: 0,
									stagnantObservations: 0,
								},
							}
						: {}),
					lastHeartbeatAt: new Date(nowMs).toISOString(),
					nextRunAt: null,
					status: "running",
				},
				resuming
					? {
							actorKind: "system",
							eventType: "resume_requested",
							payload: {
								attempt: autoResume.resume!.attempt,
								classification: autoResume.resume!.classification,
								maxAttempts: autoResume.resume!.maxAttempts,
								reason: "auto_recovery_resume",
							},
						}
					: current.status === "pending"
						? { eventType: "started", payload: {} }
						: undefined,
			);
			if (started === null) return;
			let runningGoal = started.goal;
			this.emitUpdate(runningGoal, started.event);
			if (autoResume.resume !== undefined) {
				this.recovery.recordResumed(runningGoal, autoResume.resume);
				await this.recovery.auditResumed(runningGoal, autoResume.resume);
			}
			let sideEffectMarked = false;

			const controller = new AbortController();
			this.controllers.set(goalId, controller);
			const queued = this.pendingMessages.get(goalId) ?? [];
			this.pendingMessages.delete(goalId);
			const stepStartMs = this.now();
			const trace = this.stepTracer.recorder(goalId, (event) =>
				this.emitUpdate(runningGoal, event),
			);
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
					this.subscribeToolActivity?.(
						runningGoal.durableConversationId,
						forwardGoalToolActivity(listener, trace),
					),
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
					traceStep: trace,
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

				const nextUsage = advanceGoalUsage({
					outcome,
					previousFrameHash: latest.checkpoint.lastFrameHash,
					usage: latest.usage,
					wallTimeMs: this.now() - stepStartMs,
				});
				await applyGoalStepOutcome(
					{
						emitUpdate: (goal, event) => this.emitUpdate(goal, event),
						notifier: this.notifier,
						now: this.now,
						recovery: this.recovery,
						repo: this.repo,
						scheduleIdleAware: (goal, delayMs) => this.scheduleIdleAware(goal, delayMs),
					},
					latest,
					outcome,
					nextUsage,
				);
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
				const reason = unknownSideEffect
					? `unknown_action_outcome_after_error:${errorReason}`
					: errorReason;
				const autoRecoverEnabled = latest.stopPolicy.autoRecover?.enabled === true;
				const requiresAttention = exceeded || unknownSideEffect;
				const failureUsage = {
					...latest.usage,
					consecutiveFailures: failures,
					modelTurns: latest.usage.modelTurns + (turnStarted ? 1 : 0),
					wallTimeMs: latest.usage.wallTimeMs + (this.now() - stepStartMs),
				};
				const failureCheckpoint = unknownSideEffect
					? {
							...latest.checkpoint,
							lastReason: reason,
							sideEffectPending: false,
							updatedAt: new Date(this.now()).toISOString(),
						}
					: latest.checkpoint;
				this.onStepError?.(goalId, reason);
				const failureEventPayload = {
					consecutiveFailures: failures,
					error: reason,
					...(timedOut ? { ranMs: this.now() - stepStartMs, toolCalls: watchdog.signals() } : {}),
				};
				if (autoRecoverEnabled) {
					const recoveryResult = await this.recovery.handleFailure({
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
					if (recoveryResult.handled) return;
					const checkpoint = recoveryResult.checkpoint ?? failureCheckpoint;
					const updated = this.repo.transition(
						latest.id,
						latest.version,
						{
							checkpoint,
							failureReason: reason,
							lastHeartbeatAt: new Date(this.now()).toISOString(),
							nextRunAt: null,
							status: "needs_attention",
							usage: failureUsage,
						},
						{ eventType: "needs_attention", payload: failureEventPayload },
					);
					if (updated !== null) {
						this.emitUpdate(updated.goal, updated.event);
						if (updated.event !== undefined) {
							await this.notify(updated.goal, updated.event);
						}
					}
					return;
				}
				if (requiresAttention) {
					const updated = this.repo.transition(
						latest.id,
						latest.version,
						{
							checkpoint: failureCheckpoint,
							failureReason: reason,
							lastHeartbeatAt: new Date(this.now()).toISOString(),
							nextRunAt: null,
							status: "needs_attention",
							usage: failureUsage,
						},
						{ eventType: "needs_attention", payload: failureEventPayload },
					);
					if (updated !== null) {
						this.emitUpdate(updated.goal, updated.event);
						if (updated.event !== undefined) {
							await this.notify(updated.goal, updated.event);
						}
					}
					return;
				}
				const retryDelayMs = Math.min(5_000, failures * 500);
				const nextRunAt = new Date(this.now() + retryDelayMs).toISOString();
				const updated = this.repo.transition(
					latest.id,
					latest.version,
					{
						checkpoint: failureCheckpoint,
						failureReason: reason,
						lastHeartbeatAt: new Date(this.now()).toISOString(),
						nextRunAt,
						status: "waiting",
						usage: failureUsage,
					},
					{
						eventType: "progress",
						payload: failureEventPayload,
					},
				);
				if (updated !== null) {
					this.emitUpdate(updated.goal, updated.event);
					this.scheduleIdleAware(updated.goal, retryDelayMs);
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
