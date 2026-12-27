import {
	ACTIVE_GOAL_STATUSES,
	TERMINAL_GOAL_STATUSES,
	goalBudgetSchema,
	goalCreateInputSchema,
	goalStopPolicySchema,
	type GoalActionInput,
	type GoalCreateInput,
	type GoalEvent,
	type GoalListInput,
	type GoalRecord,
	type GoalSendInput,
	type GoalStartResult,
} from "@tsukaima/contracts";
import { deriveChildAuthChain, serializeAuthChainJson, type AuthChain } from "@tsukaima/core";
import { DEFAULT_GOAL_CAPABILITIES } from "../auth-chain-factory.ts";
import type { GoalAdapterRegistry } from "./goal-adapter.ts";
import {
	authorizeGoalControl,
	authorizeGoalCreate,
	isGoalOwner,
	isParentSessionObserver,
	isVerifiedGoalAdmin,
	verifyGoalCapabilities,
	type GoalCallerIdentity,
} from "./goal-authorization.ts";
import type { GoalNotifier } from "./goal-notifier.ts";
import {
	handleActionPolicyTerminalFailure,
	handleDeviceNodeDisconnect,
	type GoalExternalFailureDeps,
} from "./goal-external-failure.ts";
import type { GoalRecoveryController } from "./goal-recovery-controller.ts";
import {
	cancelPendingGoalRecovery,
	clearGoalRecovery,
	prepareManualResumeCheckpoint,
	recordFatalGoalRecovery,
} from "./goal-recovery-policy.ts";
import type { GoalRepository } from "./goal-repository.ts";
import type { GoalRunner } from "./goal-runner.ts";

export class GoalServiceError extends Error {
	readonly code: "BAD_REQUEST" | "CONFLICT" | "FORBIDDEN" | "NOT_FOUND";

	constructor(code: "BAD_REQUEST" | "CONFLICT" | "FORBIDDEN" | "NOT_FOUND", message: string) {
		super(message);
		this.name = "GoalServiceError";
		this.code = code;
	}
}

export interface GoalStartOptions {
	readonly parentAuthChain?: AuthChain | undefined;
}

export interface ExternalGoalEvent {
	readonly eventSeq?: number | undefined;
	readonly executionId?: string | undefined;
	readonly goalId?: string | undefined;
	readonly kind:
		| "watcher.triggered"
		| "human.intervened"
		| "action_policy.status"
		| "autopilot.status"
		| "node.disconnected";
	readonly payload?: Readonly<Record<string, unknown>> | undefined;
	readonly reason?: string | undefined;
	readonly targetId?: string | undefined;
	readonly targetIds?: readonly string[] | undefined;
}

export interface GoalServiceOptions {
	readonly activeCapabilities?: (() => ReadonlySet<string>) | undefined;
	readonly adapters: GoalAdapterRegistry;
	readonly adminOnlyDeviceGoal?: boolean | undefined;
	readonly notifier: GoalNotifier;
	readonly onGoalUpdated?: ((goal: GoalRecord, event?: GoalEvent) => void) | undefined;
	readonly onSessionStarted?: ((goal: GoalRecord) => Promise<void> | void) | undefined;
	readonly repo: GoalRepository;
	readonly runner: GoalRunner;
}

