import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or } from "drizzle-orm";
import { memories } from "@tsukaima/db";
import { getMemory } from "./crud-repository.ts";
import { recordAudit } from "./session-ownership.ts";
import {
	canonicalTextStem,
	hygieneBatchLimit,
	mergeEvidence,
	nowIso,
} from "./tokenizer-scoring.ts";
import {
	DEFAULT_STALE_PENDING_MAX_AGE_MS,
	DEFAULT_STALE_TODO_MAX_AGE_MS,
	HYGIENE_BATCH_LIMIT,
	LOW_CONFIDENCE_THRESHOLD,
	type MemoryHygieneCandidate,
	type MemoryHygieneCandidateOptions,
	type MemoryHygieneReason,
	type MemoryRow,
	type MemoryRuntimeContext,
	type MemoryStaleExpiryOptions,
} from "./types.ts";

export async function expireDueMemories(ctx: MemoryRuntimeContext): Promise<number> {
	const now = nowIso(ctx.now());
	const rows = await ctx
		.db()
		.select({ id: memories.id, status: memories.status })
		.from(memories)
		.where(
			and(
				inArray(memories.status, ["active", "pending"]),
				lte(memories.expiresAt, now),
				isNull(memories.revokedAt),
			),
		);
	if (rows.length === 0) return 0;
	const hadPending = rows.some((row) => row.status === "pending");
	const expiredRows = await ctx
		.db()
		.update(memories)
		.set({ status: "expired", updatedAt: now })
		.where(
			inArray(
				memories.id,
				rows.map((row) => row.id),
			),
		)
		.returning();
	for (const row of expiredRows) await ctx.onMemoryMutated?.(row);
	if (hadPending) ctx.onPendingChanged?.();
	if (expiredRows.length > 0) {
		await recordAudit(
			ctx,
			"memory.expire",
			{
				id: expiredRows.map((row) => row.id).join(","),
				kind: "sweep",
				scope: "global",
				status: "expired",
			},
			"ok",
		);
		ctx.logger.info("expired due memories", { count: expiredRows.length });
	}
	return expiredRows.length;
}

export async function expireStalePendingAndTodos(
	ctx: MemoryRuntimeContext,
	options: MemoryStaleExpiryOptions = {},
): Promise<number> {
	const pendingMaxAgeMs = Math.max(0, options.pendingMaxAgeMs ?? DEFAULT_STALE_PENDING_MAX_AGE_MS);
	const todoMaxAgeMs = Math.max(0, options.todoMaxAgeMs ?? DEFAULT_STALE_TODO_MAX_AGE_MS);
	const limit = hygieneBatchLimit(options.limit);
	const database = ctx.db();
	const nowDate = ctx.now();
	const now = nowIso(nowDate);
	const pendingCutoff = nowIso(new Date(nowDate.getTime() - pendingMaxAgeMs));
	const todoCutoff = nowIso(new Date(nowDate.getTime() - todoMaxAgeMs));
	const rows = await database
		.select()
		.from(memories)
		.where(
			and(
				isNull(memories.expiresAt),
				isNull(memories.revokedAt),
				or(
					and(eq(memories.status, "pending"), lte(memories.createdAt, pendingCutoff)),
					and(
						eq(memories.status, "active"),
						eq(memories.kind, "todo"),
						lte(memories.createdAt, todoCutoff),
					),
				),
			),
		)
		.orderBy(asc(memories.createdAt), asc(memories.id))
		.limit(limit);
	if (rows.length === 0) return 0;
	for (const row of rows) {
		const staleKind = row.status === "pending" ? "pending" : "todo";
		const maxAgeMs = staleKind === "pending" ? pendingMaxAgeMs : todoMaxAgeMs;
		const evidence = mergeEvidence(
			row.evidenceJson,
			{
				agedAt: row.createdAt,
				maxAgeMs,
				previousStatus: row.status,
				reason: "stale_ttl",
				staleKind,
			},
			now,
		);
		const [updated] = await database
			.update(memories)
			.set({ evidenceJson: evidence, status: "expired", updatedAt: now })
			.where(eq(memories.id, row.id))
			.returning();
		if (updated !== undefined) await ctx.onMemoryMutated?.(updated);
	}
	const pendingCount = rows.filter((row) => row.status === "pending").length;
	if (pendingCount > 0) ctx.onPendingChanged?.();
	await recordAudit(
		ctx,
		"memory.expire_stale",
		{
			id: rows.map((row) => row.id).join(","),
			kind: "sweep",
			scope: "global",
			status: "expired",
		},
		"ok",
		"stale_ttl",
	);
	ctx.logger.info("expired stale memories", {
		count: rows.length,
		pending: pendingCount,
		todos: rows.length - pendingCount,
	});
	return rows.length;
}

