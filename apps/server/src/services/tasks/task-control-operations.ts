import type { AgentTaskDriver, AgentTaskRecord, AgentTaskStatus } from "@tsukaima/contracts";
import {
	isTerminalTaskStatus,
	parseAuthChainSnapshot,
	rehydrateAuthChain,
	scrubSensitiveValue,
	type AuthChain,
} from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import { toTaskRecord, type AgentTaskRow, type AgentTaskStore } from "./agent-task-store.ts";
import { AgentTaskError, assertCanControlTask, assertCanReadTask } from "./task-auth.ts";
import {
	MAX_TASK_WAIT_TIMEOUT_MS,
	SERVER_SHUTDOWN_RECONCILE_REASON,
	type ActiveTaskRuntime,
	type TaskReconcileHandler,
	type TaskReplayLauncher,
} from "./task-manager-types.ts";
import type { TaskWakeupDispatcher } from "./task-wakeup-dispatcher.ts";

export interface TaskControlPort {
	readonly active: Map<string, ActiveTaskRuntime>;
	readonly audit: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly cleanupRuntime: (taskId: string, runtime: ActiveTaskRuntime) => void;
	readonly getWakeup: () => TaskWakeupDispatcher | undefined;
	readonly notifyWaiters: (taskId: string) => void;
	readonly now: () => number;
	readonly reconcilers: ReadonlyMap<AgentTaskDriver, TaskReconcileHandler>;
	readonly replayLaunchers: ReadonlyMap<AgentTaskDriver, TaskReplayLauncher>;
	readonly store: AgentTaskStore;
	readonly trackSummary: (row: AgentTaskRow, previousStatus?: AgentTaskStatus) => void;
	readonly tryAcquireComputeSlot: () => boolean;
	readonly waitListeners: Map<string, Set<() => void>>;
}

export async function cancelTaskOp(
	port: TaskControlPort,
	input: {
		readonly callerChain?: AuthChain | undefined;
		readonly callerSessionId?: string | undefined;
		readonly isAdminOverride?: boolean | undefined;
		readonly reason?: string | undefined;
		readonly taskId: string;
	},
): Promise<AgentTaskRecord> {
	const row = await port.store.getRawById(input.taskId);
	if (row === undefined) throw new AgentTaskError("task_not_found", `Unknown task ${input.taskId}`);
	if (input.isAdminOverride !== true) {
		if (input.callerChain === undefined || input.callerSessionId === undefined) {
			throw new AgentTaskError("principal_mismatch_denied", "Caller context required");
		}
		assertCanControlTask(input.callerChain, input.callerSessionId, row);
	}
	if (isTerminalTaskStatus(row.status)) return toTaskRecord(row);

	const runtime = port.active.get(row.id);
	if (runtime !== undefined) {
		if (runtime.inputWaiter !== undefined) {
			const waiter = runtime.inputWaiter;
			runtime.inputWaiter = undefined;
			waiter.reject(new AgentTaskError("cancelled", input.reason ?? "Cancelled"));
		}
		runtime.controller.abort(new Error(input.reason ?? "cancelled"));
	}
	const reconciler = port.reconcilers.get(row.driver);
	if (row.externalTaskId !== null && reconciler?.cancel !== undefined) {
		await reconciler.cancel(row).catch(() => undefined);
	}
	const settled = await port.store.settleTask({
		errorCode: "cancelled",
		errorMessage: input.reason ?? "Cancelled by caller",
		nowMs: port.now(),
		retryable: false,
		status: "cancelled",
		taskId: row.id,
	});
	const finalRow = settled?.row ?? (await port.store.getRawById(row.id)) ?? row;
	port.trackSummary(finalRow, row.status);
	port.notifyWaiters(row.id);
	await port.audit?.({
		action: "agent_task.cancel",
		actorId: input.callerChain?.principal.id ?? "webui-admin",
		actorKind: input.isAdminOverride === true ? "user" : "agent",
		payload: { reason: input.reason ?? "cancelled", sessionId: row.ownerSessionId },
		result: "ok",
		targetId: row.id,
		targetKind: "agent-task",
	});
	return toTaskRecord(finalRow);
}

