import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import type {
	AgentTaskDriver,
	AgentTaskEvent,
	AgentTaskEventKind,
	AgentTaskInputRequest,
	AgentTaskLinkedAgentProjection,
	AgentTaskRecord,
	AgentTaskStatus,
} from "@tsukaima/contracts";
import { canTransitionTaskStatus, isTerminalTaskStatus, scrubSensitiveValue } from "@tsukaima/core";
import {
	agentLinks,
	agentTaskEvents,
	agentTasks,
	conversations,
	goals,
	messages,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	toTaskEvent,
	toTaskRecord,
	toTaskSummary,
	type AgentTaskEventRow,
	type AgentTaskRow,
	type CreateAgentTaskInput,
	type ResolvedCanonicalOwnerSession,
} from "./task-store-mappers.ts";

export {
	toTaskEvent,
	toTaskRecord,
	toTaskSummary,
	type AgentTaskEventRow,
	type AgentTaskRow,
	type CreateAgentTaskInput,
	type ResolvedCanonicalOwnerSession,
};

/**
 * Durable SQLite store for `agent_tasks` and `agent_task_events`.
 * Enforces canonical domain `conversations.id` FKs, monotonic state transitions,
 * atomic inline-vs-detach CAS, and durable wakeup outbox tracking.
 */
export class AgentTaskStore {
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #now: () => number;

	constructor(options: {
		readonly database: () => TsukaimaDatabase | undefined;
		readonly now?: (() => number) | undefined;
	}) {
		this.#database = options.database;
		this.#now = options.now ?? Date.now;
	}

