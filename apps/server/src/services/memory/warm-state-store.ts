import { and, desc, eq, inArray, isNull, like, ne } from "drizzle-orm";
import type { WarmStatePayload } from "@tsukaima/contracts";
import { chatSnapshots, conversations, memories } from "@tsukaima/db";
import {
	MEMORY_CONSOLIDATION_PROMPT_VERSION,
	WARM_STATE_EVIDENCE_KEY,
	type ConsolidationMessage,
} from "./consolidation-parser.ts";
import { renderWarmStateLines } from "./consolidation-state.ts";
import { createMemory } from "./crud-repository.ts";
import { chatSessionIds, recordAudit, warmKeyForSession } from "./session-ownership.ts";
import { hashText, nowIso, parseEvidence, snippet } from "./tokenizer-scoring.ts";
import {
	warmDedupeKey,
	type MemoryRow,
	type MemoryRuntimeContext,
	type WarmStateSession,
} from "./types.ts";

export async function supersedeWarmRows(
	ctx: MemoryRuntimeContext,
	rows: readonly MemoryRow[],
	supersededBy: string,
	now: string,
): Promise<void> {
	if (rows.length === 0) return;
	for (const row of rows) {
		const [updated] = await ctx
			.db()
			.update(memories)
			.set({
				evidenceJson: JSON.stringify({
					...parseEvidence(row.evidenceJson),
					supersededBy,
					supersededAt: now,
				}),
				revokedAt: null,
				status: "expired",
				updatedAt: now,
			})
			.where(eq(memories.id, row.id))
			.returning();
		if (updated !== undefined) await ctx.onMemoryMutated?.(updated);
	}
}

export async function writeWarmState(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
	state: WarmStatePayload,
	context: {
		readonly delta: readonly ConsolidationMessage[];
		readonly model: string;
		readonly through: ConsolidationMessage;
	},
): Promise<MemoryRow> {
	const database = ctx.db();
	const now = nowIso(ctx.now());
	const dedupeKey = await warmKeyForSession(ctx, session);
	const evidence = {
		[WARM_STATE_EVIDENCE_KEY]: state,
		compactedThroughAt: context.through.occurredAt,
		compactedThroughMessageId: context.through.id,
		messageCount: context.delta.length,
		model: context.model,
		promptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
		rangeHash: hashText(context.delta.map((row) => `${row.id}:${row.occurredAt}`).join("|")),
		startMessageId: context.delta[0]?.id,
	};
	const summary =
		state.summary.length > 0
			? snippet(state.summary, 1_000)
			: `Warm session state through ${context.through.occurredAt}.`;
	const content = renderWarmStateLines(state).join("\n") || summary;
	const [existing] = await database
		.select()
		.from(memories)
		.where(eq(memories.dedupeKey, dedupeKey))
		.limit(1);
	let memory: MemoryRow;
	if (existing !== undefined) {
		const [row] = await database
			.update(memories)
			.set({
				content,
				conversationId: session.id,
				embeddingJson: null,
				embeddingModel: null,
				evidenceJson: JSON.stringify(evidence),
				extractionModel: context.model,
				extractionPromptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
				revokedAt: null,
				sourceConversationId: session.id,
				status: "active",
				summary,
				updatedAt: now,
			})
			.where(eq(memories.id, existing.id))
			.returning();
		memory = row ?? existing;
		await ctx.onMemoryMutated?.(memory);
		void ctx.scheduleEmbeddingBackfill();
	} else {
		const created = await createMemory(ctx, {
			confidence: 0.82,
			content,
			conversationId: session.id,
			createdBy: "task",
			dedupeKey,
			evidence,
			extractionModel: context.model,
			extractionPromptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
			importance: 0.65,
			kind: "summary",
			scope: "conversation",
			sourceConversationId: session.id,
			sourceMessageId: context.through.id,
			status: "active",
			summary,
			visibility: "private",
		});
		memory = created.memory;
	}
	const sessionIds = await chatSessionIds(ctx, session.id);
	const legacyKeys = sessionIds.map((id) => `warm:${id}`);
	const legacy = await database
		.select()
		.from(memories)
		.where(
			and(
				inArray(memories.conversationId, sessionIds),
				eq(memories.kind, "summary"),
				inArray(memories.dedupeKey, legacyKeys),
				ne(memories.id, memory.id),
				inArray(memories.status, ["active", "pending"]),
			),
		);
	await supersedeWarmRows(ctx, legacy, memory.id, now);
	await recordAudit(ctx, "memory.consolidate", memory, "ok");
	return memory;
}

