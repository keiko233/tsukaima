import { createHash } from "node:crypto";
import type { Logger } from "../../logging.ts";
import type { PromptHookService } from "../prompt-hooks.ts";
import type { AgentTaskRow, AgentTaskStore } from "./agent-task-store.ts";
import { escapeXmlAttr } from "./task-auth.ts";

/**
 * Submission / message ID prefix for task wakeup turns.
 * `TurnAuthTracker` uses this prefix to force `overrides: { isAdmin: false, turnBoundSender: null }`
 * even on WebUI and Coding Workspaces while keeping the turn untainted for read-only `task_get`.
 */
export const TASK_WAKEUP_REQUEST_PREFIX = "task-wakeup:";

const DEFAULT_COALESCE_MS = 750;

export interface TaskSessionWakeupPort {
	sendTaskWakeup(input: {
		readonly messageId: string;
		readonly requestId: string;
		readonly sessionId: string;
		readonly text: string;
	}): Promise<void>;
}

export interface TaskGoalWakeupPort {
	deliverTaskWakeup(input: {
		readonly goalSessionId: string;
		readonly message: string;
		readonly taskIds: readonly string[];
	}): Promise<void>;
}

export interface TaskWakeupDispatcherOptions {
	readonly coalesceMs?: number | undefined;
	readonly goalWakeup?: TaskGoalWakeupPort | undefined;
	readonly logger: Logger;
	readonly now?: (() => number) | undefined;
	readonly promptHooks: PromptHookService;
	readonly sessionWakeup: TaskSessionWakeupPort;
	readonly store: AgentTaskStore;
}

interface PendingSessionBatch {
	readonly taskIds: Set<string>;
	timer: ReturnType<typeof setTimeout> | undefined;
}

function stableBatchId(sessionId: string, taskIds: readonly string[]): string {
	const sorted = [...taskIds].toSorted().join(",");
	return createHash("sha256").update(`${sessionId}:${sorted}`).digest("hex").slice(0, 16);
}

function formatTaskEventsXml(
	items: readonly { readonly row: AgentTaskRow; readonly turnsSinceOrigin: number }[],
	nowMs: number,
): string {
	const lines: string[] = [
		`<task-events count="${items.length}" note="Background task update(s). Incorporate concisely into your response or ignore with TSUKAIMA_LURK if no longer relevant to the conversation.">`,
	];
	for (const { row, turnsSinceOrigin } of items) {
		const elapsedMs = Math.max(0, (row.completedAtMs ?? nowMs) - row.createdAtMs);
		const mediaAttr =
			row.outputMediaIdsJson !== "[]"
				? ` outputMediaIds="${escapeXmlAttr(row.outputMediaIdsJson)}"`
				: "";
		const artifactAttr = row.resultArtifactPath ? ' hasArtifactOutput="true"' : "";
		lines.push(
			`  <task-event id="${row.id}" tool="${escapeXmlAttr(row.toolName)}" driver="${row.driver}" status="${row.status}" elapsedMs="${elapsedMs}" turnsSinceOrigin="${turnsSinceOrigin}"${artifactAttr}${mediaAttr}>`,
		);
		if (row.status === "waiting_input" && row.inputRequestJson !== null) {
			lines.push(`    <input-request>${row.inputRequestJson}</input-request>`);
		} else if (row.resultSummaryJson !== null) {
			lines.push(`    <result>${row.resultSummaryJson}</result>`);
		}
		if (row.errorCode !== null || row.errorMessage !== null) {
			lines.push(
				`    <error code="${escapeXmlAttr(row.errorCode ?? "error")}" retryable="${row.retryable === 1 ? "true" : "false"}">${escapeXmlAttr(row.errorMessage ?? "")}</error>`,
			);
		}
		lines.push("  </task-event>");
	}
	lines.push("</task-events>");
	return lines.join("\n");
}

