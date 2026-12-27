import type { Logger } from "../../logging.ts";
import type { AgentTaskRow, AgentTaskStore } from "./agent-task-store.ts";
import type { AgentTaskManager } from "./agent-task-manager.ts";
import type { TaskOutputArtifacts } from "./task-output-artifacts.ts";
import type { TaskWakeupDispatcher } from "./task-wakeup-dispatcher.ts";

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_GC_INTERVAL_MS = 60 * 60_000;

export interface TaskRecoveryOptions {
	readonly artifacts: TaskOutputArtifacts;
	readonly gcIntervalMs?: number | undefined;
	readonly logger: Logger;
	readonly manager: AgentTaskManager;
	readonly now?: (() => number) | undefined;
	readonly onWaitingInputCleared?: (() => void) | undefined;
	readonly retentionMs?: number | undefined;
	readonly store: AgentTaskStore;
	readonly wakeup: TaskWakeupDispatcher;
}

/**
 * Boot-time orphan classification, post-ready remote task reconciliation, outbox replay,
 * and 7-day terminal retention GC.
 */
export class TaskRecoveryService {
	readonly #artifacts: TaskOutputArtifacts;
	readonly #gcIntervalMs: number;
	readonly #logger: Logger;
	readonly #manager: AgentTaskManager;
	readonly #now: () => number;
	readonly #onWaitingInputCleared: (() => void) | undefined;
	readonly #retentionMs: number;
	readonly #store: AgentTaskStore;
	readonly #wakeup: TaskWakeupDispatcher;
	#gcTimer: ReturnType<typeof setInterval> | undefined;

	constructor(options: TaskRecoveryOptions) {
		this.#artifacts = options.artifacts;
		this.#gcIntervalMs = options.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS;
		this.#logger = options.logger.child("tsukaima::server::task-recovery");
		this.#manager = options.manager;
		this.#now = options.now ?? Date.now;
		this.#onWaitingInputCleared = options.onWaitingInputCleared;
		this.#retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
		this.#store = options.store;
		this.#wakeup = options.wakeup;
	}

	/**
	 * Run BEFORE `ready`: classify crashed local `queued`/`running`/non-resumable `waiting_input`
	 * rows immediately so early turns never observe stale in-progress ghosts.
	 */
	async classifyOrphansOnBoot(): Promise<{
		readonly failed: number;
		readonly remotePendingReconcile: number;
		readonly timedOut: number;
		readonly uncertain: number;
	}> {
		const nowMs = this.#now();
		const nonTerminal = await this.#store.listNonTerminalTasks();
		let failed = 0;
		let timedOut = 0;
		let uncertain = 0;
		let remotePendingReconcile = 0;

		for (const row of nonTerminal) {
			const hasRemoteReconciler =
				(row.driver === "mcp_native" || row.driver === "async_job") &&
				row.externalTaskId !== null &&
				row.status === "running";

			if (row.deadlineAtMs <= nowMs) {
				const mutatingRunning =
					row.status === "running" && row.sideEffect === "mutating" && !hasRemoteReconciler;
				await this.#store.settleTask({
					errorCode: mutatingRunning ? "expired_inflight" : "timeout",
					errorMessage: mutatingRunning
						? "Task deadline elapsed while mutating operation was in flight across restart"
						: "Task deadline elapsed before completion",
					nowMs,
					retryable: !mutatingRunning && row.sideEffect !== "mutating",
					status: mutatingRunning ? "uncertain" : "timed_out",
					taskId: row.id,
				});
				if (row.status === "waiting_input") this.#onWaitingInputCleared?.();
				if (mutatingRunning) uncertain += 1;
				else timedOut += 1;
				continue;
			}

			if (hasRemoteReconciler) {
				remotePendingReconcile += 1;
				continue;
			}

