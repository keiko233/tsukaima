import { randomUUID } from "node:crypto";
import type {
	AgentTaskDriver,
	AgentTaskListInput,
	AgentTaskListOutput,
	AgentTaskOutputPage,
	AgentTaskRecord,
	AgentTaskStatus,
	AgentTaskSummary,
} from "@tsukaima/contracts";
import {
	buildRedactedArgsSummary,
	clampInlineGraceMs,
	currentAgentId,
	deriveTaskIdempotencyKey,
	formatSymbolicFutureHandle,
	isActiveTaskStatus,
	isTerminalTaskStatus,
	serializeAuthChainJson,
	type AuthChain,
} from "@tsukaima/core";
import type {
	PluginToolTaskExecutionRequest,
	PluginToolTaskExecutorPort,
	ToolContentPart,
} from "@tsukaima/sdk";
import type { Logger } from "../../logging.ts";
import {
	toTaskRecord,
	toTaskSummary,
	type AgentTaskRow,
	type AgentTaskStore,
} from "./agent-task-store.ts";
import { AgentTaskError, assertCanReadTask, canReadTask } from "./task-auth.ts";
import {
	cancelTaskOp,
	drainAndPersistShutdownOp,
	retryTaskAdminOp,
	supplyInputOp,
	waitForTasksOp,
	type TaskControlPort,
} from "./task-control-operations.ts";
import {
	createTaskReporter,
	raceInlineGraceWindow,
	runDriverLifecycle,
	runManagedPluginTool,
	type DriverRunnerPort,
	type InlineGateEvent,
} from "./task-driver-runner.ts";
import {
	DEFAULT_MAX_ACTIVE_TASKS_GLOBAL,
	DEFAULT_MAX_ACTIVE_TASKS_PER_SESSION,
	DEFAULT_MAX_TASK_DURATION_MS,
	toTaskSurface,
	type ActiveTaskRuntime,
	type AgentTaskManagerOptions,
	type ExecuteManagedTaskInput,
	type ManagedTaskOutcome,
	type ManagedTaskResult,
	type TaskReconcileHandler,
	type TaskReplayLauncher,
} from "./task-manager-types.ts";
import type { TaskOutputArtifacts } from "./task-output-artifacts.ts";
import type { TaskWakeupDispatcher } from "./task-wakeup-dispatcher.ts";

export {
	DEFAULT_MAX_ACTIVE_TASKS_GLOBAL,
	DEFAULT_MAX_ACTIVE_TASKS_PER_SESSION,
	DEFAULT_MAX_TASK_DURATION_MS,
	type AgentTaskManagerOptions,
	type ExecuteManagedTaskInput,
	type ManagedTaskOutcome,
	type ManagedTaskResult,
	type TaskReconcileHandler,
	type TaskReplayLauncher,
};

/**
 * Unified execution manager for explicitly opted-in blocking/async agent tasks.
 * Separates `turnWaitSignal` from `taskExecutionSignal`, enforces per-session and global quotas,
 * handles `waiting_input` slot handoff, and coordinates coalesced wakeups and shutdown drain.
 */
export class AgentTaskManager implements PluginToolTaskExecutorPort {
	readonly #artifacts: TaskOutputArtifacts;
	readonly #audit: AgentTaskManagerOptions["audit"];
	readonly #logger: Logger;
	readonly #maxActiveGlobal: number;
	readonly #maxActivePerSession: number;
	readonly #now: () => number;
	readonly #onSessionHasActiveTasks: AgentTaskManagerOptions["onSessionHasActiveTasks"];
	readonly #onTaskUpdated: AgentTaskManagerOptions["onTaskUpdated"];
	readonly #resolveAuthChain: AgentTaskManagerOptions["resolveAuthChain"];
	readonly #resolveOriginRunId: AgentTaskManagerOptions["resolveOriginRunId"];
	readonly #store: AgentTaskStore;
	#wakeup: TaskWakeupDispatcher | undefined;

