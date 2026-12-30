import { randomUUID } from "node:crypto";
import {
	GOAL_STEP_EVENT_MAX_PER_GOAL,
	goalStepEventSourceSchema,
	goalBudgetSchema,
	goalCheckpointSchema,
	goalNotificationStateSchema,
	goalStopPolicySchema,
	goalUsageSchema,
	type GoalBudget,
	type GoalChecklistItem,
	type GoalCheckpoint,
	type GoalEvent,
	type GoalEventType,
	type GoalListInput,
	type GoalNotificationState,
	type GoalRecord,
	type GoalStatus,
	type GoalStepEventPayload,
	type GoalStepEventSource,
	type GoalStopPolicy,
	type GoalUsage,
} from "@tsukaima/contracts";
import { chatObjects, conversations, goalEvents, goals, type TsukaimaDatabase } from "@tsukaima/db";
import { and, asc, desc, eq, gt, gte, inArray, lt, sql } from "drizzle-orm";
import type { FrozenGoalOwnership } from "./goal-authorization.ts";
import { resolveGoalNotebookKey } from "./goal-notebook-key.ts";
import { assertGoalTransition } from "./goal-state-machine.ts";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
	if (raw === null || raw === undefined || raw.length === 0) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function rowToGoalRecord(row: typeof goals.$inferSelect): GoalRecord {
	return {
		activeExecutionId: row.activeExecutionId,
		activeJobId: row.activeJobId,
		adapterKind: row.adapterKind,
		allowedCapabilities: parseJson<string[]>(row.allowedCapabilitiesJson, []),
		authChainSnapshotJson: row.authChainSnapshotJson,
		budget: goalBudgetSchema.parse(parseJson(row.budgetJson, {})),
		checklist: parseJson<GoalChecklistItem[]>(row.checklistJson, []),
		checkpoint: goalCheckpointSchema.parse(parseJson(row.checkpointJson, {})),
		constraints: parseJson<string[]>(row.constraintsJson, []),
		createdAt: row.createdAt,
		durableConversationId: row.durableConversationId,
		failureReason: row.failureReason,
		id: row.id,
		lastHeartbeatAt: row.lastHeartbeatAt,
		nextRunAt: row.nextRunAt,
		notebookKey: row.notebookKey,
		notificationState: goalNotificationStateSchema.parse(parseJson(row.notificationStateJson, {})),
		objective: row.objective,
		originChatKind: row.originChatKind,
		ownerDisplayName: row.ownerDisplayName,
		ownerIsAdmin: row.ownerIsAdmin === 1,
		ownerPlatformId: row.ownerPlatformId,
		ownerUserId: row.ownerUserId,
		parentChatObjectId: row.parentChatObjectId,
		parentSessionId: row.parentSessionId,
		sessionId: row.sessionId,
		stage: row.stage,
		status: row.status,
		stopPolicy: goalStopPolicySchema.parse(parseJson(row.stopPolicyJson, {})),
		summary: row.summary,
		targetId: row.targetId,
		title: row.title,
		updatedAt: row.updatedAt,
		usage: goalUsageSchema.parse(parseJson(row.usageJson, {})),
		version: row.version,
	};
}

function rowToGoalEvent(row: typeof goalEvents.$inferSelect): GoalEvent {
	return {
		actorId: row.actorId,
		actorKind: row.actorKind,
		createdAt: row.createdAt,
		eventType: row.eventType as GoalEventType,
		goalId: row.goalId,
		id: row.id,
		idempotencyKey: row.idempotencyKey,
		payload: parseJson<Record<string, unknown>>(row.payloadJson, {}),
		seq: row.seq,
	};
}