function deriveGoalTitle(input: GoalCreateInput): string {
	if (input.title !== undefined && input.title.trim().length > 0) {
		return input.title.trim().slice(0, 200);
	}
	const firstLine = input.objective.trim().split(/\r?\n/)[0] ?? input.objective.trim();
	return firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 69)}...`;
}

function formatWatcherWakeupDetail(event: ExternalGoalEvent): string {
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

function formatActionFinishedWakeupDetail(event: ExternalGoalEvent, status: string): string {
	const parts = [
		"action_finished",
		`status=${status}`,
		...(event.executionId === undefined ? [] : [`executionId=${event.executionId}`]),
		...(event.targetId === undefined ? [] : [`target=${event.targetId}`]),
	];
	return event.reason === undefined ? parts.join(" ") : `${parts.join(" ")}: ${event.reason}`;
}

export class GoalService {
	private readonly activeCapabilities: (() => ReadonlySet<string>) | undefined;
	private readonly adapters: GoalAdapterRegistry;
	private readonly adminOnlyDeviceGoal: boolean;
	private readonly notifier: GoalNotifier;
	private readonly onGoalUpdated: GoalServiceOptions["onGoalUpdated"];
	private readonly onSessionStarted: GoalServiceOptions["onSessionStarted"];
	private readonly recovery: GoalRecoveryController;
	private readonly repo: GoalRepository;
	private readonly runner: GoalRunner;

	constructor(options: GoalServiceOptions) {
		this.activeCapabilities = options.activeCapabilities;
		this.adapters = options.adapters;
		this.adminOnlyDeviceGoal = options.adminOnlyDeviceGoal ?? true;
		this.notifier = options.notifier;
		this.onGoalUpdated = options.onGoalUpdated;
		this.onSessionStarted = options.onSessionStarted;
		this.recovery = options.runner.recovery;
		this.repo = options.repo;
		this.runner = options.runner;
	}

	async start(): Promise<readonly GoalRecord[]> {
		return this.runner.recoverOnStartup(this.onSessionStarted);
	}

	async stop(): Promise<void> {
		await this.runner.shutdown();
	}

	private emit(goal: GoalRecord, event?: GoalEvent): void {
		this.onGoalUpdated?.(goal, event);
	}

	private async notify(goal: GoalRecord, event: GoalEvent): Promise<void> {
		try {
			await this.notifier.maybeNotify(goal, event);
		} catch {
			// The notifier reports delivery failures; notification delivery must not fail a
			// goal transition or block unrelated recovery.
		}
	}

	private externalFailureDeps(): GoalExternalFailureDeps {
		return {
			emit: (goal, event) => this.emit(goal, event),
			notify: (goal, event) => this.notify(goal, event),
			recovery: this.recovery,
			repo: this.repo,
			runner: this.runner,
		};
	}

	private requireGoal(goalId: string): GoalRecord {
		const goal = this.repo.get(goalId);
		if (goal === null) {
			throw new GoalServiceError("NOT_FOUND", `Goal not found: ${goalId}`);
		}
		return goal;
	}

	private assertControl(
		caller: GoalCallerIdentity,
		goal: GoalRecord,
		action: "view" | "send" | "pause" | "resume" | "stop" | "takeover" | "emergency_stop",
	): void {
		const decision = authorizeGoalControl(caller, goal, action);
		if (!decision.allowed) {
			throw new GoalServiceError("FORBIDDEN", decision.reason);
		}
	}

	/**
	 * Fast-accept Goal creation: validates auth, persists Goal + dedicated session + initial event,
	 * schedules independent Goal worker, and returns immediately without holding parent chat lock.
	 */
	async startGoal(
		caller: GoalCallerIdentity,
		rawInput: GoalCreateInput,
		options?: GoalStartOptions,
	): Promise<GoalStartResult> {
		const input = goalCreateInputSchema.parse(rawInput);
		const { decision, ownership } = authorizeGoalCreate(caller, input, {
			adminOnlyDeviceGoal: this.adminOnlyDeviceGoal,
		});
		if (!decision.allowed) {
			throw new GoalServiceError("FORBIDDEN", decision.reason);
		}

		if (this.adapters.get(input.adapterKind) === undefined) {
			throw new GoalServiceError("BAD_REQUEST", `Unknown goal adapter: ${input.adapterKind}`);
		}

		const parentSessionId = input.parentSessionId ?? caller.sessionId ?? null;
		if (input.idempotencyKey !== undefined) {
			const replay = this.repo.findByIdempotencyKey(parentSessionId, input.idempotencyKey);
			if (replay !== null) {
				return {
					created: false,
					goalId: replay.id,
					notebookKey: this.repo.ensureNotebookKey(replay),
					sessionId: replay.sessionId,
					status: replay.status,
				};
			}
		}

		if (input.targetId !== undefined) {
			const existingOnTarget = this.repo.listActiveForTarget(input.targetId);
			if (existingOnTarget.length > 0) {
				const conflict = existingOnTarget[0]!;
				throw new GoalServiceError(
					"CONFLICT",
					`Target ${input.targetId} already has active goal ${conflict.id} (${conflict.status})`,
				);
			}
		}

		const budget = goalBudgetSchema.parse(input.budget ?? {});
		const stopPolicy = goalStopPolicySchema.parse(input.stopPolicy ?? {});
		const parentChatObjectId = this.repo.resolveParentChatObjectId(parentSessionId);
		const baseAllowedCapabilities =
			input.allowedCapabilities ?? (input.adapterKind === "device" ? ["device.control"] : []);
		const childAuthChain =
			options?.parentAuthChain === undefined
				? undefined
				: deriveChildAuthChain(options.parentAuthChain, {
						profileId: "goal",
						surface: "goal",
						retainAdmin: true,
						requestedCapabilities: DEFAULT_GOAL_CAPABILITIES,
					});
		const allowedCapabilities =
			childAuthChain === undefined
				? baseAllowedCapabilities
				: baseAllowedCapabilities.filter((capability) => capability !== "device.shell");

		const { created, goal } = this.repo.create({
			adapterKind: input.adapterKind,
			allowedCapabilities,
			...(childAuthChain === undefined
				? {}
				: { authChainSnapshotJson: serializeAuthChainJson(childAuthChain) }),
			budget,
			checklist: input.checklist ?? [],
			constraints: input.constraints ?? [],
			...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
			...(input.notebook === undefined ? {} : { notebook: input.notebook }),
			objective: input.objective,
			ownership,
			parentChatObjectId,
			parentSessionId,
			stage: input.stage ?? "initializing",
			stopPolicy,
			targetId: input.targetId ?? null,
			title: deriveGoalTitle(input),
		});

		if (created) {
			this.emit(goal);
			await this.onSessionStarted?.(goal);
			this.runner.schedule(goal.id, 0);
		}

		return {
			created,
			goalId: goal.id,
			notebookKey: this.repo.ensureNotebookKey(goal),
			sessionId: goal.sessionId,
			status: goal.status,
		};
	}

	listGoals(caller: GoalCallerIdentity, input?: GoalListInput): readonly GoalRecord[] {
		const all = this.repo.list(input);
		if (isVerifiedGoalAdmin(caller)) return all;
		return all.filter((goal) => isGoalOwner(caller, goal) || isParentSessionObserver(caller, goal));
	}

	getGoal(caller: GoalCallerIdentity, goalId: string): GoalRecord {
		const goal = this.requireGoal(goalId);
		this.assertControl(caller, goal, "view");
		return goal;
	}

	listEvents(
		caller: GoalCallerIdentity,
		goalId: string,
		afterSeq = 0,
		limit = 100,
		tail = false,
	): readonly GoalEvent[] {
		const goal = this.requireGoal(goalId);
		this.assertControl(caller, goal, "view");
		return this.repo.listEvents(goal.id, afterSeq, limit, tail);
	}

	listStepEvents(caller: GoalCallerIdentity, goalId: string, limit = 20): readonly GoalEvent[] {
		const goal = this.requireGoal(goalId);
		this.assertControl(caller, goal, "view");
		return this.repo.listRecentStepEvents(goal.id, limit);
	}

	async sendToGoal(
		caller: GoalCallerIdentity,
		input: GoalSendInput,
	): Promise<{
		readonly duplicate: boolean;
		readonly event: GoalEvent;
		readonly goal: GoalRecord;
	}> {
		const goal = this.requireGoal(input.goalId);
		this.assertControl(caller, goal, "send");
		if (TERMINAL_GOAL_STATUSES.has(goal.status)) {
			throw new GoalServiceError("CONFLICT", `Goal ${goal.id} is already ${goal.status}`);
		}

		const { duplicate, event } = this.repo.appendEvent(goal.id, {
			actorId: caller.userId ?? caller.platformId ?? null,
			actorKind: caller.chatKind === "webui" ? "admin" : "user",
			eventType: "steer_received",
			...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
			payload: { message: input.message, mode: input.mode },
		});

		if (duplicate) {
			return { duplicate: true, event, goal };
		}

		let updatedGoal = goal;
		if (input.mode === "update_objective") {
			const updated = this.repo.transition(goal.id, goal.version, {
				objective: input.message,
			});
			if (updated !== null) updatedGoal = updated.goal;
		}

		this.runner.enqueueMessage(updatedGoal.id, `[${input.mode}] ${input.message}`);
		this.emit(updatedGoal, event);

		if (
			updatedGoal.status === "running" ||
			updatedGoal.status === "waiting" ||
			updatedGoal.status === "pending"
		) {
			this.runner.schedule(updatedGoal.id, 0);
		}

		return { duplicate: false, event, goal: updatedGoal };
	}

	async pauseGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
		const goal = this.requireGoal(input.goalId);
		this.assertControl(caller, goal, "pause");
		if (goal.status === "paused") return goal;
		if (TERMINAL_GOAL_STATUSES.has(goal.status)) {
			throw new GoalServiceError("CONFLICT", `Goal ${goal.id} is already ${goal.status}`);
		}

		const reason = input.reason ?? "paused_by_user";
		this.runner.abortInFlight(goal.id, reason);
		const adapter = this.adapters.get(goal.adapterKind);

		const latest = this.requireGoal(goal.id);
		if (latest.status === "paused" || TERMINAL_GOAL_STATUSES.has(latest.status)) {
			return latest;
		}
		const updated = this.repo.transition(
			latest.id,
			latest.version,
			{
				activeExecutionId: null,
				checkpoint: cancelPendingGoalRecovery(latest.checkpoint),
				nextRunAt: null,
				status: "paused",
			},
			{
				actorId: caller.userId ?? caller.platformId ?? null,
				actorKind: caller.chatKind === "webui" ? "admin" : "user",
				eventType: "pause_requested",
				...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
				payload: { reason },
			},
		);
		const result = updated?.goal ?? this.requireGoal(goal.id);
		this.emit(result, updated?.event);
		await adapter?.onPause?.(goal, reason);
		return result;
	}

	async resumeGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
		const goal = this.requireGoal(input.goalId);
		this.assertControl(caller, goal, "resume");
		if (TERMINAL_GOAL_STATUSES.has(goal.status)) {
			throw new GoalServiceError("CONFLICT", `Goal ${goal.id} is already ${goal.status}`);
		}
		if (goal.status === "cancelling") {
			throw new GoalServiceError("CONFLICT", `Goal ${goal.id} is already cancelling`);
		}
		if (goal.status === "running" || goal.status === "pending") return goal;

		if (this.activeCapabilities !== undefined) {
			const capCheck = verifyGoalCapabilities(goal, this.activeCapabilities());
			if (!capCheck.allowed) {
				throw new GoalServiceError("FORBIDDEN", capCheck.reason);
			}
		}

		const reason = input.reason ?? "resumed_by_user";
		const updated = this.repo.transition(
			goal.id,
			goal.version,
			{
				checkpoint: prepareManualResumeCheckpoint(goal.checkpoint, goal.failureReason),
				failureReason: null,
				nextRunAt: new Date().toISOString(),
				status: "waiting",
				usage: {
					...goal.usage,
					consecutiveFailures: 0,
					stagnantObservations: 0,
				},
			},
			{
				actorId: caller.userId ?? caller.platformId ?? null,
				actorKind: caller.chatKind === "webui" ? "admin" : "user",
				eventType: "resume_requested",
				...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
				payload: { reason },
			},
		);
		const result = updated?.goal ?? this.requireGoal(goal.id);
		this.emit(result, updated?.event);
		await this.onSessionStarted?.(result);
		this.runner.schedule(result.id, 0);
		return result;
	}

	async stopGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
		const goal = this.requireGoal(input.goalId);
		const emergency = input.emergency === true;
		this.assertControl(caller, goal, emergency ? "emergency_stop" : "stop");
		if (TERMINAL_GOAL_STATUSES.has(goal.status)) return goal;

		const reason = input.reason ?? (emergency ? "emergency_stop" : "stopped_by_user");
		this.runner.abortInFlight(goal.id, reason);

		let current = this.requireGoal(goal.id);
		if (current.status !== "cancelling" && !TERMINAL_GOAL_STATUSES.has(current.status)) {
			const cancelling = this.repo.transition(current.id, current.version, {
				checkpoint: clearGoalRecovery(current.checkpoint),
				nextRunAt: null,
				status: "cancelling",
			});
			if (cancelling !== null) current = cancelling.goal;
		}

		const adapter = this.adapters.get(current.adapterKind);
		let cleanupError: unknown;
		try {
			await adapter?.onStop?.(current, emergency, reason);
		} catch (error) {
			// The Goal must still leave the non-terminal state; surface cleanup failure after the
			// cancellation is recorded so a transient device RPC cannot strand it in `cancelling`.
			cleanupError = error;
		}

		const latest = this.requireGoal(goal.id);
		if (TERMINAL_GOAL_STATUSES.has(latest.status)) return latest;
		const cancelled = this.repo.transition(
			latest.id,
			latest.version,
			{
				activeExecutionId: null,
				activeJobId: null,
				checkpoint: clearGoalRecovery(latest.checkpoint),
				failureReason: reason,
				nextRunAt: null,
				status: "cancelled",
			},
			{
				actorId: caller.userId ?? caller.platformId ?? null,
				actorKind: caller.chatKind === "webui" ? "admin" : "user",
				eventType: "cancelled",
				...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
				payload: {
					emergency,
					reason,
					...(cleanupError === undefined
						? {}
						: {
								cleanupError:
									cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
							}),
				},
			},
		);
		const result = cancelled?.goal ?? this.requireGoal(goal.id);
		this.emit(result, cancelled?.event);
		if (cancelled?.event !== undefined) {
			await this.notify(result, cancelled.event);
		}
		if (cleanupError !== undefined) {
			throw cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError));
		}
		return result;
	}

	async humanTakeover(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
		const goal = this.requireGoal(input.goalId);
		this.assertControl(caller, goal, "takeover");
		if (TERMINAL_GOAL_STATUSES.has(goal.status)) return goal;
		return this.applyHumanTakeover(goal, input.reason ?? "human_takeover", caller);
	}

	private async applyHumanTakeover(
		goal: GoalRecord,
		reason: string,
		caller?: GoalCallerIdentity,
	): Promise<GoalRecord> {
		this.runner.abortInFlight(goal.id, reason);
		const adapter = this.adapters.get(goal.adapterKind);

		const latest = this.requireGoal(goal.id);
		if (TERMINAL_GOAL_STATUSES.has(latest.status)) return latest;
		const nextStatus = latest.stopPolicy.pauseOnHumanTakeover ? "paused" : "needs_attention";
		const checkpoint =
			latest.stopPolicy.autoRecover?.enabled === true
				? recordFatalGoalRecovery(latest.checkpoint, reason, Date.now())
				: cancelPendingGoalRecovery(latest.checkpoint);
		const updated = this.repo.transition(
			latest.id,
			latest.version,
			{
				activeExecutionId: null,
				checkpoint,
				nextRunAt: null,
				status: nextStatus,
			},
			{
				actorId: caller?.userId ?? caller?.platformId ?? null,
				actorKind: caller === undefined ? "device" : caller.chatKind === "webui" ? "admin" : "user",
				eventType: "human_intervened",
				payload: { nextStatus, reason },
			},
		);
		const result = updated?.goal ?? this.requireGoal(goal.id);
		this.emit(result, updated?.event);
		if (updated?.event !== undefined) {
			await this.notify(result, updated.event);
		}
		await adapter?.onPause?.(goal, reason);
		return result;
	}

	/**
	 * Handles asynchronous external/device events (watchers, human takeover, action-policy status,
	 * node disconnects) without granting admin privileges to the event producer.
	 */
	async handleExternalEvent(event: ExternalGoalEvent): Promise<void> {
		const targets =
			event.goalId !== undefined
				? [this.repo.get(event.goalId)].filter((g): g is GoalRecord => g !== null)
				: event.targetId !== undefined
					? this.repo.listActiveForTarget(event.targetId)
					: (event.targetIds ?? []).flatMap((tid) => this.repo.listActiveForTarget(tid));

		for (const goal of targets) {
			if (!ACTIVE_GOAL_STATUSES.has(goal.status)) continue;

			if (event.kind === "action_policy.status" || event.kind === "autopilot.status") {
				// Ignore stale executionId from superseded local action-policy loops.
				if (
					goal.activeExecutionId !== null &&
					event.executionId !== undefined &&
					event.executionId !== goal.activeExecutionId
				) {
					continue;
				}
				const status = typeof event.payload?.status === "string" ? event.payload.status : undefined;
				if (status === "human_yield" || status === "human_takeover") {
					await this.applyHumanTakeover(goal, event.reason ?? "device_human_yield");
					continue;
				}
				if (status === "failed" || status === "budget_exhausted") {
					await handleActionPolicyTerminalFailure(this.externalFailureDeps(), goal, {
						executionId: event.executionId,
						payload: event.payload,
						reason: event.reason,
						status,
					});
					continue;
				}
				if (status === "stopped" || status === "completed") {
					const cleared = this.repo.transition(
						goal.id,
						goal.version,
						{ activeExecutionId: null },
						{
							actorKind: "device",
							eventType: "action_finished",
							payload: { executionId: event.executionId, status, ...event.payload },
						},
					);
					if (cleared !== null) {
						this.emit(cleared.goal, cleared.event);
						if (cleared.goal.status === "waiting" || cleared.goal.status === "running") {
							this.runner.notifyExternalWakeup(
								cleared.goal.id,
								formatActionFinishedWakeupDetail(event, status),
							);
						}
					}
				}
				continue;
			}

			if (event.kind === "human.intervened") {
				await this.applyHumanTakeover(goal, event.reason ?? "human_input_detected");
				continue;
			}

			if (event.kind === "watcher.triggered") {
				const occurredAtMs =
					typeof event.payload?.occurredAtMs === "number" ? event.payload.occurredAtMs : undefined;
				const watcherId =
					typeof event.payload?.watcherId === "string" ? event.payload.watcherId : undefined;
				const eventToken =
					event.eventSeq !== undefined
						? `seq:${event.eventSeq}`
						: occurredAtMs === undefined
							? undefined
							: `at:${occurredAtMs}:${watcherId ?? "any"}`;
				const idempotencyKey =
					eventToken === undefined
						? undefined
						: `watcher:${goal.id}:${event.targetId ?? "any"}:${eventToken}`;
				const { duplicate, event: recorded } = this.repo.appendEvent(goal.id, {
					actorKind: "device",
					eventType: "watcher_triggered",
					...(idempotencyKey === undefined ? {} : { idempotencyKey }),
					payload: {
						...(event.eventSeq === undefined ? {} : { eventSeq: event.eventSeq }),
						...(event.targetId === undefined ? {} : { targetId: event.targetId }),
						...event.payload,
					},
				});
				if (!duplicate) {
					this.emit(goal, recorded);
					if (goal.status === "waiting" || goal.status === "running") {
						this.runner.notifyExternalWakeup(goal.id, formatWatcherWakeupDetail(event));
					}
				}
				continue;
			}

			if (event.kind === "node.disconnected") {
				await handleDeviceNodeDisconnect(this.externalFailureDeps(), goal.id, {
					payload: event.payload,
					reason: event.reason,
				});
			}
		}
	}

	async deliverTaskWakeup(input: {
		readonly goalSessionId: string;
		readonly message: string;
		readonly taskIds: readonly string[];
	}): Promise<void> {
		const goal = this.repo.getBySessionId(input.goalSessionId);
		if (goal === null || TERMINAL_GOAL_STATUSES.has(goal.status)) return;
		const { duplicate, event } = this.repo.appendEvent(goal.id, {
			actorKind: "system",
			eventType: "steer_received",
			idempotencyKey: `task-wakeup:${[...input.taskIds].toSorted().join(",")}`,
			payload: { message: input.message, mode: "add_context", taskIds: input.taskIds },
		});
		if (duplicate) return;
		this.runner.enqueueMessage(goal.id, input.message);
		this.emit(goal, event);
		if (ACTIVE_GOAL_STATUSES.has(goal.status)) this.runner.schedule(goal.id, 0);
	}
}