			if (row.status === "queued") {
				await this.#store.settleTask({
					errorCode: "process_crashed_before_start",
					errorMessage: "Server restarted before queued task started",
					nowMs,
					retryable: true,
					status: "failed",
					taskId: row.id,
				});
				failed += 1;
				continue;
			}

			const code =
				row.status === "waiting_input"
					? "restarted_waiting_input"
					: row.sideEffect === "mutating"
						? "crashed_inflight"
						: "process_crashed";
			const isMutating = row.sideEffect === "mutating";
			await this.#store.settleTask({
				errorCode: code,
				errorMessage: isMutating
					? "Process restarted while mutating task was in flight; verify external state before retrying"
					: "Task interrupted by process restart",
				nowMs,
				retryable: !isMutating,
				status: isMutating ? "uncertain" : "failed",
				taskId: row.id,
			});
			if (row.status === "waiting_input") this.#onWaitingInputCleared?.();
			if (isMutating) uncertain += 1;
			else failed += 1;
		}

		if (failed + timedOut + uncertain + remotePendingReconcile > 0) {
			this.#logger.info("boot task orphan classification finished", {
				failed,
				remotePendingReconcile,
				timedOut,
				uncertain,
			});
		}
		return { failed, remotePendingReconcile, timedOut, uncertain };
	}

	/**
	 * Run AFTER `ready` and `goalCoordinator.start()`: reconcile surviving remote tasks
	 * (`mcp_native` / `async_job`) and replay unnotified durable wakeup outbox rows.
	 */
	async reconcileRemoteTasksAndReplayOutbox(): Promise<{
		readonly reconciled: number;
		readonly replayedOutbox: number;
	}> {
		const nonTerminal = await this.#store.listNonTerminalTasks();
		let reconciled = 0;
		for (const row of nonTerminal) {
			if (
				(row.driver === "mcp_native" || row.driver === "async_job") &&
				row.externalTaskId !== null
			) {
				const ok = await this.#reconcileOne(row);
				if (ok) reconciled += 1;
			}
		}
		const replayedOutbox = await this.#wakeup.replayPendingOutbox();
		return { reconciled, replayedOutbox };
	}

	async #reconcileOne(row: AgentTaskRow): Promise<boolean> {
		const reconciler = this.#manager.getReconciler(row.driver);
		const nowMs = this.#now();
		if (reconciler === undefined) {
			const mutating = row.sideEffect === "mutating";
			await this.#store.settleTask({
				errorCode: "reconciler_unavailable",
				errorMessage: `No reconciler registered for ${row.driver}`,
				nowMs,
				retryable: !mutating,
				status: mutating ? "uncertain" : "failed",
				taskId: row.id,
			});
			return false;
		}
		try {
			const verdict = await reconciler.reconcile(row);
			await this.#store.appendEvent(row.id, "reconciled", { status: verdict.status });
			if (verdict.status === "running") {
				if (verdict.message !== undefined) {
					await this.#store.updateProgress(row.id, { message: verdict.message }, nowMs);
				}
				return true;
			}
			if (verdict.status === "waiting_input") {
				// Remote task needs input after restart with no live closure -> mark uncertain/failed
				const mutating = row.sideEffect === "mutating";
				const settled = await this.#store.settleTask({
					errorCode: "restarted_waiting_input",
					errorMessage: "Remote task entered input_required after server restart",
					nowMs,
					retryable: !mutating,
					status: mutating ? "uncertain" : "failed",
					taskId: row.id,
				});
				if (settled !== undefined) this.#wakeup.enqueue(settled.row);
				return true;
			}
			if (verdict.status === "completed") {
				const text = verdict.result.output
					.filter((p): p is { readonly text: string; readonly type: "text" } => p.type === "text")
					.map((p) => p.text)
					.join("\n");
				const settled = await this.#store.settleTask({
					nowMs,
					outputMediaIds: verdict.result.outputMediaIds,
					resultSummary:
						verdict.result.summary ?? (text.length > 0 ? { text: text.slice(0, 2_000) } : {}),
					retryable: false,
					status: "completed",
					taskId: row.id,
				});
				if (settled !== undefined) this.#wakeup.enqueue(settled.row);
				return true;
			}
			const settled = await this.#store.settleTask({
				errorCode: verdict.code ?? verdict.status,
				errorMessage: verdict.message ?? `Remote task ended with status ${verdict.status}`,
				nowMs,
				retryable: verdict.retryable === true,
				status: verdict.status,
				taskId: row.id,
			});
			if (settled !== undefined) this.#wakeup.enqueue(settled.row);
			return true;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const mutating = row.sideEffect === "mutating";
			const settled = await this.#store.settleTask({
				errorCode: "reconcile_failed",
				errorMessage: msg,
				nowMs,
				retryable: !mutating,
				status: mutating ? "uncertain" : "failed",
				taskId: row.id,
			});
			if (settled !== undefined) this.#wakeup.enqueue(settled.row);
			return false;
		}
	}

	startGc(): void {
		if (this.#gcTimer !== undefined) return;
		this.#gcTimer = setInterval(() => {
			void this.runRetentionGc().catch(() => undefined);
		}, this.#gcIntervalMs);
		this.#gcTimer.unref?.();
	}

	stopGc(): void {
		if (this.#gcTimer === undefined) return;
		clearInterval(this.#gcTimer);
		this.#gcTimer = undefined;
	}

	async runRetentionGc(): Promise<number> {
		const cutoff = this.#now() - this.#retentionMs;
		const prunedIds = await this.#store.pruneTerminalOlderThan(cutoff);
		if (prunedIds.length > 0) {
			await this.#artifacts.removeTaskArtifacts(prunedIds);
		}
		return prunedIds.length;
	}
}