/**
 * Push-driven coalesced wakeup dispatcher implementing the Async-RBench Event Response Contract.
 * - Coalesces sibling task completions within `coalesceMs` (750ms) per session.
 * - Flushes immediately on `waiting_input`.
 * - Delivers strictly via `follow-up` (never `steer`, preventing mixed-steer taint).
 * - Preserves durable outbox (`notified_at_ms IS NULL`) across crashes & shutdowns.
 */
export class TaskWakeupDispatcher {
	readonly #coalesceMs: number;
	readonly #goalWakeup: TaskGoalWakeupPort | undefined;
	readonly #logger: Logger;
	readonly #now: () => number;
	readonly #promptHooks: PromptHookService;
	readonly #sessionWakeup: TaskSessionWakeupPort;
	readonly #store: AgentTaskStore;
	readonly #pending = new Map<string, PendingSessionBatch>();
	readonly #inFlightFlushes = new Set<Promise<void>>();
	#stopped = false;

	constructor(options: TaskWakeupDispatcherOptions) {
		this.#coalesceMs = Math.max(0, Math.floor(options.coalesceMs ?? DEFAULT_COALESCE_MS));
		this.#goalWakeup = options.goalWakeup;
		this.#logger = options.logger.child("tsukaima::server::task-wakeup");
		this.#now = options.now ?? Date.now;
		this.#promptHooks = options.promptHooks;
		this.#sessionWakeup = options.sessionWakeup;
		this.#store = options.store;
	}

	start(): void {
		this.#stopped = false;
	}

	stop(): void {
		this.#stopped = true;
		for (const batch of this.#pending.values()) {
			if (batch.timer !== undefined) clearTimeout(batch.timer);
		}
		this.#pending.clear();
	}

