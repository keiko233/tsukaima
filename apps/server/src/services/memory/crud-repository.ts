import { and, asc, desc, eq, inArray, isNull, like, or, type SQL } from "drizzle-orm";
import type { MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import { memories } from "@tsukaima/db";
import { recordAudit } from "./session-ownership.ts";
import {
	combine,
	computeMemoryDedupeKey,
	mergeEvidence,
	nowIso,
	parseEvidence,
	pinnedValue,
	polarity,
	textOverlap,
} from "./tokenizer-scoring.ts";
import type {
	MemoryCreateInput,
	MemoryListFilters,
	MemoryRow,
	MemoryRuntimeContext,
	MemoryUpdateInput,
} from "./types.ts";

export async function listMemories(
	ctx: MemoryRuntimeContext,
	filters: MemoryListFilters = {},
): Promise<MemoryRow[]> {
	const database = ctx.db();
	const conditions: (SQL | undefined)[] = [];
	if (filters.status !== undefined) conditions.push(eq(memories.status, filters.status));
	if (filters.scope !== undefined) conditions.push(eq(memories.scope, filters.scope));
	if (filters.kind !== undefined) conditions.push(eq(memories.kind, filters.kind));
	if (filters.conversationId !== undefined) {
		conditions.push(eq(memories.conversationId, filters.conversationId));
	}
	if (filters.subjectUserId !== undefined) {
		conditions.push(eq(memories.subjectUserId, filters.subjectUserId));
	}
	if (filters.projectId !== undefined) conditions.push(eq(memories.projectId, filters.projectId));
	if (filters.query !== undefined && filters.query.trim().length > 0) {
		const pattern = `%${filters.query.trim()}%`;
		conditions.push(
			or(
				like(memories.summary, pattern),
				like(memories.content, pattern),
				like(memories.dedupeKey, pattern),
			),
		);
	}
	return database
		.select()
		.from(memories)
		.where(combine(conditions))
		.orderBy(desc(memories.pinned), desc(memories.updatedAt), asc(memories.id))
		.limit(Math.max(1, filters.limit ?? 100))
		.offset(Math.max(0, filters.offset ?? 0));
}

export async function getMemory(
	ctx: MemoryRuntimeContext,
	id: string,
): Promise<MemoryRow | undefined> {
	const [row] = await ctx.db().select().from(memories).where(eq(memories.id, id)).limit(1);
	return row;
}

export async function applySupersede(
	ctx: MemoryRuntimeContext,
	targets: readonly MemoryRow[],
	supersededBy: string,
	now: string,
): Promise<string[]> {
	if (targets.length === 0) return [];
	const database = ctx.db();
	for (const target of targets) {
		const evidence = mergeEvidence(target.evidenceJson, { supersededBy }, now);
		const [updated] = await database
			.update(memories)
			.set({
				evidenceJson: evidence,
				revokedAt: now,
				status: "revoked",
				updatedAt: now,
			})
			.where(eq(memories.id, target.id))
			.returning();
		if (updated !== undefined) await ctx.onMemoryMutated?.(updated);
	}
	return targets.map((target) => target.id);
}

export async function supersedeConflicts(
	ctx: MemoryRuntimeContext,
	input: {
		readonly conversationId: string | null;
		readonly excludeId: string;
		readonly kind: string;
		readonly projectId: string | null;
		readonly scope: string;
		readonly subjectUserId: string | null;
		readonly supersedes: readonly string[] | undefined;
		readonly supersededBy: string;
		readonly text: string;
	},
): Promise<string[]> {
	const database = ctx.db();
	const now = nowIso(ctx.now());
	const targets = new Map<string, MemoryRow>();
	if (input.supersedes !== undefined && input.supersedes.length > 0) {
		const rows = await database
			.select()
			.from(memories)
			.where(
				or(
					inArray(memories.id, [...input.supersedes]),
					inArray(memories.dedupeKey, [...input.supersedes]),
				),
			);
		for (const row of rows) if (row.id !== input.excludeId) targets.set(row.id, row);
	}
	if (!["fact", "preference", "setting", "person", "relationship", "style"].includes(input.kind)) {
		return applySupersede(ctx, [...targets.values()], input.supersededBy, now);
	}
	const candidates = await database
		.select()
		.from(memories)
		.where(
			and(
				eq(memories.status, "active"),
				eq(memories.scope, input.scope as MemoryScope),
				eq(memories.kind, input.kind),
				isNull(memories.revokedAt),
			),
		)
		.limit(200);
	const textPolarity = polarity(input.text);
	for (const candidate of candidates) {
		if (candidate.id === input.excludeId) continue;
		if (
			candidate.conversationId !== input.conversationId ||
			candidate.subjectUserId !== input.subjectUserId ||
			candidate.projectId !== input.projectId
		) {
			continue;
		}
		const overlap = textOverlap(input.text, `${candidate.summary}\n${candidate.content}`);
		if (overlap >= 0.3 && polarity(candidate.content) !== textPolarity) {
			targets.set(candidate.id, candidate);
		}
	}
	return applySupersede(ctx, [...targets.values()], input.supersededBy, now);
}

export async function createMemory(
	ctx: MemoryRuntimeContext,
	input: MemoryCreateInput,
): Promise<{ memory: MemoryRow; merged: boolean }> {
	const database = ctx.db();
	const nowDate = ctx.now();
	const now = nowIso(nowDate);
	const id = ctx.id();
	const dedupeKey =
		input.dedupeKey ??
		computeMemoryDedupeKey({
			conversationId: input.conversationId,
			kind: input.kind,
			projectId: input.projectId,
			scope: input.scope,
			subjectUserId: input.subjectUserId,
			text: input.summary,
		});
	const evidence =
		input.evidence ??
		(input.evidenceJson === undefined ? undefined : parseEvidence(input.evidenceJson));
	{
		const [existing] = await database
			.select()
			.from(memories)
			.where(eq(memories.dedupeKey, dedupeKey))
			.limit(1);
		if (existing !== undefined) {
			if (existing.status === "revoked" || existing.status === "rejected") {
				const allowRevive = input.allowRevive === true && input.createdBy !== "task";
				if (!allowRevive) {
					ctx.logger.debug("memory create skipped for tombstoned dedupe key", {
						createdBy: input.createdBy ?? "agent",
						kind: existing.kind,
						memoryId: existing.id,
						scope: existing.scope,
						status: existing.status,
					});
					return { memory: existing, merged: false };
				}
			}
			const status =
				existing.status === "revoked" || existing.status === "rejected"
					? (input.status ?? "active")
					: input.status === "active"
						? "active"
						: existing.status;
			const confidence =
				input.confidence === undefined
					? existing.confidence
					: 1 - (1 - existing.confidence) * (1 - input.confidence);
			const textChanged =
				input.summary !== existing.summary ||
				(input.content !== undefined && input.content !== existing.content);
			const [updated] = await database
				.update(memories)
				.set({
					confidence,
					content: input.content ?? existing.content,
					...(textChanged ? { embeddingJson: null, embeddingModel: null } : {}),
					evidenceJson: mergeEvidence(existing.evidenceJson, evidence ?? {}, now),
					expiresAt: input.expiresAt ?? existing.expiresAt,
					importance: Math.max(existing.importance, input.importance ?? 0),
					pinned: Math.max(existing.pinned, pinnedValue(input.pinned)),
					revokedAt: null,
					status,
					summary: input.summary,
					updatedAt: now,
				})
				.where(eq(memories.id, existing.id))
				.returning();
			const memory = updated ?? existing;
			await ctx.onMemoryMutated?.(memory);
			if (existing.status === "pending" || memory.status === "pending") {
				ctx.onPendingChanged?.();
			}
			await recordAudit(ctx, "memory.merge", memory, "ok");
			ctx.logger.debug("memory merged", {
				kind: memory.kind,
				memoryId: memory.id,
				scope: memory.scope,
				status: memory.status,
			});
			if (textChanged) void ctx.scheduleEmbeddingBackfill();
			return { memory, merged: true };
		}
	}
	const superseded = await supersedeConflicts(ctx, {
		conversationId: input.conversationId ?? null,
		excludeId: id,
		kind: input.kind,
		projectId: input.projectId ?? null,
		scope: input.scope,
		subjectUserId: input.subjectUserId ?? null,
		supersedes: input.supersedes,
		supersededBy: id,
		text: `${input.summary}\n${input.content ?? ""}`,
	});
	const [row] = await database
		.insert(memories)
		.values({
			confidence: input.confidence ?? 0.8,
			content: input.content ?? input.summary,
			conversationId: input.conversationId ?? null,
			createdAt: now,
			createdBy: input.createdBy ?? "agent",
			dedupeKey,
			...(evidence === undefined ? {} : { evidenceJson: JSON.stringify(evidence) }),
			expiresAt: input.expiresAt ?? null,
			...(input.extractionModel === undefined ? {} : { extractionModel: input.extractionModel }),
			...(input.extractionPromptVersion === undefined
				? {}
				: { extractionPromptVersion: input.extractionPromptVersion }),
			id,
			importance: input.importance ?? 0.5,
			kind: input.kind,
			pinned: pinnedValue(input.pinned),
			projectId: input.projectId ?? null,
			revokedAt: null,
			scope: input.scope,
			sourceActivityId: input.sourceActivityId ?? null,
			sourceConversationId: input.sourceConversationId ?? input.conversationId ?? null,
			sourceEntryId: input.sourceEntryId ?? null,
			sourceMessageId: input.sourceMessageId ?? null,
			status: input.status ?? "active",
			subjectUserId: input.subjectUserId ?? null,
			summary: input.summary,
			updatedAt: now,
			visibility: input.visibility ?? "private",
		})
		.returning();
	if (row === undefined) throw new Error("Memory insert did not return a row");
	await ctx.onMemoryMutated?.(row);
	if (row.status === "pending") ctx.onPendingChanged?.();
	await recordAudit(ctx, "memory.create", row, "ok");
	void ctx.scheduleEmbeddingBackfill();
	if (superseded.length > 0) {
		ctx.logger.info("memory superseded stale rows", {
			count: superseded.length,
			memoryId: row.id,
		});
	}
	ctx.logger.debug("memory created", {
		kind: row.kind,
		memoryId: row.id,
		scope: row.scope,
		status: row.status,
	});
	return { memory: row, merged: false };
}

export async function updateMemory(
	ctx: MemoryRuntimeContext,
	input: MemoryUpdateInput,
): Promise<MemoryRow> {
	const database = ctx.db();
	const existing = await getMemory(ctx, input.id);
	if (existing === undefined) throw new Error("Memory not found");
	const nowDate = ctx.now();
	const now = nowIso(nowDate);
	const textChanged =
		(input.summary !== undefined && input.summary !== existing.summary) ||
		(input.content !== undefined && input.content !== existing.content);
	const dedupeKey =
		input.dedupeKey === null
			? null
			: (input.dedupeKey ??
				(textChanged
					? computeMemoryDedupeKey({
							conversationId: existing.conversationId,
							kind: input.kind ?? existing.kind,
							projectId: existing.projectId,
							scope: existing.scope,
							subjectUserId: existing.subjectUserId,
							text: input.summary ?? existing.summary,
						})
					: existing.dedupeKey));
	const summary = input.summary ?? existing.summary;
	const content = input.content ?? existing.content;
	const status = input.status ?? existing.status;
	const superseded =
		status === "active" || (input.supersedes !== undefined && input.supersedes.length > 0)
			? await supersedeConflicts(ctx, {
					conversationId: existing.conversationId,
					excludeId: existing.id,
					kind: input.kind ?? existing.kind,
					projectId: existing.projectId,
					scope: existing.scope,
					subjectUserId: existing.subjectUserId,
					supersedes: input.supersedes,
					supersededBy: existing.id,
					text: `${summary}\n${content}`,
				})
			: [];
	const [row] = await database
		.update(memories)
		.set({
			confidence: input.confidence ?? existing.confidence,
			content,
			dedupeKey,
			...(textChanged ? { embeddingJson: null, embeddingModel: null } : {}),
			...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
			importance: input.importance ?? existing.importance,
			kind: input.kind ?? existing.kind,
			pinned: input.pinned === undefined ? existing.pinned : pinnedValue(input.pinned),
			revokedAt: status === "revoked" ? (existing.revokedAt ?? now) : null,
			status,
			summary,
			updatedAt: now,
			visibility: input.visibility ?? existing.visibility,
		})
		.where(eq(memories.id, existing.id))
		.returning();
	if (row === undefined) throw new Error("Memory update did not return a row");
	await ctx.onMemoryMutated?.(row);
	if (existing.status === "pending" || row.status === "pending") ctx.onPendingChanged?.();
	await recordAudit(ctx, "memory.update", row, "ok");
	if (textChanged) void ctx.scheduleEmbeddingBackfill();
	if (superseded.length > 0) {
		ctx.logger.info("memory update superseded stale rows", {
			count: superseded.length,
			memoryId: row.id,
		});
	}
	ctx.logger.debug("memory updated", {
		kind: row.kind,
		memoryId: row.id,
		scope: row.scope,
		status: row.status,
	});
	return row;
}

export async function setMemoryStatus(
	ctx: MemoryRuntimeContext,
	id: string,
	status: MemoryStatus,
	previousStatus?: MemoryStatus,
): Promise<MemoryRow> {
	const now = nowIso(ctx.now());
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			revokedAt: status === "revoked" ? now : null,
			status,
			updatedAt: now,
		})
		.where(eq(memories.id, id))
		.returning();
	if (row === undefined) throw new Error("Memory status update did not return a row");
	await ctx.onMemoryMutated?.(row);
	if (previousStatus === "pending" || row.status === "pending") ctx.onPendingChanged?.();
	await recordAudit(ctx, `memory.${status}`, row, "ok");
	return row;
}

