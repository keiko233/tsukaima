import type { GoalEvent, GoalRecord } from "@tsukaima/contracts";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { GoalAdapterRegistry, GoalTurnImage } from "./goal-adapter.ts";
import { verifyGoalCapabilities } from "./goal-authorization.ts";
import type { GoalNotebookInfo } from "./goal-notebook-prompt.ts";
import type { GoalNotifier } from "./goal-notifier.ts";
import { GoalRecoveryController } from "./goal-recovery-controller.ts";
import { cancelPendingGoalRecovery, resumePendingGoalRecovery } from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";
import { evaluateGoalBudget } from "./goal-state-machine.ts";
import { recoverGoalsOnStartup } from "./goal-startup-recovery.ts";
import { applyGoalStepError, applyGoalStepOutcome } from "./goal-step-outcome.ts";
import { createGoalStepWatchdog, type GoalToolActivitySubscriber } from "./goal-step-watchdog.ts";
import {
	forwardGoalToolActivity,
	GoalStepTracer,
	type GoalStepTraceInput,
} from "./goal-step-trace.ts";
import { advanceGoalUsage } from "./goal-usage.ts";

export interface GoalModelTurnPort {
	runGoalTurn(input: {
		readonly goal: GoalRecord;
		readonly images?: readonly GoalTurnImage[] | undefined;
		readonly prompt: string;
		readonly signal: AbortSignal;
		readonly traceStep?: ((input: GoalStepTraceInput) => void) | undefined;
	}): Promise<{ readonly text: string }>;
}

export interface GoalTargetLeasePort {
	readonly isLockedByRealtime: (targetId: string) => boolean;
}

const DEFAULT_STEP_TIMEOUT_MS = 180_000;
const DEFAULT_STEP_MAX_MS = 600_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_PENDING_WAKEUPS = 16;

export interface GoalRunnerOptions {
	readonly adapters: GoalAdapterRegistry;
	readonly activeCapabilities?: (() => ReadonlySet<string>) | undefined;
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly heartbeatIntervalMs?: number | undefined;
	readonly modelPort: GoalModelTurnPort;
	readonly notifier: GoalNotifier;
	readonly now?: (() => number) | undefined;
	/** Resolves the notebook the model can use this step, or undefined when its tools are unavailable. */
	readonly resolveNotebook?:
		| ((goal: GoalRecord) => Promise<GoalNotebookInfo | undefined>)
		| undefined;
	readonly onGoalUpdated?: ((goal: GoalRecord, event?: GoalEvent) => void) | undefined;
	readonly onSettledGoal?: ((goal: GoalRecord) => Promise<void> | void) | undefined;
	readonly onStepError?: ((goalId: string, reason: string) => void) | undefined;
	readonly random?: (() => number) | undefined;
	readonly repo: GoalRepository;
	readonly stepMaxMs?: number | undefined;
	readonly stepTimeoutMs?: number | undefined;
	readonly subscribeToolActivity?: GoalToolActivitySubscriber | undefined;
	readonly targetLease?: GoalTargetLeasePort | undefined;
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
	private readonly onSettledGoal: GoalRunnerOptions["onSettledGoal"];
	private readonly onStepError: GoalRunnerOptions["onStepError"];
	private readonly resolveNotebook: GoalRunnerOptions["resolveNotebook"];
	private readonly pendingMessages = new Map<string, string[]>();
	private readonly pendingWakeups = new Map<string, string[]>();
	private readonly repo: GoalRepository;
	readonly recovery: GoalRecoveryController;
	private shuttingDown = false;
	private readonly stepMaxMs: number;
	private readonly stepTracer: GoalStepTracer;
	private readonly stepTimeoutMs: number;
	private readonly subscribeToolActivity: GoalRunnerOptions["subscribeToolActivity"];
	private readonly targetLease: GoalTargetLeasePort | undefined;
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
		this.onSettledGoal = options.onSettledGoal;
		this.onStepError = options.onStepError;
		this.resolveNotebook = options.resolveNotebook;
		this.repo = options.repo;
		this.stepTracer = new GoalStepTracer(options.repo);
		this.stepTimeoutMs = Math.max(1, options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS);
		this.stepMaxMs = Math.max(this.stepTimeoutMs, options.stepMaxMs ?? DEFAULT_STEP_MAX_MS);
		this.subscribeToolActivity = options.subscribeToolActivity;
		this.targetLease = options.targetLease;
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

	/**
	 * Records an external wakeup event (e.g. edge watcher trigger, action-policy completion).
	 * If a step is currently running, the wakeup is coalesced and consumed when the step settles
	 * instead of being lost when the step transitions into `waiting`.
	 */
	notifyExternalWakeup(goalId: string, detail?: string): void {
		if (this.shuttingDown) return;
		const queue = this.pendingWakeups.get(goalId) ?? [];
		queue.push(detail ?? "external_event");
		if (queue.length > MAX_PENDING_WAKEUPS) {
			queue.splice(0, queue.length - MAX_PENDING_WAKEUPS);
		}
		this.pendingWakeups.set(goalId, queue);
		if (!this.goalLocks.has(goalId)) {
			const latest = this.repo.get(goalId);
			if (latest !== null && latest.status === "waiting") {
				this.schedule(goalId, 0);
			}
		}
	}