export async function hygieneAuditCandidates(
	ctx: MemoryRuntimeContext,
	options: MemoryHygieneCandidateOptions = {},
): Promise<MemoryHygieneCandidate[]> {
	const limit = hygieneBatchLimit(options.limit);
	const database = ctx.db();
	const nowDate = ctx.now();
	const pendingCutoff = nowIso(
		new Date(
			nowDate.getTime() - Math.max(0, options.pendingMaxAgeMs ?? DEFAULT_STALE_PENDING_MAX_AGE_MS),
		),
	);
	const todoCutoff = nowIso(
		new Date(
			nowDate.getTime() - Math.max(0, options.todoMaxAgeMs ?? DEFAULT_STALE_TODO_MAX_AGE_MS),
		),
	);
	const reasonsById = new Map<string, { memory: MemoryRow; reasons: Set<MemoryHygieneReason> }>();
	const add = (rows: readonly MemoryRow[], reason: MemoryHygieneReason): void => {
		for (const row of rows) {
			const existing = reasonsById.get(row.id);
			if (existing === undefined) {
				reasonsById.set(row.id, { memory: row, reasons: new Set([reason]) });
			} else {
				existing.reasons.add(reason);
			}
		}
	};
	add(
		await database
			.select()
			.from(memories)
			.where(
				and(
					eq(memories.status, "pending"),
					isNull(memories.expiresAt),
					isNull(memories.revokedAt),
					lte(memories.createdAt, pendingCutoff),
				),
			)
			.orderBy(asc(memories.createdAt), asc(memories.id))
			.limit(limit),
		"stale_pending",
	);
	add(
		await database
			.select()
			.from(memories)
			.where(
				and(
					eq(memories.status, "active"),
					eq(memories.kind, "todo"),
					isNull(memories.expiresAt),
					isNull(memories.revokedAt),
					lte(memories.createdAt, todoCutoff),
				),
			)
			.orderBy(asc(memories.createdAt), asc(memories.id))
			.limit(limit),
		"stale_todo",
	);
	add(
		await database
			.select()
			.from(memories)
			.where(
				and(
					inArray(memories.status, ["active", "pending"]),
					isNull(memories.revokedAt),
					lt(memories.confidence, LOW_CONFIDENCE_THRESHOLD),
				),
			)
			.orderBy(asc(memories.confidence), desc(memories.updatedAt), asc(memories.id))
			.limit(limit),
		"low_confidence",
	);
	const duplicatePool = await database
		.select()
		.from(memories)
		.where(
			and(
				inArray(memories.status, ["active", "pending"]),
				isNull(memories.revokedAt),
				isNotNull(memories.conversationId),
			),
		)
		.orderBy(desc(memories.updatedAt), asc(memories.id))
		.limit(HYGIENE_BATCH_LIMIT * 2);
	const duplicateGroups = new Map<string, MemoryRow[]>();
	for (const row of duplicatePool) {
		const stem = canonicalTextStem(`${row.summary}\n${row.content}`);
		if (stem.length === 0) continue;
		const key = `${row.kind}\u0000${stem}`;
		const group = duplicateGroups.get(key);
		if (group === undefined) {
			duplicateGroups.set(key, [row]);
		} else {
			group.push(row);
		}
	}
	for (const group of duplicateGroups.values()) {
		const conversationIds = new Set(
			group
				.map((row) => row.conversationId)
				.filter((conversationId): conversationId is string => conversationId !== null),
		);
		if (conversationIds.size < 2) continue;
		add(group, "cross_conversation_duplicate");
	}
	return [...reasonsById.values()]
		.toSorted((left, right) => {
			if (right.reasons.size !== left.reasons.size) return right.reasons.size - left.reasons.size;
			if (left.memory.updatedAt !== right.memory.updatedAt) {
				return left.memory.updatedAt.localeCompare(right.memory.updatedAt);
			}
			return left.memory.id.localeCompare(right.memory.id);
		})
		.slice(0, limit)
		.map(({ memory, reasons }) => ({ memory, reasons: [...reasons].toSorted() }));
}

export async function revokeForHygiene(
	ctx: MemoryRuntimeContext,
	input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
	},
): Promise<MemoryRow> {
	const existing = await getMemory(ctx, input.id);
	if (existing === undefined) throw new Error("Memory not found");
	const now = nowIso(ctx.now());
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			evidenceJson: mergeEvidence(existing.evidenceJson, input.evidence, now),
			revokedAt: existing.revokedAt ?? now,
			status: "revoked",
			updatedAt: now,
		})
		.where(eq(memories.id, input.id))
		.returning();
	if (row === undefined) throw new Error("Memory revoke did not return a row");
	await ctx.onMemoryMutated?.(row);
	if (existing.status === "pending") ctx.onPendingChanged?.();
	await recordAudit(ctx, "memory.revoke", row, "ok", "hygiene_run");
	return row;
}