export async function approveMemory(ctx: MemoryRuntimeContext, id: string): Promise<MemoryRow> {
	const existing = await getMemory(ctx, id);
	if (existing === undefined) throw new Error("Memory not found");
	if (existing.status !== "pending" && existing.status !== "active") {
		throw new Error(`Only pending memories can be approved (current: ${existing.status})`);
	}
	return setMemoryStatus(ctx, id, "active", existing.status);
}

export async function rejectMemory(ctx: MemoryRuntimeContext, id: string): Promise<MemoryRow> {
	const existing = await getMemory(ctx, id);
	if (existing === undefined) throw new Error("Memory not found");
	if (existing.status !== "pending") {
		throw new Error(`Only pending memories can be rejected (current: ${existing.status})`);
	}
	return setMemoryStatus(ctx, id, "rejected", existing.status);
}

export async function revokeMemory(ctx: MemoryRuntimeContext, id: string): Promise<MemoryRow> {
	const existing = await getMemory(ctx, id);
	if (existing === undefined) throw new Error("Memory not found");
	const now = nowIso(ctx.now());
	const [row] = await ctx
		.db()
		.update(memories)
		.set({ revokedAt: existing.revokedAt ?? now, status: "revoked", updatedAt: now })
		.where(eq(memories.id, id))
		.returning();
	if (row === undefined) throw new Error("Memory revoke did not return a row");
	await ctx.onMemoryMutated?.(row);
	if (existing.status === "pending") ctx.onPendingChanged?.();
	await recordAudit(ctx, "memory.revoke", row, "ok");
	ctx.logger.debug("memory revoked", {
		kind: row.kind,
		memoryId: row.id,
		scope: row.scope,
	});
	return row;
}

export async function pinMemory(
	ctx: MemoryRuntimeContext,
	id: string,
	pinned: boolean,
): Promise<MemoryRow> {
	const existing = await getMemory(ctx, id);
	if (existing === undefined) throw new Error("Memory not found");
	const [row] = await ctx
		.db()
		.update(memories)
		.set({ pinned: pinnedValue(pinned), updatedAt: nowIso(ctx.now()) })
		.where(eq(memories.id, id))
		.returning();
	if (row === undefined) throw new Error("Memory pin did not return a row");
	await ctx.onMemoryMutated?.(row);
	await recordAudit(ctx, pinned ? "memory.pin" : "memory.unpin", row, "ok");
	return row;
}