	private hasPendingWakeup(goalId: string): boolean {
		return (
			(this.pendingWakeups.get(goalId)?.length ?? 0) > 0 ||
			(this.pendingMessages.get(goalId)?.length ?? 0) > 0
		);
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
		this.pendingWakeups.delete(goalId);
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
			...(this.onSettledGoal === undefined ? {} : { onSettled: this.onSettledGoal }),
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
		this.pendingWakeups.clear();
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
				this.pendingWakeups.delete(goalId);
				return;
			}

			// Realtime micro-actions hold a short lease on the target. Defer without consuming
			// budget or transitioning waiting -> running until the operator's action finishes.
			if (
				current.targetId !== null &&
				this.targetLease?.isLockedByRealtime(current.targetId) === true
			) {
				this.schedule(goalId, 250);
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
					this.pendingWakeups.delete(goalId);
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
				this.pendingWakeups.delete(goalId);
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
			const queuedWakeups = this.pendingWakeups.get(goalId) ?? [];
			this.pendingWakeups.delete(goalId);
			const stepStartMs = this.now();
			const trace = this.stepTracer.recorder(goalId, (event) =>
				this.emitUpdate(runningGoal, event),
			);
			let timedOut = false;
			let timeoutReason = `step_timeout:${this.stepTimeoutMs}ms`;
			let turnStarted = false;
			let toolCallsStarted = 0;
			const watchdog = createGoalStepWatchdog({
				idleMs: this.stepTimeoutMs,
				maxMs: this.stepMaxMs,
				onExpire: (reason) => {
					timedOut = true;
					timeoutReason = reason;
					if (!controller.signal.aborted) controller.abort(new Error(reason));
				},
				subscribeActivity: (listener) => {
					const forward = forwardGoalToolActivity(listener, trace);
					return this.subscribeToolActivity?.(runningGoal.durableConversationId, (activity) => {
						if (activity?.phase === "started") toolCallsStarted += 1;
						forward(activity);
					});
				},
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
				const notebook = await this.resolveNotebook?.(runningGoal).catch(() => undefined);
				const stepPromise = adapter.executeStep({
					goal: runningGoal,
					...(notebook === undefined ? {} : { notebook }),
					pendingMessages: queued,
					...(queuedWakeups.length === 0 ? {} : { pendingWakeups: queuedWakeups }),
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
							traceStep: trace,
						});
					},
					signal: controller.signal,
					toolCallsThisStep: () => toolCallsStarted,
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
					if (
						latest.status === "running" ||
						(latest.status === "waiting" && this.hasPendingWakeup(goalId))
					) {
						this.schedule(goalId, 0);
					} else {
						this.pendingWakeups.delete(goalId);
					}
					return;
				}

				const nextUsage = advanceGoalUsage({
					outcome,
					previousFrameHash: latest.checkpoint.lastFrameHash,
					toolCalls: toolCallsStarted,
					usage: latest.usage,
					wallTimeMs: this.now() - stepStartMs,
				});
				const outcomeDeps = {
					emitUpdate: (goal: GoalRecord, event?: GoalEvent) => this.emitUpdate(goal, event),
					notifier: this.notifier,
					now: this.now,
					recovery: this.recovery,
					repo: this.repo,
					scheduleIdleAware: (goal: GoalRecord, delayMs?: number) =>
						this.scheduleIdleAware(goal, delayMs),
				};
				const hasPendingWakeup = this.hasPendingWakeup(goalId);
				await applyGoalStepOutcome(outcomeDeps, latest, outcome, nextUsage, { hasPendingWakeup });
				if (outcome.kind !== "wait" && outcome.kind !== "continue") {
					this.pendingWakeups.delete(goalId);
				}
			} catch (error) {
				if (this.shuttingDown || (controller.signal.aborted && !timedOut)) return;
				const latest = this.repo.get(goalId);
				if (latest === null) return;
				if (latest.version !== runningGoal.version) {
					if (
						latest.status === "running" ||
						(latest.status === "waiting" && this.hasPendingWakeup(goalId))
					) {
						this.schedule(goalId, 0);
					} else {
						this.pendingWakeups.delete(goalId);
					}
					return;
				}
				const result = await applyGoalStepError(
					{
						emitUpdate: (goal, event) => this.emitUpdate(goal, event),
						notifier: this.notifier,
						now: this.now,
						recovery: this.recovery,
						repo: this.repo,
						scheduleIdleAware: (goal, delayMs) => this.scheduleIdleAware(goal, delayMs),
					},
					latest,
					{
						error,
						onStepError: this.onStepError,
						stepStartMs,
						timedOut,
						timeoutReason,
						toolCalls: toolCallsStarted,
						turnStarted,
					},
				);
				if (result.clearWakeups) {
					this.pendingWakeups.delete(goalId);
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