	async drainInFlight(): Promise<void> {
		if (this.#inFlightFlushes.size === 0) return;
		await Promise.allSettled(this.#inFlightFlushes);
	}

	/** Remove a task already consumed by `task_wait` so the coalescing timer cannot double-fire. */
	evict(ownerSessionId: string, taskId: string): void {
		const batch = this.#pending.get(ownerSessionId);
		if (batch === undefined) return;
		batch.taskIds.delete(taskId);
		if (batch.taskIds.size === 0) {
			if (batch.timer !== undefined) clearTimeout(batch.timer);
			this.#pending.delete(ownerSessionId);
		}
	}

	enqueue(row: AgentTaskRow): void {
		if (this.#stopped || row.detached !== 1 || row.notifiedAtMs !== null) return;
		const sessionId = row.ownerSessionId;
		let batch = this.#pending.get(sessionId);
		if (batch === undefined) {
			batch = { taskIds: new Set(), timer: undefined };
			this.#pending.set(sessionId, batch);
		}
		batch.taskIds.add(row.id);

		const immediate = row.status === "waiting_input" || this.#coalesceMs === 0;
		if (immediate) {
			if (batch.timer !== undefined) {
				clearTimeout(batch.timer);
				batch.timer = undefined;
			}
			this.#triggerFlush(sessionId);
			return;
		}
		if (batch.timer === undefined) {
			batch.timer = setTimeout(() => {
				this.#triggerFlush(sessionId);
			}, this.#coalesceMs);
			batch.timer.unref?.();
		}
	}

	async flushSessionNow(sessionId: string): Promise<void> {
		const batch = this.#pending.get(sessionId);
		if (batch === undefined) return;
		if (batch.timer !== undefined) clearTimeout(batch.timer);
		this.#pending.delete(sessionId);
		await this.#flushIds(sessionId, [...batch.taskIds]);
	}

	async replayPendingOutbox(): Promise<number> {
		if (this.#stopped) return 0;
		const rows = await this.#store.listUnnotifiedOutbox(100);
		if (rows.length === 0) return 0;
		const bySession = new Map<string, string[]>();
		for (const row of rows) {
			const list = bySession.get(row.ownerSessionId) ?? [];
			list.push(row.id);
			bySession.set(row.ownerSessionId, list);
		}
		let delivered = 0;
		for (const [sessionId, ids] of bySession) {
			delivered += await this.#flushIds(sessionId, ids);
		}
		return delivered;
	}

	#triggerFlush(sessionId: string): void {
		if (this.#stopped) return;
		const promise = this.flushSessionNow(sessionId).catch((error: unknown) => {
			this.#logger.warn("task wakeup flush failed", {
				error: error instanceof Error ? error.message : String(error),
				sessionId,
			});
		});
		this.#inFlightFlushes.add(promise);
		void promise.finally(() => {
			this.#inFlightFlushes.delete(promise);
		});
	}

	async #flushIds(sessionId: string, candidateIds: readonly string[]): Promise<number> {
		if (this.#stopped || candidateIds.length === 0) return 0;
		// Re-query unnotified rows right before dispatch to prevent races with task_wait eviction
		const fresh = await this.#store.listUnnotifiedByIds(candidateIds);
		if (fresh.length === 0) return 0;

		const nowMs = this.#now();
		const autoWakeRows: AgentTaskRow[] = [];
		const nextTurnRows: AgentTaskRow[] = [];
		const silentRows: AgentTaskRow[] = [];

		for (const row of fresh) {
			if (row.status === "waiting_input") {
				autoWakeRows.push(row);
			} else if (row.wakeupPolicy === "silent") {
				silentRows.push(row);
			} else if (row.wakeupPolicy === "inject_on_next_turn") {
				nextTurnRows.push(row);
			} else {
				autoWakeRows.push(row);
			}
		}

		let delivered = 0;
		for (const row of silentRows) {
			await this.#store.stampNotified(row.id, nowMs);
			delivered += 1;
		}

		for (const row of nextTurnRows) {
			const turnsSinceOrigin = await this.#store.countInboundTurnsSince(
				sessionId,
				row.originMessageSeq,
			);
			const xml = formatTaskEventsXml([{ row, turnsSinceOrigin }], nowMs);
			try {
				await this.#promptHooks.add({
					createdBy: "task-manager",
					dedupeKey: `agent-task:${row.id}:${row.status}`,
					kind: "context",
					metadata: { status: row.status, taskId: row.id },
					prompt: xml,
					targetSessionId: sessionId,
				});
			} catch (error) {
				// Dedupe conflict means the hook was already persisted; proceed to stamp notified
				const msg = error instanceof Error ? error.message : String(error);
				if (!/UNIQUE constraint/iu.test(msg)) throw error;
			}
			await this.#store.stampNotified(row.id, nowMs);
			delivered += 1;
		}

		if (autoWakeRows.length > 0 && !this.#stopped) {
			const withRecency = await Promise.all(
				autoWakeRows.map(async (row) => ({
					row,
					turnsSinceOrigin: await this.#store.countInboundTurnsSince(
						sessionId,
						row.originMessageSeq,
					),
				})),
			);
			const xml = formatTaskEventsXml(withRecency, nowMs);
			const taskIds = autoWakeRows.map((r) => r.id);
			const surface = autoWakeRows[0]!.ownerSurface;
			const batchKey = `${TASK_WAKEUP_REQUEST_PREFIX}${stableBatchId(sessionId, taskIds)}`;

			try {
				if (surface === "goal" && this.#goalWakeup !== undefined) {
					await this.#goalWakeup.deliverTaskWakeup({
						goalSessionId: sessionId,
						message: xml,
						taskIds,
					});
				} else {
					await this.#sessionWakeup.sendTaskWakeup({
						messageId: batchKey,
						requestId: batchKey,
						sessionId,
						text: xml,
					});
				}
				for (const row of autoWakeRows) {
					await this.#store.stampNotified(row.id, this.#now());
					delivered += 1;
				}
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				// Suppress permanently if session was archived/deleted
				if (/archived|not found/iu.test(msg)) {
					for (const row of autoWakeRows) {
						await this.#store.stampNotified(row.id, this.#now());
					}
					this.#logger.debug("suppressed wakeup for inactive session", { sessionId, taskIds });
					return delivered;
				}
				this.#logger.warn("failed to deliver task wakeup; leaving in outbox", {
					error: msg,
					sessionId,
					taskIds,
				});
			}
		}

		return delivered;
	}
}
