import { and, desc, eq, ne } from "drizzle-orm";
import type { ConversationPolicy } from "@tsukaima/contracts";
import { chatSnapshots, conversationMembers, conversations, users } from "@tsukaima/db";
import {
	MEMORY_PLUGIN_ID,
	MEMORY_TASK_PERMISSIONS,
	warmDedupeKey,
	type MemoryRow,
	type MemoryRuntimeContext,
	type WarmStateSession,
} from "./types.ts";

export async function isCanonicalUser(ctx: MemoryRuntimeContext, userId: string): Promise<boolean> {
	const [row] = await ctx
		.db()
		.select({ id: users.id })
		.from(users)
		.where(eq(users.id, userId))
		.limit(1);
	return row !== undefined;
}

export async function isConversationParticipant(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	userId: string,
): Promise<boolean> {
	const [row] = await ctx
		.db()
		.select({ userId: conversationMembers.userId })
		.from(conversationMembers)
		.where(
			and(
				eq(conversationMembers.conversationId, conversationId),
				eq(conversationMembers.userId, userId),
			),
		)
		.limit(1);
	return row !== undefined;
}

export async function sessionByDurableId(
	ctx: MemoryRuntimeContext,
	durableConversationId: string,
): Promise<{ id: string; kind: string } | undefined> {
	const [row] = await ctx
		.db()
		.select({ id: conversations.id, kind: conversations.kind })
		.from(conversations)
		.where(eq(conversations.durableConversationId, durableConversationId))
		.orderBy(desc(conversations.updatedAt))
		.limit(1);
	return row;
}

export async function policyForConversation(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<ConversationPolicy | undefined> {
	return ctx.policyService?.effectivePolicy(conversationId);
}

export async function loadSession(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<{ chatObjectId: string | null; id: string; kind: string } | undefined> {
	const [row] = await ctx
		.db()
		.select({
			chatObjectId: conversations.chatObjectId,
			id: conversations.id,
			kind: conversations.kind,
		})
		.from(conversations)
		.where(eq(conversations.id, conversationId))
		.limit(1);
	return row;
}

export async function resolveSessionInput(
	ctx: MemoryRuntimeContext,
	input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
	},
): Promise<{ chatObjectId: string | null; id: string; kind: string } | undefined> {
	if (input.conversationId !== undefined) return loadSession(ctx, input.conversationId);
	if (input.durableConversationId === undefined) return undefined;
	const [row] = await ctx
		.db()
		.select({
			chatObjectId: conversations.chatObjectId,
			id: conversations.id,
			kind: conversations.kind,
		})
		.from(conversations)
		.where(eq(conversations.durableConversationId, input.durableConversationId))
		.orderBy(desc(conversations.updatedAt))
		.limit(1);
	return row;
}

export async function isSnapshotIsolated(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<boolean> {
	const [row] = await ctx
		.db()
		.select({ id: chatSnapshots.id })
		.from(chatSnapshots)
		.where(
			and(eq(chatSnapshots.conversationId, conversationId), eq(chatSnapshots.status, "applied")),
		)
		.limit(1);
	return row !== undefined;
}

export async function warmKeyForSession(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
): Promise<string> {
	return warmDedupeKey({
		...session,
		snapshotIsolated: await isSnapshotIsolated(ctx, session.id),
	});
}

export async function chatSessionIds(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<string[]> {
	const database = ctx.db();
	const [current] = await database
		.select({
			chatObjectId: conversations.chatObjectId,
			id: conversations.id,
			kind: conversations.kind,
		})
		.from(conversations)
		.where(eq(conversations.id, conversationId))
		.limit(1);
	if (current === undefined || current.kind === "workspace" || current.chatObjectId === null) {
		return [conversationId];
	}
	const [applied] = await database
		.select({ id: chatSnapshots.id })
		.from(chatSnapshots)
		.where(and(eq(chatSnapshots.conversationId, current.id), eq(chatSnapshots.status, "applied")))
		.limit(1);
	if (applied !== undefined) return [current.id];
	const siblings = await database
		.select({ id: conversations.id })
		.from(conversations)
		.where(
			and(
				eq(conversations.chatObjectId, current.chatObjectId),
				ne(conversations.kind, "workspace"),
				eq(conversations.status, "active"),
			),
		)
		.orderBy(desc(conversations.updatedAt));
	const ids = new Set<string>([current.id]);
	for (const row of siblings) ids.add(row.id);
	return [...ids];
}

export async function ownsConversationMemory(
	ctx: MemoryRuntimeContext,
	sessionId: string,
	memory: { readonly conversationId: string | null; readonly scope: string },
): Promise<boolean> {
	if (memory.conversationId === null) return true;
	if (memory.conversationId === sessionId) return true;
	if (memory.scope === "workspace" || memory.scope === "project") return false;
	const sessionIds = await chatSessionIds(ctx, sessionId);
	return sessionIds.includes(memory.conversationId);
}

export async function createPluginTask(
	ctx: MemoryRuntimeContext,
	input: {
		readonly conversationId?: string;
		readonly dedupeKey?: string;
		readonly intervalMs?: number;
		readonly kind: string;
		readonly maxAttempts?: number;
		readonly nextRunAtMs?: number;
		readonly payload: unknown;
	},
): Promise<void> {
	if (ctx.tasks === undefined) return;
	await ctx.tasks.create(
		MEMORY_PLUGIN_ID,
		{
			...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
			kind: input.kind,
			payload: input.payload,
			...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
			...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
			...(input.nextRunAtMs === undefined ? {} : { nextRunAtMs: input.nextRunAtMs }),
		},
		MEMORY_TASK_PERMISSIONS,
	);
}

export async function recordAudit(
	ctx: MemoryRuntimeContext,
	action: string,
	memory: Pick<MemoryRow, "id" | "kind" | "scope" | "status">,
	result: "ok" | "denied" | "failed",
	reason?: string,
): Promise<void> {
	try {
		await ctx.audit?.({
			action,
			actorKind: "system",
			payload: {
				kind: memory.kind,
				memoryId: memory.id,
				scope: memory.scope,
				status: memory.status,
			},
			result,
			...(reason === undefined ? {} : { reason }),
			targetId: memory.id,
			targetKind: "memory",
		});
	} catch {
		// Auditing failure must never break a memory write or a chat turn.
	}
}