	readonly #active = new Map<string, ActiveTaskRuntime>();
	readonly #activeSummaries = new Map<string, AgentTaskSummary>();
	readonly #sessionActiveCount = new Map<string, number>();
	readonly #waitListeners = new Map<string, Set<() => void>>();
	readonly #reconcilers = new Map<AgentTaskDriver, TaskReconcileHandler>();
	readonly #replayLaunchers = new Map<AgentTaskDriver, TaskReplayLauncher>();
	#computeSlotsUsed = 0;
	#draining = false;

	constructor(options: AgentTaskManagerOptions) {
		this.#artifacts = options.artifacts;
		this.#audit = options.audit;
		this.#logger = options.logger.child("tsukaima::server::agent-tasks");
		this.#maxActiveGlobal = options.maxActiveGlobal ?? DEFAULT_MAX_ACTIVE_TASKS_GLOBAL;
		this.#maxActivePerSession = options.maxActivePerSession ?? DEFAULT_MAX_ACTIVE_TASKS_PER_SESSION;
		this.#now = options.now ?? Date.now;
		this.#onSessionHasActiveTasks = options.onSessionHasActiveTasks;
		this.#onTaskUpdated = options.onTaskUpdated;
		this.#resolveAuthChain = options.resolveAuthChain;
		this.#resolveOriginRunId = options.resolveOriginRunId;
		this.#store = options.store;
		this.#wakeup = options.wakeup;
	}

	#controlPort(): TaskControlPort {
		return {
			active: this.#active,
			audit: this.#audit,
			cleanupRuntime: (taskId, runtime) => this.#cleanupActiveRuntime(taskId, runtime),
			getWakeup: () => this.#wakeup,
			notifyWaiters: (taskId) => this.#notifyWaiters(taskId),
			now: this.#now,
			reconcilers: this.#reconcilers,
			replayLaunchers: this.#replayLaunchers,
			store: this.#store,
			trackSummary: (row, previousStatus) => this.#trackSummary(row, previousStatus),
			tryAcquireComputeSlot: () => {
				if (this.#computeSlotsUsed >= this.#maxActiveGlobal) return false;
				this.#computeSlotsUsed += 1;
				return true;
			},
			waitListeners: this.#waitListeners,
		};
	}