export interface CreateGoalRowInput {
	readonly adapterKind: string;
	readonly allowedCapabilities: readonly string[];
	readonly authChainSnapshotJson?: string | null | undefined;
	readonly budget: GoalBudget;
	readonly checklist: readonly GoalChecklistItem[];
	readonly checkpoint?: GoalCheckpoint | undefined;
	readonly constraints: readonly string[];
	readonly idempotencyKey?: string | undefined;
	/** Explicit, validated notebook key; derived from the adapter/target/origin when omitted. */
	readonly notebook?: string | undefined;
	readonly objective: string;
	readonly ownership: FrozenGoalOwnership;
	readonly parentChatObjectId: string | null;
	readonly parentSessionId: string | null;
	readonly stage: string;
	readonly stopPolicy: GoalStopPolicy;
	readonly targetId: string | null;
	readonly title: string;
}

export interface GoalTransitionPatch {
	readonly activeExecutionId?: string | null | undefined;
	readonly activeJobId?: string | null | undefined;
	readonly checklist?: readonly GoalChecklistItem[] | undefined;
	readonly checkpoint?: GoalCheckpoint | undefined;
	readonly constraints?: readonly string[] | undefined;
	readonly failureReason?: string | null | undefined;
	readonly lastHeartbeatAt?: string | null | undefined;
	readonly nextRunAt?: string | null | undefined;
	readonly notificationState?: GoalNotificationState | undefined;
	readonly objective?: string | undefined;
	readonly stage?: string | undefined;
	readonly status?: GoalStatus | undefined;
	readonly summary?: string | null | undefined;
	readonly usage?: GoalUsage | undefined;
}

export interface AppendGoalEventInput {
	readonly actorId?: string | null | undefined;
	readonly actorKind?: string | undefined;
	readonly eventType: GoalEventType;
	readonly idempotencyKey?: string | null | undefined;
	readonly payload?: Record<string, unknown> | undefined;
}

export class GoalRepository {
	private readonly database: () => TsukaimaDatabase | undefined;

	constructor(database: () => TsukaimaDatabase | undefined) {
		this.database = database;
	}

	private requireDb(): TsukaimaDatabase {
		const db = this.database();
		if (db === undefined) throw new Error("goal_database_unavailable");
		return db;
	}

	findByIdempotencyKey(parentSessionId: string | null, idempotencyKey: string): GoalRecord | null {
		const db = this.requireDb();
		const condition =
			parentSessionId === null
				? and(sql`${goals.parentSessionId} IS NULL`, eq(goals.idempotencyKey, idempotencyKey))
				: and(eq(goals.parentSessionId, parentSessionId), eq(goals.idempotencyKey, idempotencyKey));
		const row = db.select().from(goals).where(condition).get();
		return row === undefined ? null : rowToGoalRecord(row);
	}

