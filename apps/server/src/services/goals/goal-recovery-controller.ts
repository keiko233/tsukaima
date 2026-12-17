import type {
	GoalCheckpoint,
	GoalEvent,
	GoalRecoveryClass,
	GoalRecoveryState,
	GoalRecord,
	GoalStepRecovery,
	GoalUsage,
} from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { GoalNotifier } from "./goal-notifier.ts";
import {
	classifyGoalFailure,
	formatAutoRecoveryExhaustedReason,
	type GoalFailureClassificationContext,
	planGoalAutoRecovery,
	type GoalRecoveryResumeState,
	recordFatalGoalRecovery,
} from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";
import type { GoalStepTracer } from "./goal-step-trace.ts";

export interface GoalRecoveryControllerOptions {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly emitUpdate?: ((goal: GoalRecord, event?: GoalEvent) => void) | undefined;
	readonly notifier: GoalNotifier;
	readonly now?: (() => number) | undefined;
	readonly random?: (() => number) | undefined;
	readonly repo: GoalRepository;
	readonly schedule: (goal: GoalRecord, delayMs: number) => void;
	readonly tracer: GoalStepTracer;
}

export interface GoalRecoveryFailureInput {
	readonly checkpoint?: GoalCheckpoint | undefined;
	readonly classification?: GoalRecoveryClass | undefined;
	readonly classificationContext?: GoalFailureClassificationContext | undefined;
	readonly clearActiveExecutionId?: boolean | undefined;
	readonly failureReason?: string | undefined;
	readonly goal: GoalRecord;
	readonly reason: string;
	readonly usage?: GoalUsage | undefined;
}

export interface GoalRecoveryHandleResult {
	readonly checkpoint?: GoalCheckpoint | undefined;
	readonly classification: GoalRecoveryClass;
	readonly event?: GoalEvent | undefined;
	readonly goal?: GoalRecord | undefined;
	readonly handled: boolean;
}

export class GoalRecoveryController {
	private readonly audit: GoalRecoveryControllerOptions["audit"];
	private readonly emitUpdate: GoalRecoveryControllerOptions["emitUpdate"];
	private readonly notifier: GoalNotifier;
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly repo: GoalRepository;
	private readonly schedule: GoalRecoveryControllerOptions["schedule"];
	private readonly tracer: GoalStepTracer;

	constructor(options: GoalRecoveryControllerOptions) {
		this.audit = options.audit;
		this.emitUpdate = options.emitUpdate;
		this.notifier = options.notifier;
		this.now = options.now ?? Date.now;
		this.random = options.random ?? Math.random;
		this.repo = options.repo;
		this.schedule = options.schedule;
		this.tracer = options.tracer;
	}

