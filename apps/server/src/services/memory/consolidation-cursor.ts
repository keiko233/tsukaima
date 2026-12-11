import { and, asc, desc, eq, gt, inArray, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { memoryConsolidationState, messages } from "@tsukaima/db";
import type { ConsolidationMessage } from "./consolidation-parser.ts";
import { sessionWarmState } from "./recall-engine.ts";
import { combine, nowIso } from "./tokenizer-scoring.ts";
import type { ConsolidationCursor, MemoryRuntimeContext } from "./types.ts";

export async function saveConsolidationState(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	patch: Partial<Omit<typeof memoryConsolidationState.$inferInsert, "conversationId">>,
): Promise<void> {
	const updatedAt = nowIso(ctx.now());
	await ctx
		.db()
		.insert(memoryConsolidationState)
		.values({ ...patch, conversationId, updatedAt })
		.onConflictDoUpdate({
			set: { ...patch, updatedAt },
			target: memoryConsolidationState.conversationId,
		});
}

export async function resetConsolidationState(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<void> {
	await ctx
		.db()
		.delete(memoryConsolidationState)
		.where(eq(memoryConsolidationState.conversationId, conversationId));
}

export async function consolidationCursor(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<ConsolidationCursor> {
	const [row] = await ctx
		.db()
		.select()
		.from(memoryConsolidationState)
		.where(eq(memoryConsolidationState.conversationId, conversationId))
		.limit(1);
	if (row !== undefined) {
		return {
			droppedBatches: row.droppedBatches,
			failedBatchKey: row.failedBatchKey,
			failureCount: row.failureCount,
			pendingSince: row.pendingSince,
			watermarkMessageId: row.watermarkMessageId,
			watermarkOccurredAt: row.watermarkOccurredAt,
		};
	}
	const legacy = await sessionWarmState(ctx, conversationId);
	const legacyId = legacy?.evidence.compactedThroughMessageId;
	const legacyAt = legacy?.evidence.compactedThroughAt;
	return {
		droppedBatches: 0,
		failedBatchKey: null,
		failureCount: 0,
		pendingSince: null,
		watermarkMessageId: typeof legacyId === "string" ? legacyId : null,
		watermarkOccurredAt: typeof legacyAt === "string" ? legacyAt : null,
	};
}

function deltaCondition(
	conversationId: string,
	cursor: Pick<ConsolidationCursor, "watermarkMessageId" | "watermarkOccurredAt">,
	through?: { readonly id: string; readonly occurredAt: string },
): SQL {
	const after =
		cursor.watermarkOccurredAt === null || cursor.watermarkMessageId === null
			? undefined
			: or(
					gt(messages.occurredAt, cursor.watermarkOccurredAt),
					and(
						eq(messages.occurredAt, cursor.watermarkOccurredAt),
						gt(messages.id, cursor.watermarkMessageId),
					),
				);
	const before =
		through === undefined
			? undefined
			: or(
					lte(messages.occurredAt, through.occurredAt),
					and(eq(messages.occurredAt, through.occurredAt), lte(messages.id, through.id)),
				);
	return combine([
		eq(messages.conversationId, conversationId),
		ne(messages.kind, "tool"),
		inArray(messages.direction, ["inbound", "outbound"]),
		after,
		before,
	]);
}

export async function messageCursor(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	messageId: string,
): Promise<{ readonly id: string; readonly occurredAt: string } | undefined> {
	const [row] = await ctx
		.db()
		.select({ id: messages.id, occurredAt: messages.occurredAt })
		.from(messages)
		.where(and(eq(messages.conversationId, conversationId), eq(messages.id, messageId)))
		.limit(1);
	return row;
}

export async function countPending(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	cursor: Pick<ConsolidationCursor, "watermarkMessageId" | "watermarkOccurredAt">,
): Promise<number> {
	const [row] = await ctx
		.db()
		.select({ value: sql<number>`count(*)` })
		.from(messages)
		.where(deltaCondition(conversationId, cursor));
	return Number(row?.value ?? 0);
}

export async function settledDelta(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	cursor: ConsolidationCursor,
	limit: number,
	through?: { readonly id: string; readonly occurredAt: string },
): Promise<ConsolidationMessage[]> {
	const condition = deltaCondition(conversationId, cursor, through);
	const first = cursor.watermarkMessageId === null;
	const rows = await ctx
		.db()
		.select({
			contentText: messages.contentText,
			direction: messages.direction,
			id: messages.id,
			occurredAt: messages.occurredAt,
			senderDisplayName: messages.senderDisplayName,
			senderExternalId: messages.senderExternalId,
			senderUserId: messages.senderUserId,
		})
		.from(messages)
		.where(condition)
		.orderBy(
			first ? desc(messages.occurredAt) : asc(messages.occurredAt),
			first ? desc(messages.id) : asc(messages.id),
		)
		.limit(Math.max(1, limit));
	const ordered = first ? rows.toReversed() : rows;
	return ordered.map((row) => ({
		direction: row.direction,
		id: row.id,
		occurredAt: row.occurredAt,
		senderDisplayName: row.senderDisplayName,
		senderExternalId: row.senderExternalId,
		senderUserId: row.senderUserId,
		text: row.contentText ?? "",
	}));
}