export async function resolveForHygiene(
	ctx: MemoryRuntimeContext,
	input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
	},
): Promise<MemoryRow> {
	const existing = await getMemory(ctx, input.id);
	if (existing === undefined) throw new Error("Memory not found");
	if (existing.kind !== "todo") {
		throw new Error("Only todo memories can be resolved by a hygiene run");
	}
	if (existing.status === "revoked" || existing.status === "rejected") {
		throw new Error(`Cannot resolve a ${existing.status} memory`);
	}
	const now = nowIso(ctx.now());
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			evidenceJson: mergeEvidence(existing.evidenceJson, input.evidence, now),
			status: "expired",
			updatedAt: now,
		})
		.where(eq(memories.id, input.id))
		.returning();
	if (row === undefined) throw new Error("Memory resolve did not return a row");
	await ctx.onMemoryMutated?.(row);
	await recordAudit(ctx, "memory.resolve", row, "ok", "hygiene_run");
	return row;
}

export async function supersedeForHygiene(
	ctx: MemoryRuntimeContext,
	input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
		readonly targetId: string;
	},
): Promise<MemoryRow> {
	const existing = await getMemory(ctx, input.id);
	if (existing === undefined) throw new Error("Memory not found");
	const target = await getMemory(ctx, input.targetId);
	if (target === undefined) throw new Error("Target memory not found");
	if (existing.id === target.id) throw new Error("Cannot supersede a memory with itself");
	const now = nowIso(ctx.now());
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			evidenceJson: mergeEvidence(
				existing.evidenceJson,
				{ ...input.evidence, supersededBy: target.id },
				now,
			),
			revokedAt: existing.revokedAt ?? now,
			status: "revoked",
			updatedAt: now,
		})
		.where(eq(memories.id, input.id))
		.returning();
	if (row === undefined) throw new Error("Memory supersede did not return a row");
	await ctx.onMemoryMutated?.(row);
	if (existing.status === "pending") ctx.onPendingChanged?.();
	await recordAudit(ctx, "memory.supersede", row, "ok", "hygiene_run");
	return row;
}

export async function mergeForHygiene(
	ctx: MemoryRuntimeContext,
	input: {
		readonly evidence: Record<string, unknown>;
		readonly redundantIds: readonly string[];
		readonly runId: string;
		readonly targetId: string;
	},
): Promise<{ readonly mergedIds: readonly string[]; readonly target: MemoryRow }> {
	const target = await getMemory(ctx, input.targetId);
	if (target === undefined) throw new Error("Target memory not found");
	const redundantIds = [...new Set(input.redundantIds.filter((id) => id !== input.targetId))].slice(
		0,
		200,
	);
	if (redundantIds.length === 0) return { mergedIds: [], target };
	const database = ctx.db();
	const now = nowIso(ctx.now());
	const rows = await database.select().from(memories).where(inArray(memories.id, redundantIds));
	if (rows.length !== redundantIds.length)
		throw new Error("One or more redundant memories not found");
	const confidence = Math.max(target.confidence, ...rows.map((row) => row.confidence));
	const importance = Math.max(target.importance, ...rows.map((row) => row.importance));
	const pinned = Math.max(target.pinned, ...rows.map((row) => row.pinned));
	const updatedRedundant: MemoryRow[] = [];
	const updatedTarget = database.transaction((tx) => {
		const [row] = tx
			.update(memories)
			.set({
				confidence,
				evidenceJson: mergeEvidence(
					target.evidenceJson,
					{
						...input.evidence,
						mergedMemoryIds: redundantIds,
					},
					now,
				),
				importance,
				pinned,
				updatedAt: now,
			})
			.where(eq(memories.id, target.id))
			.returning()
			.all();
		if (row === undefined) throw new Error("Memory merge did not return a row");
		for (const redundant of rows) {
			const [revokedRow] = tx
				.update(memories)
				.set({
					evidenceJson: mergeEvidence(
						redundant.evidenceJson,
						{
							...input.evidence,
							hygieneRunId: input.runId,
							supersededBy: target.id,
						},
						now,
					),
					revokedAt: redundant.revokedAt ?? now,
					status: "revoked",
					updatedAt: now,
				})
				.where(eq(memories.id, redundant.id))
				.returning()
				.all();
			if (revokedRow !== undefined) updatedRedundant.push(revokedRow);
		}
		return row;
	});
	await ctx.onMemoryMutated?.(updatedTarget);
	for (const revokedRow of updatedRedundant) await ctx.onMemoryMutated?.(revokedRow);
	if (rows.some((redundant) => redundant.status === "pending")) ctx.onPendingChanged?.();
	for (const redundant of rows) {
		await recordAudit(ctx, "memory.supersede", redundant, "ok", "hygiene_run");
		await recordAudit(ctx, "memory.merge", redundant, "ok", "hygiene_run");
	}
	return { mergedIds: redundantIds, target: updatedTarget };
}