	async handleFailure(input: GoalRecoveryFailureInput): Promise<GoalRecoveryHandleResult> {
		const classification =
			input.classification ??
			classifyGoalFailure(input.reason, input.classificationContext).classification;
		const policy = input.goal.stopPolicy.autoRecover;
		if (policy?.enabled !== true) {
			return { classification, handled: false };
		}
		const nowMs = this.now();
		const baseCheckpoint = input.checkpoint ?? input.goal.checkpoint;
		if (classification === "fatal") {
			this.#trace(input.goal, {
				recovery: { classification, decision: "suppressed" },
				summary: `Auto-recovery suppressed for fatal failure: ${input.reason}`,
			});
			await this.#audit({
				action: "goal.auto_recover.suppressed",
				actorKind: "system",
				payload: { classification, reason: input.reason },
				reason: "fatal_failure",
				result: "denied",
				targetId: input.goal.id,
				targetKind: "goal",
			});
			return {
				checkpoint: recordFatalGoalRecovery(baseCheckpoint, input.reason, nowMs),
				classification,
				handled: false,
			};
		}

		this.#trace(input.goal, {
			recovery: { classification, decision: "classified" },
			summary: `Failure classified as ${classification}: ${input.reason}`,
		});
		const plan = planGoalAutoRecovery({
			classification,
			nowMs,
			policy,
			random: this.random,
			reason: input.reason,
			recovery: baseCheckpoint.recovery ?? input.goal.checkpoint.recovery,
		});
		if (plan.action === "suppressed") {
			return { classification, handled: false };
		}

		const failureReason = input.failureReason ?? input.reason;
		const updatedAt = new Date(nowMs).toISOString();
		if (plan.action === "exhausted") {
			const exhaustedReason = formatAutoRecoveryExhaustedReason(
				plan.attempts,
				plan.maxAttempts,
				input.reason,
			);
			const checkpoint: GoalCheckpoint = {
				...baseCheckpoint,
				lastReason: exhaustedReason,
				recovery: plan.state,
				sideEffectPending: false,
				updatedAt,
			};
			const transitioned = this.repo.transition(
				input.goal.id,
				input.goal.version,
				{
					...(input.clearActiveExecutionId === true ? { activeExecutionId: null } : {}),
					checkpoint,
					failureReason: exhaustedReason,
					lastHeartbeatAt: updatedAt,
					nextRunAt: null,
					status: "needs_attention",
					...(input.usage === undefined ? {} : { usage: input.usage }),
				},
				{
					actorKind: "system",
					eventType: "needs_attention",
					payload: {
						autoRecovery: {
							attempts: plan.attempts,
							classification,
							maxAttempts: plan.maxAttempts,
							originalReason: input.reason,
						},
						reason: exhaustedReason,
					},
				},
			);
			if (transitioned === null) {
				return { checkpoint, classification, handled: true };
			}
			this.emitUpdate?.(transitioned.goal, transitioned.event);
			this.#trace(transitioned.goal, {
				recovery: {
					attempt: plan.attempts,
					classification,
					decision: "exhausted",
					maxAttempts: plan.maxAttempts,
				},
				summary: `Auto-recovery exhausted after ${plan.attempts}/${plan.maxAttempts} attempts: ${input.reason}`,
			});
			await this.#audit({
				action: "goal.auto_recover.exhausted",
				actorKind: "system",
				payload: {
					attempts: plan.attempts,
					classification,
					maxAttempts: plan.maxAttempts,
					reason: input.reason,
				},
				reason: exhaustedReason,
				result: "failed",
				targetId: transitioned.goal.id,
				targetKind: "goal",
			});
			if (transitioned.event !== undefined) {
				await this.#notify(transitioned.goal, transitioned.event);
			}
			return {
				checkpoint,
				classification,
				event: transitioned.event,
				goal: transitioned.goal,
				handled: true,
			};
		}

		const checkpoint: GoalCheckpoint = {
			...baseCheckpoint,
			lastReason: failureReason.slice(0, 512),
			recovery: plan.state,
			sideEffectPending: false,
			updatedAt,
		};
		const nextRunAt = new Date(plan.nextResumeAtMs).toISOString();
		const transitioned = this.repo.transition(
			input.goal.id,
			input.goal.version,
			{
				...(input.clearActiveExecutionId === true ? { activeExecutionId: null } : {}),
				checkpoint,
				failureReason,
				lastHeartbeatAt: updatedAt,
				nextRunAt,
				status: "waiting",
				...(input.usage === undefined ? {} : { usage: input.usage }),
			},
			{
				actorKind: "system",
				eventType: "progress",
				payload: {
					reason: failureReason,
					recovery: {
						attempt: plan.attempt,
						classification,
						delayMs: plan.delayMs,
						maxAttempts: plan.maxAttempts,
					},
				},
			},
		);
		if (transitioned === null) {
			return { checkpoint, classification, handled: true };
		}
		this.emitUpdate?.(transitioned.goal, transitioned.event);
		this.#trace(transitioned.goal, {
			recovery: {
				attempt: plan.attempt,
				classification,
				decision: "scheduled",
				delayMs: plan.delayMs,
				maxAttempts: plan.maxAttempts,
			},
			summary: `Scheduled auto-recovery ${plan.attempt}/${plan.maxAttempts} in ${plan.delayMs}ms (${classification})`,
		});
		this.schedule(transitioned.goal, plan.delayMs);
		await this.#audit({
			action: "goal.auto_recover.scheduled",
			actorKind: "system",
			payload: {
				attempt: plan.attempt,
				classification,
				delayMs: plan.delayMs,
				maxAttempts: plan.maxAttempts,
				reason: input.reason,
			},
			result: "ok",
			targetId: transitioned.goal.id,
			targetKind: "goal",
		});
		return {
			checkpoint,
			classification,
			event: transitioned.event,
			goal: transitioned.goal,
			handled: true,
		};
	}

	recordResumed(goal: GoalRecord, resume: GoalRecoveryResumeState): void {
		this.#trace(goal, {
			recovery: {
				attempt: resume.attempt,
				classification: resume.classification,
				decision: "resumed",
				maxAttempts: resume.maxAttempts,
			},
			summary: `Auto-recovery attempt ${resume.attempt}/${resume.maxAttempts} resumed (${resume.classification})`,
		});
	}

	async auditResumed(goal: GoalRecord, resume: GoalRecoveryResumeState): Promise<void> {
		await this.#audit({
			action: "goal.auto_recover.resumed",
			actorKind: "system",
			payload: {
				attempt: resume.attempt,
				classification: resume.classification,
				maxAttempts: resume.maxAttempts,
			},
			result: "ok",
			targetId: goal.id,
			targetKind: "goal",
		});
	}

	recordReset(goal: GoalRecord, recovery: GoalRecoveryState): void {
		if (recovery.attempts <= 0) return;
		this.#trace(goal, {
			recovery: {
				classification: recovery.lastClassification ?? "recoverable_transient",
				decision: "reset",
			},
			summary: `Auto-recovery counters reset after a successful step (used ${recovery.attempts} attempt${recovery.attempts === 1 ? "" : "s"})`,
		});
	}

	#trace(
		goal: GoalRecord,
		input: {
			readonly recovery: GoalStepRecovery;
			readonly summary: string;
		},
	): void {
		const event = this.tracer.record(goal.id, {
			durationMs: 0,
			kind: "recovery",
			recovery: input.recovery,
			source: "recovery",
			summary: input.summary,
		});
		if (event !== undefined) this.emitUpdate?.(goal, event);
	}

	async #audit(entry: AuditEntry): Promise<void> {
		try {
			await this.audit?.(entry);
		} catch {
			// Audit is best-effort for background recovery; never block or lose Goal state.
		}
	}

	async #notify(goal: GoalRecord, event: GoalEvent): Promise<void> {
		try {
			await this.notifier.maybeNotify(goal, event);
		} catch {
			// Notification delivery is best-effort. The notifier reports failures.
		}
	}
}