export async function reconcileWarmStates(
	ctx: MemoryRuntimeContext,
): Promise<{ readonly rekeyed: number; readonly revoked: number }> {
	const database = ctx.db();
	const now = nowIso(ctx.now());
	const rows = await database
		.select()
		.from(memories)
		.where(
			and(
				eq(memories.kind, "summary"),
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
				like(memories.dedupeKey, "warm:%"),
			),
		)
		.orderBy(desc(memories.updatedAt), desc(memories.id));
	if (rows.length === 0) return { rekeyed: 0, revoked: 0 };
	const conversationIds = [
		...new Set(
			rows
				.map((row) => row.conversationId)
				.filter((id): id is string => id !== null && id.length > 0),
		),
	];
	if (conversationIds.length === 0) return { rekeyed: 0, revoked: 0 };
	const [sessionRows, appliedRows] = await Promise.all([
		database
			.select({
				chatObjectId: conversations.chatObjectId,
				id: conversations.id,
				kind: conversations.kind,
			})
			.from(conversations)
			.where(inArray(conversations.id, conversationIds)),
		database
			.select({ conversationId: chatSnapshots.conversationId })
			.from(chatSnapshots)
			.where(
				and(
					inArray(chatSnapshots.conversationId, conversationIds),
					eq(chatSnapshots.status, "applied"),
				),
			),
	]);
	const sessionById = new Map(sessionRows.map((row) => [row.id, row] as const));
	const isolated = new Set(appliedRows.map((row) => row.conversationId));
	const groups = new Map<string, MemoryRow[]>();
	for (const row of rows) {
		if (row.conversationId === null) continue;
		const session = sessionById.get(row.conversationId);
		if (
			session === undefined ||
			session.kind === "workspace" ||
			session.chatObjectId === null ||
			isolated.has(session.id)
		) {
			continue;
		}
		const group = groups.get(session.chatObjectId) ?? [];
		group.push(row);
		groups.set(session.chatObjectId, group);
	}
	let rekeyed = 0;
	let revoked = 0;
	for (const [chatObjectId, group] of groups) {
		const chosen = group[0];
		if (chosen === undefined) continue;
		const canonicalKey = warmDedupeKey({
			chatObjectId,
			id: chosen.conversationId ?? "",
			kind: "private",
		});
		if (chosen.dedupeKey !== canonicalKey) {
			const collision = await database
				.select()
				.from(memories)
				.where(and(eq(memories.dedupeKey, canonicalKey), ne(memories.id, chosen.id)))
				.limit(1);
			for (const row of collision) {
				const [expiredRow] = await database
					.update(memories)
					.set({
						dedupeKey: null,
						evidenceJson: JSON.stringify({
							...parseEvidence(row.evidenceJson),
							supersededBy: chosen.id,
						}),
						status: row.status === "active" ? "expired" : row.status,
						updatedAt: now,
					})
					.where(eq(memories.id, row.id))
					.returning();
				if (expiredRow !== undefined) await ctx.onMemoryMutated?.(expiredRow);
				if (row.status === "active") revoked += 1;
			}
			const [rekeyedRow] = await database
				.update(memories)
				.set({ dedupeKey: canonicalKey })
				.where(eq(memories.id, chosen.id))
				.returning();
			if (rekeyedRow !== undefined) await ctx.onMemoryMutated?.(rekeyedRow);
			rekeyed += 1;
		}
		const rest = group.slice(1);
		if (rest.length > 0) {
			await supersedeWarmRows(ctx, rest, chosen.id, now);
			revoked += rest.length;
		}
	}
	if (rekeyed > 0 || revoked > 0) {
		ctx.logger.info("canonical warm-state reconciliation completed", {
			rekeyed,
			revoked,
		});
	}
	return { rekeyed, revoked };
}