	#db(): TsukaimaDatabase {
		const db = this.#database();
		if (db === undefined) throw new Error("Domain database is not ready");
		return db;
	}

	async resolveCanonicalOwnerSession(
		durableOrDomainId: string,
	): Promise<ResolvedCanonicalOwnerSession | undefined> {
		const db = this.#db();
		let [conv] = await db
			.select({
				durableConversationId: conversations.durableConversationId,
				id: conversations.id,
				nextSeq: conversations.nextSeq,
			})
			.from(conversations)
			.where(eq(conversations.durableConversationId, durableOrDomainId))
			.limit(1);
		if (conv === undefined) {
			[conv] = await db
				.select({
					durableConversationId: conversations.durableConversationId,
					id: conversations.id,
					nextSeq: conversations.nextSeq,
				})
				.from(conversations)
				.where(eq(conversations.id, durableOrDomainId))
				.limit(1);
		}
		if (conv === undefined) return undefined;

		let rootId = conv.id;
		const visited = new Set<string>([rootId]);
		for (let depth = 0; depth < 8; depth += 1) {
			const parentId = await this.#findParentSessionId(db, rootId);
			if (parentId === null || visited.has(parentId)) break;
			const [parentConv] = await db
				.select({ id: conversations.id })
				.from(conversations)
				.where(eq(conversations.id, parentId))
				.limit(1);
			if (parentConv === undefined) break;
			visited.add(parentId);
			rootId = parentId;
		}
		return {
			originMessageSeq: Math.max(0, conv.nextSeq - 1),
			ownerDurableConversationId: conv.durableConversationId,
			ownerSessionId: conv.id,
			rootConversationId: rootId,
		};
	}

	async #findParentSessionId(db: TsukaimaDatabase, sessionId: string): Promise<string | null> {
		const [link] = await db
			.select({ parentSessionId: agentLinks.parentSessionId })
			.from(agentLinks)
			.where(eq(agentLinks.childSessionId, sessionId))
			.limit(1);
		if (link?.parentSessionId != null) return link.parentSessionId;

		const [ws] = await db
			.select({ parentSessionId: workspaceSessions.parentSessionId })
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (ws?.parentSessionId != null) return ws.parentSessionId;

		const [goal] = await db
			.select({ parentSessionId: goals.parentSessionId })
			.from(goals)
			.where(eq(goals.sessionId, sessionId))
			.limit(1);
		if (goal?.parentSessionId != null) return goal.parentSessionId;
		return null;
	}

	async getRawById(taskId: string): Promise<AgentTaskRow | undefined> {
		const [row] = await this.#db()
			.select()
			.from(agentTasks)
			.where(eq(agentTasks.id, taskId))
			.limit(1);
		return row;
	}

	async getById(taskId: string): Promise<AgentTaskRecord | undefined> {
		const row = await this.getRawById(taskId);
		return row === undefined ? undefined : toTaskRecord(row);
	}

	async findByIdempotencyKey(
		ownerSessionId: string,
		idempotencyKey: string,
	): Promise<AgentTaskRow | undefined> {
		const [row] = await this.#db()
			.select()
			.from(agentTasks)
			.where(
				and(
					eq(agentTasks.ownerSessionId, ownerSessionId),
					eq(agentTasks.idempotencyKey, idempotencyKey),
				),
			)
			.limit(1);
		return row;
	}

	async createTask(input: CreateAgentTaskInput): Promise<AgentTaskRow> {
		const db = this.#db();
		const [row] = await db
			.insert(agentTasks)
			.values({
				argsSummaryJson: JSON.stringify(input.argsSummary),
				authChainSnapshotJson: input.authChainSnapshotJson,
				blockingMode: input.blockingMode,
				cancelOnParentInterrupt: input.cancelOnParentInterrupt ? 1 : 0,
				canonicalName: input.canonicalName,
				createdAtMs: input.nowMs,
				deadlineAtMs: input.deadlineAtMs,
				detached: 0,
				driver: input.driver,
				externalTaskId: input.externalTaskId ?? null,
				heartbeatAtMs: input.nowMs,
				id: input.id,
				idempotencyKey: input.idempotencyKey,
				inlineGraceMs: input.inlineGraceMs,
				maxDurationMs: input.maxDurationMs,
				originMessageSeq: input.originMessageSeq,
				originRunId: input.originRunId ?? null,
				originToolCallId: input.originToolCallId ?? null,
				ownerAgentId: input.ownerAgentId ?? null,
				ownerDurableConversationId: input.ownerDurableConversationId,
				ownerPrincipalId: input.ownerPrincipalId,
				ownerSessionId: input.ownerSessionId,
				ownerSurface: input.ownerSurface,
				parentTaskId: input.parentTaskId ?? null,
				replayPayloadJson: input.replayPayloadJson ?? null,
				rootConversationId: input.rootConversationId,
				serverId: input.serverId ?? null,
				sideEffect: input.sideEffect,
				status: "queued",
				toolName: input.toolName,
				traceId: input.traceId,
				updatedAtMs: input.nowMs,
				wakeupPolicy: input.wakeupPolicy,
			})
			.returning();
		if (row === undefined) throw new Error("Failed to insert agent_tasks row");
		await this.appendEvent(row.id, "created", {
			blockingMode: row.blockingMode,
			driver: row.driver,
			toolName: row.toolName,
		});
		return row;
	}

	async appendEvent(
		taskId: string,
		kind: AgentTaskEventKind,
		payload: Record<string, unknown> = {},
	): Promise<AgentTaskEvent> {
		const db = this.#db();
		const [latest] = await db
			.select({ maxSeq: sql<number>`coalesce(max(${agentTaskEvents.seq}), 0)` })
			.from(agentTaskEvents)
			.where(eq(agentTaskEvents.taskId, taskId));
		const seq = (latest?.maxSeq ?? 0) + 1;
		const nowMs = this.#now();
		const sanitized = scrubSensitiveValue(payload);
		const safePayload =
			typeof sanitized === "object" && sanitized !== null && !Array.isArray(sanitized)
				? (sanitized as Record<string, unknown>)
				: {};
		const [row] = await db
			.insert(agentTaskEvents)
			.values({
				createdAtMs: nowMs,
				id: `tev_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
				kind,
				payloadJson: JSON.stringify(safePayload),
				seq,
				taskId,
			})
			.returning();
		if (row === undefined) throw new Error("Failed to insert agent_task_events row");
		return toTaskEvent(row);
	}

	async markRunning(taskId: string, nowMs = this.#now()): Promise<AgentTaskRow | undefined> {
		const current = await this.getRawById(taskId);
		if (current === undefined || !canTransitionTaskStatus(current.status, "running")) {
			return undefined;
		}
		const resumingFromInput = current.status === "waiting_input";
		const [row] = await this.#db()
			.update(agentTasks)
			.set({
				heartbeatAtMs: nowMs,
				inputRequestJson: null,
				...(resumingFromInput ? { notifiedAtMs: null } : {}),
				startedAtMs: current.startedAtMs ?? nowMs,
				status: "running",
				updatedAtMs: nowMs,
			})
			.where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, current.status)))
			.returning();
		if (row !== undefined) {
			await this.appendEvent(taskId, resumingFromInput ? "input_supplied" : "started", {});
		}
		return row;
	}

	async markDetached(
		taskId: string,
		options: {
			readonly stampNotified?: boolean | undefined;
			readonly nowMs?: number | undefined;
		} = {},
	): Promise<AgentTaskRow | undefined> {
		const nowMs = options.nowMs ?? this.#now();
		const [row] = await this.#db()
			.update(agentTasks)
			.set({
				detached: 1,
				detachedAtMs: nowMs,
				...(options.stampNotified === true ? { notifiedAtMs: nowMs } : {}),
				updatedAtMs: nowMs,
			})
			.where(
				and(
					eq(agentTasks.id, taskId),
					eq(agentTasks.detached, 0),
					isNull(agentTasks.completedAtMs),
				),
			)
			.returning();
		if (row !== undefined) await this.appendEvent(taskId, "detached", {});
		return row;
	}

	async bindExternalTask(
		taskId: string,
		driver: "mcp_native" | "async_job",
		externalTaskId: string,
		nowMs = this.#now(),
	): Promise<AgentTaskRow | undefined> {
		const [row] = await this.#db()
			.update(agentTasks)
			.set({ driver, externalTaskId, heartbeatAtMs: nowMs, updatedAtMs: nowMs })
			.where(eq(agentTasks.id, taskId))
			.returning();
		return row;
	}

	async updateProgress(
		taskId: string,
		progress: {
			readonly current?: number | undefined;
			readonly total?: number | undefined;
			readonly message?: string | undefined;
		},
		nowMs = this.#now(),
	): Promise<AgentTaskRow | undefined> {
		const safeMessage =
			progress.message === undefined
				? undefined
				: String(scrubSensitiveValue(progress.message, { maxStringChars: 280 })).slice(0, 280);
		const [row] = await this.#db()
			.update(agentTasks)
			.set({
				heartbeatAtMs: nowMs,
				...(progress.current === undefined
					? {}
					: { progressCurrent: Math.trunc(progress.current) }),
				...(progress.total === undefined ? {} : { progressTotal: Math.trunc(progress.total) }),
				...(safeMessage === undefined ? {} : { progressMessage: safeMessage }),
				updatedAtMs: nowMs,
			})
			.where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, "running")))
			.returning();
		if (row !== undefined) {
			await this.appendEvent(taskId, "progress", {
				...(progress.current === undefined ? {} : { current: progress.current }),
				...(progress.total === undefined ? {} : { total: progress.total }),
				...(safeMessage === undefined ? {} : { message: safeMessage }),
			});
		}
		return row;
	}

	async touchHeartbeat(taskId: string, nowMs = this.#now()): Promise<void> {
		await this.#db()
			.update(agentTasks)
			.set({ heartbeatAtMs: nowMs, updatedAtMs: nowMs })
			.where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, "running")));
	}

	async markWaitingInput(
		taskId: string,
		request: AgentTaskInputRequest,
		options: {
			readonly detachInlineAndNotify?: boolean | undefined;
			readonly nowMs?: number | undefined;
		} = {},
	): Promise<AgentTaskRow | undefined> {
		const nowMs = options.nowMs ?? this.#now();
		const sanitizedPrompt = String(
			scrubSensitiveValue(request.prompt, { maxStringChars: 2_000 }),
		).slice(0, 2_000);
		const cleanRequest: AgentTaskInputRequest = {
			kind: request.kind ?? "input",
			prompt: sanitizedPrompt,
			...(request.schema === undefined ? {} : { schema: request.schema }),
		};
		const [row] = await this.#db()
			.update(agentTasks)
			.set({
				...(options.detachInlineAndNotify === true
					? { detached: 1, detachedAtMs: nowMs, notifiedAtMs: nowMs }
					: { notifiedAtMs: null }),
				heartbeatAtMs: nowMs,
				inputRequestJson: JSON.stringify(cleanRequest),
				status: "waiting_input",
				updatedAtMs: nowMs,
			})
			.where(and(eq(agentTasks.id, taskId), eq(agentTasks.status, "running")))
			.returning();
		if (row !== undefined) {
			await this.appendEvent(taskId, "input_required", {
				kind: cleanRequest.kind,
				prompt: cleanRequest.prompt.slice(0, 240),
			});
		}
		return row;
	}

	async settleTask(input: {
		readonly taskId: string;
		readonly status: "completed" | "failed" | "cancelled" | "timed_out" | "uncertain";
		readonly inlineOnly?: boolean | undefined;
		readonly resultSummary?: Record<string, unknown> | null | undefined;
		readonly resultArtifactPath?: string | null | undefined;
		readonly outputMediaIds?: readonly string[] | undefined;
		readonly errorCode?: string | null | undefined;
		readonly errorMessage?: string | null | undefined;
		readonly retryable?: boolean | undefined;
		readonly nowMs?: number | undefined;
	}): Promise<{ readonly row: AgentTaskRow; readonly wonInline: boolean } | undefined> {
		const current = await this.getRawById(input.taskId);
		if (current === undefined || !canTransitionTaskStatus(current.status, input.status)) {
			return undefined;
		}
		const nowMs = input.nowMs ?? this.#now();
		const terminal = isTerminalTaskStatus(input.status);
		const scrubbedSummary =
			input.resultSummary === undefined || input.resultSummary === null
				? null
				: scrubSensitiveValue(input.resultSummary);
		const scrubbedError =
			input.errorMessage === undefined || input.errorMessage === null
				? null
				: String(scrubSensitiveValue(input.errorMessage, { maxStringChars: 1_000 }));
		const conditions = [eq(agentTasks.id, input.taskId), eq(agentTasks.status, current.status)];
		if (input.inlineOnly === true) conditions.push(eq(agentTasks.detached, 0));
		const [row] = await this.#db()
			.update(agentTasks)
			.set({
				completedAtMs: terminal || input.status === "uncertain" ? nowMs : null,
				errorCode: input.errorCode ?? null,
				errorMessage: scrubbedError,
				inputRequestJson: null,
				...(current.detached === 0 ? { notifiedAtMs: nowMs } : { notifiedAtMs: null }),
				...(input.outputMediaIds === undefined
					? {}
					: { outputMediaIdsJson: JSON.stringify([...input.outputMediaIds]) }),
				...(input.status === "completed" ? { replayPayloadJson: null } : {}),
				...(input.resultArtifactPath === undefined
					? {}
					: { resultArtifactPath: input.resultArtifactPath }),
				...(input.resultSummary === undefined
					? {}
					: {
							resultSummaryJson: scrubbedSummary === null ? null : JSON.stringify(scrubbedSummary),
						}),
				retryable: input.retryable === true ? 1 : 0,
				status: input.status,
				updatedAtMs: nowMs,
			})
			.where(and(...conditions))
			.returning();
		if (row === undefined) return undefined;
		await this.appendEvent(input.taskId, input.status, {
			...(input.errorCode ? { errorCode: input.errorCode } : {}),
			...(scrubbedError ? { errorMessage: scrubbedError.slice(0, 240) } : {}),
		});
		return { row, wonInline: row.detached === 0 };
	}

	async stampNotified(taskId: string, nowMs = this.#now()): Promise<boolean> {
		const rows = await this.#db()
			.update(agentTasks)
			.set({ notifiedAtMs: nowMs, updatedAtMs: nowMs })
			.where(and(eq(agentTasks.id, taskId), isNull(agentTasks.notifiedAtMs)))
			.returning({ id: agentTasks.id });
		if (rows.length > 0) {
			await this.appendEvent(taskId, "wakeup_sent", {});
			return true;
		}
		return false;
	}

	async listUnnotifiedOutbox(limit = 50): Promise<AgentTaskRow[]> {
		return await this.#db()
			.select()
			.from(agentTasks)
			.where(
				and(
					eq(agentTasks.detached, 1),
					isNull(agentTasks.notifiedAtMs),
					sql`(${agentTasks.completedAtMs} IS NOT NULL OR ${agentTasks.status} = 'waiting_input')`,
				),
			)
			.orderBy(asc(agentTasks.updatedAtMs))
			.limit(limit);
	}

	async listUnnotifiedByIds(taskIds: readonly string[]): Promise<AgentTaskRow[]> {
		if (taskIds.length === 0) return [];
		return await this.#db()
			.select()
			.from(agentTasks)
			.where(
				and(
					inArray(agentTasks.id, [...taskIds]),
					eq(agentTasks.detached, 1),
					isNull(agentTasks.notifiedAtMs),
				),
			)
			.orderBy(asc(agentTasks.updatedAtMs));
	}

	async listTasks(query: {
		readonly sessionId?: string | undefined;
		readonly durableConversationId?: string | undefined;
		readonly statuses?: readonly AgentTaskStatus[] | undefined;
		readonly driver?: AgentTaskDriver | undefined;
		readonly limit?: number | undefined;
	}): Promise<AgentTaskRow[]> {
		const conditions = [];
		if (query.sessionId !== undefined)
			conditions.push(eq(agentTasks.ownerSessionId, query.sessionId));
		if (query.durableConversationId !== undefined) {
			conditions.push(eq(agentTasks.ownerDurableConversationId, query.durableConversationId));
		}
		if (query.statuses !== undefined && query.statuses.length > 0) {
			conditions.push(inArray(agentTasks.status, [...query.statuses]));
		}
		if (query.driver !== undefined) conditions.push(eq(agentTasks.driver, query.driver));
		return await this.#db()
			.select()
			.from(agentTasks)
			.where(conditions.length === 0 ? undefined : and(...conditions))
			.orderBy(desc(agentTasks.updatedAtMs))
			.limit(Math.max(1, Math.min(200, query.limit ?? 50)));
	}

	async listEvents(taskId: string, afterSeq = 0, limit = 100): Promise<AgentTaskEvent[]> {
		const rows = await this.#db()
			.select()
			.from(agentTaskEvents)
			.where(and(eq(agentTaskEvents.taskId, taskId), gt(agentTaskEvents.seq, afterSeq)))
			.orderBy(asc(agentTaskEvents.seq))
			.limit(Math.max(1, Math.min(200, limit)));
		return rows.map(toTaskEvent);
	}

	async countInboundTurnsSince(sessionId: string, originMessageSeq: number): Promise<number> {
		const [row] = await this.#db()
			.select({ count: sql<number>`count(*)` })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, sessionId),
					eq(messages.direction, "inbound"),
					gt(messages.seq, originMessageSeq),
				),
			);
		return row?.count ?? 0;
	}

	async listLinkedAgentsProjection(
		sessionId?: string,
		limit = 20,
	): Promise<AgentTaskLinkedAgentProjection[]> {
		const rows = await this.#db()
			.select({
				agentId: agentLinks.agentId,
				childSessionId: agentLinks.childSessionId,
				parentSessionId: agentLinks.parentSessionId,
				status: agentLinks.status,
				surface: agentLinks.surface,
				updatedAtMs: agentLinks.updatedAtMs,
				workspaceKind: agentLinks.workspaceKind,
			})
			.from(agentLinks)
			.where(
				and(
					inArray(agentLinks.status, ["active", "paused_awaiting_user", "waiting_for_parent"]),
					...(sessionId === undefined ? [] : [eq(agentLinks.parentSessionId, sessionId)]),
				),
			)
			.orderBy(desc(agentLinks.updatedAtMs))
			.limit(limit);
		return rows.map((row) => ({
			id: row.agentId,
			kind: row.surface === "goal" ? "goal" : "workspace",
			parentSessionId: row.parentSessionId,
			sessionId: row.childSessionId,
			status: row.status,
			title: `${row.workspaceKind ?? row.surface} (${row.agentId})`,
			updatedAtMs: row.updatedAtMs,
		}));
	}

	async listNonTerminalTasks(): Promise<AgentTaskRow[]> {
		return await this.#db()
			.select()
			.from(agentTasks)
			.where(inArray(agentTasks.status, ["queued", "running", "waiting_input"]))
			.orderBy(asc(agentTasks.createdAtMs));
	}

	async listExpiredActiveTasks(nowMs = this.#now()): Promise<AgentTaskRow[]> {
		return await this.#db()
			.select()
			.from(agentTasks)
			.where(
				and(
					inArray(agentTasks.status, ["queued", "running", "waiting_input"]),
					lte(agentTasks.deadlineAtMs, nowMs),
				),
			);
	}

	async pruneTerminalOlderThan(cutoffMs: number): Promise<readonly string[]> {
		const rows = await this.#db()
			.delete(agentTasks)
			.where(
				and(
					inArray(agentTasks.status, ["completed", "failed", "cancelled", "timed_out"]),
					isNotNull(agentTasks.completedAtMs),
					lt(agentTasks.completedAtMs, cutoffMs),
				),
			)
			.returning({ id: agentTasks.id });
		return rows.map((r) => r.id);
	}
}