	create(input: CreateGoalRowInput): { readonly created: boolean; readonly goal: GoalRecord } {
		const db = this.requireDb();
		if (input.idempotencyKey !== undefined) {
			const existing = this.findByIdempotencyKey(input.parentSessionId, input.idempotencyKey);
			if (existing !== null) return { created: false, goal: existing };
		}

		const nowIso = new Date().toISOString();
		const goalId = `goal_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
		const chatObjectId = `chat_${goalId}`;
		const sessionId = `sess_${goalId}`;
		const durableConversationId = `goal:${goalId}`;
		const defaultUsage = goalUsageSchema.parse({});
		const defaultCheckpoint = goalCheckpointSchema.parse(input.checkpoint ?? {});
		const defaultNotification = goalNotificationStateSchema.parse({});
		const notebookKey = resolveGoalNotebookKey({
			adapterKind: input.adapterKind,
			goalId,
			notebookKey: input.notebook,
			originChatKind: input.ownership.originChatKind,
			ownerPlatformId: input.ownership.ownerPlatformId,
			ownerUserId: input.ownership.ownerUserId,
			parentChatObjectId: input.parentChatObjectId,
			targetId: input.targetId,
		});

		db.transaction((tx) => {
			tx.insert(chatObjects)
				.values({
					createdAt: nowIso,
					id: chatObjectId,
					kind: "goal",
					platformConversationId: goalId,
					status: "active",
					title: input.title,
					updatedAt: nowIso,
				})
				.run();
			tx.insert(conversations)
				.values({
					chatObjectId,
					createdAt: nowIso,
					durableConversationId,
					id: sessionId,
					isReceiving: 1,
					kind: "goal",
					platformConversationId: goalId,
					status: "active",
					title: input.title,
					updatedAt: nowIso,
				})
				.run();
			tx.insert(goals)
				.values({
					adapterKind: input.adapterKind,
					allowedCapabilitiesJson: JSON.stringify(input.allowedCapabilities),
					authChainSnapshotJson: input.authChainSnapshotJson ?? null,
					budgetJson: JSON.stringify(input.budget),
					checklistJson: JSON.stringify(input.checklist),
					checkpointJson: JSON.stringify(defaultCheckpoint),
					constraintsJson: JSON.stringify(input.constraints),
					createdAt: nowIso,
					durableConversationId,
					id: goalId,
					idempotencyKey: input.idempotencyKey ?? null,
					lastHeartbeatAt: nowIso,
					notebookKey,
					notificationStateJson: JSON.stringify(defaultNotification),
					objective: input.objective,
					originChatKind: input.ownership.originChatKind,
					ownerDisplayName: input.ownership.ownerDisplayName,
					ownerIsAdmin: input.ownership.ownerIsAdmin ? 1 : 0,
					ownerPlatformId: input.ownership.ownerPlatformId,
					ownerUserId: input.ownership.ownerUserId,
					parentChatObjectId: input.parentChatObjectId,
					parentSessionId: input.parentSessionId,
					sessionId,
					stage: input.stage,
					status: "pending",
					stopPolicyJson: JSON.stringify(input.stopPolicy),
					targetId: input.targetId,
					title: input.title,
					updatedAt: nowIso,
					usageJson: JSON.stringify(defaultUsage),
					version: 1,
				})
				.run();
			tx.insert(goalEvents)
				.values({
					actorId: input.ownership.ownerPlatformId ?? input.ownership.ownerUserId ?? null,
					actorKind: input.ownership.ownerIsAdmin ? "admin" : "user",
					createdAt: nowIso,
					eventType: "created",
					goalId,
					id: `gev_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
					idempotencyKey: input.idempotencyKey ? `create:${input.idempotencyKey}` : null,
					payloadJson: JSON.stringify({
						adapterKind: input.adapterKind,
						objective: input.objective,
						targetId: input.targetId,
					}),
					seq: 1,
				})
				.run();
		});

		const createdRow = this.get(goalId);
		if (createdRow === null) throw new Error(`goal_create_failed:${goalId}`);
		return { created: true, goal: createdRow };
	}

	get(goalId: string): GoalRecord | null {
		const db = this.requireDb();
		const row = db.select().from(goals).where(eq(goals.id, goalId)).get();
		return row === undefined ? null : rowToGoalRecord(row);
	}

	/**
	 * Returns the Goal's notebook key, persisting the derived key for legacy rows. The write is
	 * conditional and deliberately skips `transition`: bumping `version` mid-step would make the
	 * runner discard an in-flight step result.
	 */
	ensureNotebookKey(goal: GoalRecord): string {
		if (goal.notebookKey !== null) return goal.notebookKey;
		const key = resolveGoalNotebookKey({ ...goal, goalId: goal.id });
		this.requireDb()
			.update(goals)
			.set({ notebookKey: key })
			.where(and(eq(goals.id, goal.id), sql`${goals.notebookKey} IS NULL`))
			.run();
		return key;
	}

	getBySessionId(sessionId: string): GoalRecord | null {
		const db = this.requireDb();
		const row = db.select().from(goals).where(eq(goals.sessionId, sessionId)).get();
		return row === undefined ? null : rowToGoalRecord(row);
	}

	list(input?: GoalListInput): readonly GoalRecord[] {
		const db = this.requireDb();
		const conditions = [];
		if (input?.adapterKind !== undefined) conditions.push(eq(goals.adapterKind, input.adapterKind));
		if (input?.parentSessionId !== undefined) {
			conditions.push(eq(goals.parentSessionId, input.parentSessionId));
		}
		if (input?.sessionId !== undefined) conditions.push(eq(goals.sessionId, input.sessionId));
		if (input?.status !== undefined) conditions.push(eq(goals.status, input.status));
		if (input?.targetId !== undefined) conditions.push(eq(goals.targetId, input.targetId));
		const limit = input?.limit ?? 100;
		const rows =
			conditions.length === 0
				? db.select().from(goals).orderBy(desc(goals.updatedAt)).limit(limit).all()
				: db
						.select()
						.from(goals)
						.where(and(...conditions))
						.orderBy(desc(goals.updatedAt))
						.limit(limit)
						.all();
		return rows.map(rowToGoalRecord);
	}

	listActiveForTarget(targetId: string): readonly GoalRecord[] {
		const db = this.requireDb();
		const rows = db
			.select()
			.from(goals)
			.where(
				and(
					eq(goals.targetId, targetId),
					inArray(goals.status, ["pending", "running", "waiting", "cancelling"]),
				),
			)
			.all();
		return rows.map(rowToGoalRecord);
	}

	listRecoverable(): readonly GoalRecord[] {
		const db = this.requireDb();
		const rows = db
			.select()
			.from(goals)
			.where(inArray(goals.status, ["pending", "running", "waiting", "cancelling"]))
			.orderBy(asc(goals.updatedAt))
			.all();
		return rows.map(rowToGoalRecord);
	}

	listRecentSettled(sinceIso: string, limit = 50): readonly GoalRecord[] {
		const db = this.requireDb();
		const rows = db
			.select()
			.from(goals)
			.where(
				and(
					inArray(goals.status, ["completed", "failed", "cancelled", "needs_attention"]),
					gte(goals.updatedAt, sinceIso),
				),
			)
			.orderBy(desc(goals.updatedAt))
			.limit(Math.max(0, limit))
			.all();
		return rows.map(rowToGoalRecord);
	}

	listEvents(goalId: string, afterSeq = 0, limit = 100, tail = false): readonly GoalEvent[] {
		const db = this.requireDb();
		const rows =
			tail && afterSeq === 0
				? db
						.select()
						.from(goalEvents)
						.where(eq(goalEvents.goalId, goalId))
						.orderBy(desc(goalEvents.seq))
						.limit(limit)
						.all()
						.toReversed()
				: db
						.select()
						.from(goalEvents)
						.where(and(eq(goalEvents.goalId, goalId), gt(goalEvents.seq, afterSeq)))
						.orderBy(asc(goalEvents.seq))
						.limit(limit)
						.all();
		return rows.map(rowToGoalEvent);
	}

	listRecentStepEvents(goalId: string, limit = 20): readonly GoalEvent[] {
		const db = this.requireDb();
		const rows = db
			.select()
			.from(goalEvents)
			.where(and(eq(goalEvents.goalId, goalId), eq(goalEvents.eventType, "step")))
			.orderBy(desc(goalEvents.seq))
			.limit(Math.max(0, limit))
			.all()
			.toReversed();
		return rows.map(rowToGoalEvent);
	}

	latestStepIndices(goalId: string): Record<GoalStepEventSource, number> {
		const db = this.requireDb();
		const rows = db
			.select({ payloadJson: goalEvents.payloadJson })
			.from(goalEvents)
			.where(and(eq(goalEvents.goalId, goalId), eq(goalEvents.eventType, "step")))
			.orderBy(desc(goalEvents.seq))
			.limit(GOAL_STEP_EVENT_MAX_PER_GOAL)
			.all();
		const indices: Record<GoalStepEventSource, number> = {
			fast_path: 0,
			planner: 0,
			recovery: 0,
		};
		for (const row of rows) {
			const payload = parseJson<Record<string, unknown>>(row.payloadJson, {});
			const parsedSource = goalStepEventSourceSchema.safeParse(payload.source);
			const index = payload.index;
			if (
				parsedSource.success &&
				typeof index === "number" &&
				Number.isInteger(index) &&
				index > indices[parsedSource.data]
			) {
				indices[parsedSource.data] = index;
			}
		}
		return indices;
	}

	/**
	 * High-frequency step trace write: never bumps `goals.version` (so GoalRunner checkpoints do
	 * not livelock), and ring-limits `step` events to the newest 200 per Goal. Lifecycle events
	 * are not pruned.
	 */
	appendStepEvent(goalId: string, payload: GoalStepEventPayload): { readonly event: GoalEvent } {
		const db = this.requireDb();
		const nowIso = new Date().toISOString();
		const id = `gev_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
		const event = db.transaction((tx) => {
			const latest = tx
				.select({ maxSeq: sql<number>`COALESCE(MAX(${goalEvents.seq}), 0)` })
				.from(goalEvents)
				.where(eq(goalEvents.goalId, goalId))
				.get();
			const row = {
				actorId: null,
				actorKind: "system",
				createdAt: nowIso,
				eventType: "step",
				goalId,
				id,
				idempotencyKey: null,
				payloadJson: JSON.stringify(payload),
				seq: (latest?.maxSeq ?? 0) + 1,
			};
			tx.insert(goalEvents).values(row).run();
			const kept = tx
				.select({ seq: goalEvents.seq })
				.from(goalEvents)
				.where(and(eq(goalEvents.goalId, goalId), eq(goalEvents.eventType, "step")))
				.orderBy(desc(goalEvents.seq))
				.limit(GOAL_STEP_EVENT_MAX_PER_GOAL)
				.all();
			const oldestKept = kept.at(-1)?.seq;
			if (oldestKept !== undefined) {
				tx.delete(goalEvents)
					.where(
						and(
							eq(goalEvents.goalId, goalId),
							eq(goalEvents.eventType, "step"),
							lt(goalEvents.seq, oldestKept),
						),
					)
					.run();
			}
			return rowToGoalEvent(row);
		});
		return { event };
	}

	appendEvent(
		goalId: string,
		event: AppendGoalEventInput,
	): { readonly duplicate: boolean; readonly event: GoalEvent } {
		const db = this.requireDb();
		if (event.idempotencyKey !== undefined && event.idempotencyKey !== null) {
			const existing = db
				.select()
				.from(goalEvents)
				.where(
					and(eq(goalEvents.goalId, goalId), eq(goalEvents.idempotencyKey, event.idempotencyKey)),
				)
				.get();
			if (existing !== undefined) {
				return { duplicate: true, event: rowToGoalEvent(existing) };
			}
		}

		const latest = db
			.select({ maxSeq: sql<number>`COALESCE(MAX(${goalEvents.seq}), 0)` })
			.from(goalEvents)
			.where(eq(goalEvents.goalId, goalId))
			.get();
		const nextSeq = (latest?.maxSeq ?? 0) + 1;
		const id = `gev_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
		const nowIso = new Date().toISOString();
		const row = {
			actorId: event.actorId ?? null,
			actorKind: event.actorKind ?? "system",
			createdAt: nowIso,
			eventType: event.eventType,
			goalId,
			id,
			idempotencyKey: event.idempotencyKey ?? null,
			payloadJson: JSON.stringify(event.payload ?? {}),
			seq: nextSeq,
		};
		db.insert(goalEvents).values(row).run();
		return { duplicate: false, event: rowToGoalEvent(row) };
	}

	transition(
		goalId: string,
		expectedVersion: number,
		patch: GoalTransitionPatch,
		event?: AppendGoalEventInput,
	): { readonly event?: GoalEvent | undefined; readonly goal: GoalRecord } | null {
		const db = this.requireDb();
		const current = this.get(goalId);
		if (current === null || current.version !== expectedVersion) return null;
		if (patch.status !== undefined) {
			assertGoalTransition(current.status, patch.status);
		}
		const nowIso = new Date().toISOString();
		const updates: Record<string, unknown> = {
			updatedAt: nowIso,
			version: expectedVersion + 1,
		};
		if (patch.activeExecutionId !== undefined) updates.activeExecutionId = patch.activeExecutionId;
		if (patch.activeJobId !== undefined) updates.activeJobId = patch.activeJobId;
		if (patch.checklist !== undefined) updates.checklistJson = JSON.stringify(patch.checklist);
		if (patch.checkpoint !== undefined) updates.checkpointJson = JSON.stringify(patch.checkpoint);
		if (patch.constraints !== undefined)
			updates.constraintsJson = JSON.stringify(patch.constraints);
		if (patch.failureReason !== undefined) updates.failureReason = patch.failureReason;
		if (patch.lastHeartbeatAt !== undefined) updates.lastHeartbeatAt = patch.lastHeartbeatAt;
		if (patch.nextRunAt !== undefined) updates.nextRunAt = patch.nextRunAt;
		if (patch.notificationState !== undefined) {
			updates.notificationStateJson = JSON.stringify(patch.notificationState);
		}
		if (patch.objective !== undefined) updates.objective = patch.objective;
		if (patch.stage !== undefined) updates.stage = patch.stage;
		if (patch.status !== undefined) updates.status = patch.status;
		if (patch.summary !== undefined) updates.summary = patch.summary;
		if (patch.usage !== undefined) updates.usageJson = JSON.stringify(patch.usage);

		let appended: GoalEvent | undefined;
		const changed = db.transaction((tx) => {
			const updatedRows = tx
				.update(goals)
				.set(updates)
				.where(and(eq(goals.id, goalId), eq(goals.version, expectedVersion)))
				.returning({ id: goals.id })
				.all();
			if (updatedRows.length === 0) return false;
			if (event !== undefined) {
				appended = this.appendEvent(goalId, event).event;
			}
			return true;
		});
		if (!changed) return null;
		const updated = this.get(goalId);
		if (updated === null) return null;
		return { ...(appended === undefined ? {} : { event: appended }), goal: updated };
	}

	updateRunningCheckpoint(
		goalId: string,
		expectedVersion: number,
		checkpoint: GoalCheckpoint,
		nowIso = new Date().toISOString(),
	): boolean {
		const db = this.database();
		if (db === undefined) return false;
		const updatedRows = db
			.update(goals)
			.set({ checkpointJson: JSON.stringify(checkpoint), updatedAt: nowIso })
			.where(
				and(eq(goals.id, goalId), eq(goals.status, "running"), eq(goals.version, expectedVersion)),
			)
			.returning({ id: goals.id })
			.all();
		return updatedRows.length > 0;
	}

	touchHeartbeat(
		goalId: string,
		expectedVersion?: number,
		nowIso = new Date().toISOString(),
	): boolean {
		const db = this.database();
		if (db === undefined) return false;
		const condition =
			expectedVersion === undefined
				? and(eq(goals.id, goalId), eq(goals.status, "running"))
				: and(
						eq(goals.id, goalId),
						eq(goals.status, "running"),
						eq(goals.version, expectedVersion),
					);
		const updatedRows = db
			.update(goals)
			.set({ lastHeartbeatAt: nowIso, updatedAt: nowIso })
			.where(condition)
			.returning({ id: goals.id })
			.all();
		return updatedRows.length > 0;
	}

	resolveParentChatObjectId(parentSessionId: string | null): string | null {
		if (parentSessionId === null) return null;
		const db = this.requireDb();
		const row = db
			.select({ chatObjectId: conversations.chatObjectId })
			.from(conversations)
			.where(eq(conversations.id, parentSessionId))
			.get();
		return row?.chatObjectId ?? null;
	}
}