	#runnerPort(): DriverRunnerPort {
		return {
			artifacts: this.#artifacts,
			cleanupRuntime: (taskId, runtime) => this.#cleanupActiveRuntime(taskId, runtime),
			getWakeup: () => this.#wakeup,
			notifyWaiters: (taskId) => this.#notifyWaiters(taskId),
			now: this.#now,
			onSessionHasActiveTasks: this.#onSessionHasActiveTasks,
			releaseComputeSlot: (runtime) => {
				if (!runtime.holdsComputeSlot) return;
				runtime.holdsComputeSlot = false;
				this.#computeSlotsUsed = Math.max(0, this.#computeSlotsUsed - 1);
			},
			store: this.#store,
			trackSummary: (row) => this.#trackSummary(row),
		};
	}

	setWakeupDispatcher(dispatcher: TaskWakeupDispatcher): void {
		this.#wakeup = dispatcher;
	}

	registerReconciler(driver: AgentTaskDriver, handler: TaskReconcileHandler): void {
		this.#reconcilers.set(driver, handler);
	}

	getReconciler(driver: AgentTaskDriver): TaskReconcileHandler | undefined {
		return this.#reconcilers.get(driver);
	}

	registerReplayLauncher(driver: AgentTaskDriver, launcher: TaskReplayLauncher): void {
		this.#replayLaunchers.set(driver, launcher);
	}

	hasLiveInputWaiter(taskId: string): boolean {
		return this.#active.get(taskId)?.inputWaiter !== undefined;
	}

	listActiveTaskSummaries(): readonly AgentTaskSummary[] {
		return [...this.#activeSummaries.values()];
	}

	listActiveSummariesForDurableConversation(durableConversationId: string): AgentTaskSummary[] {
		const out: AgentTaskSummary[] = [];
		for (const summary of this.#activeSummaries.values()) {
			if (this.#active.get(summary.id)?.ownerDurableConversationId === durableConversationId) {
				out.push(summary);
			}
		}
		return out;
	}

	runManagedTool(request: PluginToolTaskExecutionRequest): Promise<{
		readonly isError?: boolean;
		readonly output: ToolContentPart[];
	}> {
		return runManagedPluginTool(
			{
				executeManaged: (input) => this.executeManaged(input),
				resolveAuthChain: this.#resolveAuthChain,
				resolveOriginRunId: this.#resolveOriginRunId,
			},
			request,
		);
	}

	async executeManaged(input: ExecuteManagedTaskInput): Promise<ManagedTaskOutcome> {
		let releaseOnceCalled = false;
		const releaseSemaphoreSafe = (): void => {
			if (releaseOnceCalled) return;
			releaseOnceCalled = true;
			input.releaseToolSemaphore?.();
		};
		if (this.#draining) {
			releaseSemaphoreSafe();
			throw new AgentTaskError("server_draining", "Server is shutting down; new tasks rejected");
		}
		const surface = toTaskSurface(input.authChain.surface);
		if (surface === undefined) {
			releaseSemaphoreSafe();
			throw new AgentTaskError(
				"surface_isolated",
				`Managed tasks are forbidden on surface "${input.authChain.surface}"`,
			);
		}
		if (
			input.authChain.tainted &&
			(input.sideEffect === "mutating" ||
				input.driver === "mcp_native" ||
				input.driver === "mcp_detached" ||
				input.authChain.principal.isAdmin)
		) {
			releaseSemaphoreSafe();
			throw new AgentTaskError(
				"tainted_chain_denied",
				"Tainted AuthChain cannot spawn mutating, MCP, or admin background tasks",
			);
		}
		const resolvedOwner = await this.#store.resolveCanonicalOwnerSession(
			input.ownerDurableConversationId,
		);
		if (resolvedOwner === undefined) {
			releaseSemaphoreSafe();
			throw new AgentTaskError(
				"session_not_found",
				`No durable conversation found for "${input.ownerDurableConversationId}"`,
			);
		}
		const idempotencyKey = deriveTaskIdempotencyKey({
			canonicalName: input.canonicalName,
			explicitKey: input.explicitIdempotencyKey,
			originRunId: input.originRunId,
			originToolCallId: input.originToolCallId,
			ownerSessionId: resolvedOwner.ownerSessionId,
		});
		const existing = await this.#store.findByIdempotencyKey(
			resolvedOwner.ownerSessionId,
			idempotencyKey,
		);
		if (existing !== undefined) {
			releaseSemaphoreSafe();
			return this.#dedupOutcome(existing);
		}
		const currentSessionCount = this.#sessionActiveCount.get(resolvedOwner.ownerSessionId) ?? 0;
		if (
			currentSessionCount >= this.#maxActivePerSession ||
			this.#computeSlotsUsed >= this.#maxActiveGlobal
		) {
			releaseSemaphoreSafe();
			throw new AgentTaskError(
				"task_quota_exceeded",
				`Active task quota reached (session=${currentSessionCount}/${this.#maxActivePerSession}, global=${this.#computeSlotsUsed}/${this.#maxActiveGlobal})`,
			);
		}

		const nowMs = this.#now();
		const inlineGraceMs = clampInlineGraceMs(surface, input.blockingMode, input.inlineGraceMs);
		const maxDurationMs = Math.max(
			1_000,
			Math.min(3_600_000, Math.floor(input.maxDurationMs ?? DEFAULT_MAX_TASK_DURATION_MS)),
		);
		const taskId = `tsk_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const created = await this.#store.createTask({
			argsSummary: buildRedactedArgsSummary(input.args),
			authChainSnapshotJson: serializeAuthChainJson(input.authChain),
			blockingMode: input.blockingMode,
			cancelOnParentInterrupt: input.cancelOnParentInterrupt === true,
			canonicalName: input.canonicalName,
			deadlineAtMs: nowMs + maxDurationMs,
			driver: input.driver,
			id: taskId,
			idempotencyKey,
			inlineGraceMs,
			maxDurationMs,
			nowMs,
			originMessageSeq: resolvedOwner.originMessageSeq,
			originRunId: input.originRunId ?? null,
			originToolCallId: input.originToolCallId ?? null,
			ownerAgentId: currentAgentId(input.authChain) ?? null,
			ownerDurableConversationId: resolvedOwner.ownerDurableConversationId,
			ownerPrincipalId: input.authChain.tainted ? null : input.authChain.principal.id,
			ownerSessionId: resolvedOwner.ownerSessionId,
			ownerSurface: surface,
			parentTaskId: input.parentTaskId ?? null,
			replayPayloadJson:
				input.replayPayload === undefined || input.replayPayload === null
					? null
					: JSON.stringify(input.replayPayload),
			rootConversationId: resolvedOwner.rootConversationId,
			serverId: input.serverId ?? null,
			sideEffect: input.sideEffect,
			toolName: input.toolName,
			traceId: input.traceId ?? `trace_${randomUUID().slice(0, 12)}`,
			wakeupPolicy: input.wakeupPolicy ?? "auto_wake",
		});

		const running = (await this.#store.markRunning(taskId, this.#now())) ?? created;
		this.#sessionActiveCount.set(resolvedOwner.ownerSessionId, currentSessionCount + 1);
		this.#computeSlotsUsed += 1;
		this.#trackSummary(running);

		const controller = new AbortController();
		const timer = setTimeout(() => void this.#handleTimeout(taskId), maxDurationMs);
		timer.unref?.();

		let resolveInlineGate!: (event: InlineGateEvent) => void;
		const inlineGate = new Promise<InlineGateEvent>((resolve) => {
			resolveInlineGate = resolve;
		});

		const runtime: ActiveTaskRuntime = {
			cancelOnParentInterrupt: input.cancelOnParentInterrupt === true,
			controller,
			detached: false,
			driver: input.driver,
			externalTaskId: undefined,
			holdsComputeSlot: true,
			inputWaiter: undefined,
			ownerDurableConversationId: resolvedOwner.ownerDurableConversationId,
			ownerSessionId: resolvedOwner.ownerSessionId,
			promise: Promise.resolve(),
			releaseToolSemaphore: releaseSemaphoreSafe,
			sideEffect: input.sideEffect,
			timer,
		};
		this.#active.set(taskId, runtime);

		const runnerPort = this.#runnerPort();
		const reporter = createTaskReporter(runnerPort, taskId, runtime, resolveInlineGate);

		if (input.blockingMode === "always_async") {
			// Mark detached BEFORE launching the driver so synchronous/microtask settlements or
			// `requestInput` calls always observe `detached === 1` and enqueue a durable wakeup.
			const detachedRow = await this.#detachTask(taskId, runtime);
			runtime.promise = runDriverLifecycle(
				runnerPort,
				taskId,
				runtime,
				input,
				reporter,
				resolveInlineGate,
			);
			return {
				handle: formatSymbolicFutureHandle({
					blockingMode: "always_async",
					inlineGraceMs: 0,
					maxDurationMs,
					sideEffect: input.sideEffect,
					status: detachedRow?.status ?? "running",
					surface,
					taskId,
					toolName: input.toolName,
				}),
				mode: "detached",
				taskId,
			};
		}

		runtime.promise = runDriverLifecycle(
			runnerPort,
			taskId,
			runtime,
			input,
			reporter,
			resolveInlineGate,
		);

		const raceResult = await raceInlineGraceWindow(
			inlineGate,
			inlineGraceMs,
			runtime,
			input.turnSignal,
		);
		if (raceResult.kind === "settled" && !runtime.detached) {
			return { mode: "inline", result: raceResult.result, taskId };
		}
		if (raceResult.kind === "waiting_input") {
			return {
				handle: formatSymbolicFutureHandle({
					blockingMode: input.blockingMode,
					inlineGraceMs,
					inputRequest: raceResult.request,
					maxDurationMs,
					sideEffect: input.sideEffect,
					status: "waiting_input",
					surface,
					taskId,
					toolName: input.toolName,
				}),
				mode: "detached",
				taskId,
			};
		}

		const detachedRow = await this.#detachTask(taskId, runtime);
		if (detachedRow === undefined) {
			const settledGate = await inlineGate;
			if (settledGate.kind === "settled") {
				return { mode: "inline", result: settledGate.result, taskId };
			}
		}
		return {
			handle: formatSymbolicFutureHandle({
				blockingMode: input.blockingMode,
				inlineGraceMs,
				maxDurationMs,
				sideEffect: input.sideEffect,
				status: detachedRow?.status ?? "running",
				surface,
				taskId,
				toolName: input.toolName,
			}),
			mode: "detached",
			taskId,
		};
	}

	#dedupOutcome(existing: AgentTaskRow): ManagedTaskOutcome {
		if (isTerminalTaskStatus(existing.status)) {
			const summary = toTaskRecord(existing).resultSummary;
			return {
				mode: "inline",
				result: {
					isError: existing.status !== "completed",
					output: [
						{
							text: JSON.stringify(
								summary ?? {
									errorCode: existing.errorCode,
									errorMessage: existing.errorMessage,
									status: existing.status,
									taskId: existing.id,
								},
							),
							type: "text",
						},
					],
				},
				taskId: existing.id,
			};
		}
		const rec = toTaskRecord(existing);
		return {
			handle: formatSymbolicFutureHandle({
				blockingMode: existing.blockingMode,
				inlineGraceMs: existing.inlineGraceMs,
				...(rec.inputRequest === null ? {} : { inputRequest: rec.inputRequest }),
				maxDurationMs: existing.maxDurationMs,
				sideEffect: existing.sideEffect,
				status: existing.status,
				surface: existing.ownerSurface,
				taskId: existing.id,
				toolName: existing.toolName,
			}),
			mode: "detached",
			taskId: existing.id,
		};
	}

	async #detachTask(taskId: string, runtime: ActiveTaskRuntime): Promise<AgentTaskRow | undefined> {
		const row = await this.#store.markDetached(taskId, { nowMs: this.#now() });
		if (row === undefined) return undefined;
		runtime.detached = true;
		this.#trackSummary(row);
		await this.#audit?.({
			action: "agent_task.detached",
			actorId: row.ownerPrincipalId ?? "system",
			actorKind: "agent",
			payload: { driver: row.driver, sessionId: row.ownerSessionId, toolName: row.toolName },
			result: "ok",
			targetId: taskId,
			targetKind: "agent-task",
		});
		void Promise.resolve(this.#onSessionHasActiveTasks?.(runtime.ownerDurableConversationId)).catch(
			() => undefined,
		);
		return row;
	}

	async #handleTimeout(taskId: string): Promise<void> {
		const runtime = this.#active.get(taskId);
		if (runtime === undefined) return;
		if (runtime.inputWaiter !== undefined) {
			const waiter = runtime.inputWaiter;
			runtime.inputWaiter = undefined;
			waiter.reject(new AgentTaskError("task_timeout", "Timed out waiting for input"));
		}
		runtime.controller.abort(new Error("task_timeout"));
	}

	#cleanupActiveRuntime(taskId: string, runtime: ActiveTaskRuntime): void {
		if (this.#active.get(taskId) !== runtime) return;
		this.#active.delete(taskId);
		if (runtime.holdsComputeSlot) {
			runtime.holdsComputeSlot = false;
			this.#computeSlotsUsed = Math.max(0, this.#computeSlotsUsed - 1);
		}
		const prev = this.#sessionActiveCount.get(runtime.ownerSessionId) ?? 1;
		if (prev <= 1) this.#sessionActiveCount.delete(runtime.ownerSessionId);
		else this.#sessionActiveCount.set(runtime.ownerSessionId, prev - 1);
		runtime.releaseToolSemaphore?.();
	}

	#trackSummary(row: AgentTaskRow, previousStatus?: AgentTaskStatus): void {
		const summary = toTaskSummary(row);
		const priorStatus = previousStatus ?? this.#activeSummaries.get(row.id)?.status;
		if (isActiveTaskStatus(row.status) || row.status === "uncertain") {
			this.#activeSummaries.set(row.id, summary);
		} else {
			this.#activeSummaries.delete(row.id);
		}
		try {
			this.#onTaskUpdated?.(summary, priorStatus);
		} catch (error) {
			this.#logger.debug("task update listener failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#notifyWaiters(taskId: string): void {
		const listeners = this.#waitListeners.get(taskId);
		if (listeners === undefined) return;
		for (const listener of Array.from(listeners)) {
			try {
				listener();
			} catch {}
		}
	}

	async getTaskForCaller(
		callerChain: AuthChain,
		callerSessionId: string,
		taskId: string,
	): Promise<AgentTaskRecord | undefined> {
		const row = await this.#store.getRawById(taskId);
		if (row === undefined) return undefined;
		assertCanReadTask(callerChain, callerSessionId, row);
		return toTaskRecord(row);
	}

	async listTasksForCaller(
		callerChain: AuthChain,
		callerSessionId: string,
		query: {
			readonly includeTerminal?: boolean | undefined;
			readonly limit?: number | undefined;
			readonly status?: AgentTaskRow["status"] | undefined;
		} = {},
	): Promise<AgentTaskSummary[]> {
		const statuses =
			query.status !== undefined
				? [query.status]
				: query.includeTerminal === true
					? undefined
					: (["queued", "running", "waiting_input", "uncertain"] as const);
		const rows = await this.#store.listTasks({
			limit: query.limit ?? 50,
			sessionId: callerSessionId,
			statuses,
		});
		return rows.filter((row) => canReadTask(callerChain, callerSessionId, row)).map(toTaskSummary);
	}

	async listTasksAdmin(input: AgentTaskListInput = {}): Promise<AgentTaskListOutput> {
		const rows = await this.#store.listTasks({
			driver: input?.driver,
			limit: input?.limit ?? 50,
			sessionId: input?.sessionId,
			statuses: input?.statuses,
		});
		const linkedAgents =
			input?.includeLinkedAgents === true
				? await this.#store.listLinkedAgentsProjection(input.sessionId, 20)
				: [];
		return { linkedAgents, tasks: rows.map(toTaskSummary) };
	}

	async readTaskOutputForCaller(
		callerChain: AuthChain,
		callerSessionId: string,
		input: {
			readonly taskId: string;
			readonly offset?: number | undefined;
			readonly limit?: number | undefined;
		},
	): Promise<AgentTaskOutputPage> {
		const row = await this.#store.getRawById(input.taskId);
		if (row === undefined)
			throw new AgentTaskError("task_not_found", `Unknown task ${input.taskId}`);
		assertCanReadTask(callerChain, callerSessionId, row);
		return await this.#artifacts.readOutputPage({
			artifactPath: row.resultArtifactPath,
			limit: input.limit,
			offset: input.offset,
			taskId: row.id,
		});
	}

	async readTaskOutputAdmin(input: {
		readonly taskId: string;
		readonly offset?: number | undefined;
		readonly limit?: number | undefined;
	}): Promise<AgentTaskOutputPage> {
		const row = await this.#store.getRawById(input.taskId);
		if (row === undefined)
			throw new AgentTaskError("task_not_found", `Unknown task ${input.taskId}`);
		return await this.#artifacts.readOutputPage({
			artifactPath: row.resultArtifactPath,
			limit: input.limit,
			offset: input.offset,
			taskId: row.id,
		});
	}

	cancelTask(input: Parameters<typeof cancelTaskOp>[1]): Promise<AgentTaskRecord> {
		return cancelTaskOp(this.#controlPort(), input);
	}

	supplyInput(input: Parameters<typeof supplyInputOp>[1]): Promise<AgentTaskRecord> {
		return supplyInputOp(this.#controlPort(), input);
	}

	retryTaskAdmin(taskId: string): Promise<AgentTaskRecord> {
		return retryTaskAdminOp(this.#controlPort(), taskId);
	}

	waitForTasks(input: Parameters<typeof waitForTasksOp>[1]) {
		return waitForTasksOp(this.#controlPort(), input);
	}

	beginDrain(): void {
		this.#draining = true;
	}

	drainAndPersistShutdown(options?: { readonly graceMs?: number | undefined }): Promise<void> {
		this.#draining = true;
		return drainAndPersistShutdownOp(this.#controlPort(), options);
	}
}