export async function supplyInputOp(
	port: TaskControlPort,
	input: {
		readonly approved?: boolean | undefined;
		readonly callerChain?: AuthChain | undefined;
		readonly callerSessionId?: string | undefined;
		readonly input?: unknown;
		readonly isAdminOverride?: boolean | undefined;
		readonly taskId: string;
	},
): Promise<AgentTaskRecord> {
	const row = await port.store.getRawById(input.taskId);
	if (row === undefined) throw new AgentTaskError("task_not_found", `Unknown task ${input.taskId}`);
	if (input.isAdminOverride !== true) {
		if (input.callerChain === undefined || input.callerSessionId === undefined) {
			throw new AgentTaskError("principal_mismatch_denied", "Caller context required");
		}
		assertCanControlTask(input.callerChain, input.callerSessionId, row);
	}
	if (row.status !== "waiting_input") {
		throw new AgentTaskError(
			"invalid_task_state",
			`Task "${row.id}" is "${row.status}", not waiting_input`,
		);
	}
	const runtime = port.active.get(row.id);
	if (runtime === undefined || runtime.inputWaiter === undefined) {
		throw new AgentTaskError(
			"task_not_resumable",
			`Task "${row.id}" has no live input waiter (process may have restarted)`,
		);
	}
	if (!runtime.holdsComputeSlot) {
		if (!port.tryAcquireComputeSlot()) {
			throw new AgentTaskError("task_quota_exceeded", "Global compute pool is saturated");
		}
		runtime.holdsComputeSlot = true;
	}
	const resumed = await port.store.markRunning(row.id, port.now());
	if (resumed === undefined) {
		throw new AgentTaskError("invalid_task_state", `Task "${row.id}" could not resume`);
	}
	port.trackSummary(resumed, row.status);
	const waiter = runtime.inputWaiter;
	runtime.inputWaiter = undefined;
	waiter.resolve({
		...(input.approved === undefined ? {} : { approved: input.approved }),
		...(input.input === undefined ? {} : { input: input.input }),
	});
	await port.audit?.({
		action: "agent_task.input_supplied",
		actorId: input.callerChain?.principal.id ?? "webui-admin",
		actorKind: input.isAdminOverride === true ? "user" : "agent",
		payload: {
			approved: input.approved,
			inputSummary: scrubSensitiveValue(input.input, { maxStringChars: 120 }),
			sessionId: row.ownerSessionId,
		},
		result: "ok",
		targetId: row.id,
		targetKind: "agent-task",
	});
	return toTaskRecord(resumed);
}

export async function retryTaskAdminOp(
	port: TaskControlPort,
	taskId: string,
): Promise<AgentTaskRecord> {
	const row = await port.store.getRawById(taskId);
	if (row === undefined) throw new AgentTaskError("task_not_found", `Unknown task ${taskId}`);
	if (
		row.status !== "failed" &&
		row.status !== "timed_out" &&
		row.status !== "cancelled" &&
		row.status !== "uncertain"
	) {
		throw new AgentTaskError(
			"invalid_task_state",
			`Only failed, timed_out, cancelled, or uncertain tasks can be retried (got "${row.status}")`,
		);
	}
	if (row.replayPayloadJson === null) {
		throw new AgentTaskError(
			"retry_payload_unavailable",
			`Task "${taskId}" has no replay payload available`,
		);
	}
	const launcher = port.replayLaunchers.get(row.driver);
	if (launcher === undefined) {
		throw new AgentTaskError(
			"retry_driver_unavailable",
			`No replay launcher registered for driver "${row.driver}"`,
		);
	}
	const snapshot = parseAuthChainSnapshot(row.authChainSnapshotJson);
	if (snapshot === undefined) {
		throw new AgentTaskError(
			"tainted_chain_denied",
			"Task AuthChain snapshot is missing or invalid",
		);
	}
	const chain = rehydrateAuthChain(snapshot);
	if (chain.tainted) {
		throw new AgentTaskError(
			"tainted_chain_denied",
			"Cannot retry a task with a tainted AuthChain",
		);
	}
	const replayPayload = JSON.parse(row.replayPayloadJson) as Record<string, unknown>;
	const retried = await launcher({ authChain: chain, original: row, replayPayload });
	await port.audit?.({
		action: "agent_task.retry",
		actorId: "webui-admin",
		actorKind: "user",
		payload: { newTaskId: retried.id, originalTaskId: taskId },
		result: "ok",
		targetId: retried.id,
		targetKind: "agent-task",
	});
	return retried;
}

function isTaskDoneForWait(row: AgentTaskRow): boolean {
	return (
		isTerminalTaskStatus(row.status) || row.status === "waiting_input" || row.status === "uncertain"
	);
}

export async function waitForTasksOp(
	port: TaskControlPort,
	input: {
		readonly callerChain: AuthChain;
		readonly callerSessionId: string;
		readonly mode?: "any" | "all" | undefined;
		readonly taskIds: readonly string[];
		readonly timeoutMs?: number | undefined;
	},
): Promise<{ readonly completed: boolean; readonly tasks: AgentTaskRecord[] }> {
	const mode = input.mode ?? "all";
	const timeoutMs = Math.max(
		100,
		Math.min(MAX_TASK_WAIT_TIMEOUT_MS, Math.floor(input.timeoutMs ?? MAX_TASK_WAIT_TIMEOUT_MS)),
	);
	const uniqueIds = [...new Set(input.taskIds)].slice(0, 8);

	const checkReady = async (): Promise<{
		readonly ready: boolean;
		readonly rows: AgentTaskRow[];
	}> => {
		const rows: AgentTaskRow[] = [];
		for (const id of uniqueIds) {
			const row = await port.store.getRawById(id);
			if (row === undefined) throw new AgentTaskError("task_not_found", `Unknown task ${id}`);
			assertCanReadTask(input.callerChain, input.callerSessionId, row);
			rows.push(row);
		}
		const ready = mode === "any" ? rows.some(isTaskDoneForWait) : rows.every(isTaskDoneForWait);
		return { ready, rows };
	};

	const claimDelivered = async (rows: readonly AgentTaskRow[]): Promise<void> => {
		const nowMs = port.now();
		for (const row of rows) {
			if (isTaskDoneForWait(row)) {
				port.getWakeup()?.evict(row.ownerSessionId, row.id);
				await port.store.stampNotified(row.id, nowMs);
			}
		}
	};

	const initial = await checkReady();
	if (initial.ready) {
		await claimDelivered(initial.rows);
		return { completed: true, tasks: initial.rows.map(toTaskRecord) };
	}

	await new Promise<void>((resolve) => {
		let settled = false;
		const cleanup = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(waitTimer);
			for (const id of uniqueIds) {
				const set = port.waitListeners.get(id);
				set?.delete(onChange);
				if (set !== undefined && set.size === 0) port.waitListeners.delete(id);
			}
			resolve();
		};
		const onChange = (): void => {
			void checkReady()
				.then((res) => {
					if (res.ready) cleanup();
				})
				.catch(() => cleanup());
		};
		for (const id of uniqueIds) {
			const set = port.waitListeners.get(id) ?? new Set<() => void>();
			set.add(onChange);
			port.waitListeners.set(id, set);
		}
		const waitTimer = setTimeout(cleanup, timeoutMs);
		waitTimer.unref?.();
	});

	const final = await checkReady();
	await claimDelivered(final.rows);
	return { completed: final.ready, tasks: final.rows.map(toTaskRecord) };
}

export async function drainAndPersistShutdownOp(
	port: TaskControlPort,
	options: { readonly graceMs?: number | undefined } = {},
): Promise<void> {
	const graceMs = Math.max(0, Math.floor(options.graceMs ?? 5_000));
	const activeEntries = [...port.active.entries()];
	if (activeEntries.length === 0) return;

	// Stop local pollers for remote-survivable tasks immediately without cancelling remote jobs.
	const localEntries: Array<[string, ActiveTaskRuntime]> = [];
	for (const [taskId, runtime] of activeEntries) {
		const row = await port.store.getRawById(taskId);
		const remoteSurvivable =
			row !== undefined &&
			row.status === "running" &&
			(runtime.driver === "mcp_native" || runtime.driver === "async_job") &&
			runtime.externalTaskId !== undefined;
		if (remoteSurvivable) {
			clearTimeout(runtime.timer);
			runtime.controller.abort(new Error(SERVER_SHUTDOWN_RECONCILE_REASON));
			port.cleanupRuntime(taskId, runtime);
		} else {
			localEntries.push([taskId, runtime]);
		}
	}

	if (graceMs > 0 && localEntries.length > 0) {
		await Promise.race([
			Promise.allSettled(localEntries.map(([, rt]) => rt.promise)),
			new Promise<void>((resolve) => {
				const t = setTimeout(resolve, graceMs);
				t.unref?.();
			}),
		]);
	}

	const nowMs = port.now();
	for (const [taskId, runtime] of Array.from(port.active.entries())) {
		const row = await port.store.getRawById(taskId);
		if (row === undefined || isTerminalTaskStatus(row.status)) continue;
		const wasWaitingInput = row.status === "waiting_input";
		if (runtime.inputWaiter !== undefined) {
			const waiter = runtime.inputWaiter;
			runtime.inputWaiter = undefined;
			waiter.reject(new AgentTaskError("restarted_waiting_input", "Server restarted"));
		}
		runtime.controller.abort(new Error("server_restarted"));
		const mutating = row.sideEffect === "mutating";
		const settled = await port.store.settleTask({
			errorCode: mutating
				? wasWaitingInput
					? "restarted_waiting_input"
					: "restarted_inflight"
				: wasWaitingInput
					? "restarted_waiting_input"
					: "server_restarted",
			errorMessage: mutating
				? "Server restarted while mutating task was in flight; verify external state before retrying"
				: "Task interrupted by server restart",
			nowMs,
			retryable: !mutating,
			status: mutating ? "uncertain" : "failed",
			taskId,
		});
		if (settled !== undefined) port.trackSummary(settled.row, row.status);
		clearTimeout(runtime.timer);
		port.cleanupRuntime(taskId, runtime);
	}
}
