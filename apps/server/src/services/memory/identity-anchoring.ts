import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { MemoryConsolidationOutput, WarmStatePayload } from "@tsukaima/contracts";
import { identities, memories, userAliases, users } from "@tsukaima/db";
import { isNamePseudoKey, type ConsolidationMessage } from "./consolidation-parser.ts";
import type {
	CanonicalPersonKeyResolver,
	ConsolidationPromptMemory,
} from "./consolidation-state.ts";
import { chatSessionIds } from "./session-ownership.ts";
import { consolidationPromptMemory, memoryPersonKey } from "./tokenizer-scoring.ts";
import {
	EMBED_PROMPT_MEMORY_LIMIT,
	EMBED_PROMPT_TODO_LIMIT,
	type MemoryRuntimeContext,
} from "./types.ts";

export function personCardResolver(index: ReadonlyMap<string, string>): CanonicalPersonKeyResolver {
	return (key, card) => {
		if (isNamePseudoKey(key)) return undefined;
		return index.get(memoryPersonKey(key)) ?? index.get(memoryPersonKey(card.name));
	};
}

export function identityValues(
	output: MemoryConsolidationOutput | undefined,
	previous: WarmStatePayload | undefined,
): string[] {
	const values = new Set<string>();
	const add = (value: string | null | undefined) => {
		if (value === null || value === undefined) return;
		const trimmed = value.trim();
		if (trimmed.length === 0 || isNamePseudoKey(trimmed)) return;
		values.add(trimmed);
	};
	for (const card of previous?.people ?? []) {
		add(card.key);
		add(card.name);
		for (const alias of card.aliases) add(alias);
	}
	for (const commitment of previous?.commitments ?? []) add(commitment.owner);
	if (output !== undefined) {
		for (const card of output.state.people) {
			add(card.key);
			add(card.name);
			for (const alias of card.aliases) add(alias);
		}
		for (const commitment of output.state.commitments) add(commitment.owner);
		for (const memory of output.memories) add(memory.subject);
	}
	return [...values].slice(0, 400);
}

export async function buildIdentityIndex(
	ctx: MemoryRuntimeContext,
	delta: readonly ConsolidationMessage[],
	extraValues: readonly string[],
): Promise<Map<string, string>> {
	const values = [
		...extraValues,
		...delta.flatMap((message) =>
			[
				message.senderUserId,
				message.senderExternalId ?? undefined,
				message.senderDisplayName ?? undefined,
			].filter((value): value is string => value !== null && value !== undefined),
		),
	]
		.map((value) => value.trim())
		.filter((value) => value.length > 0 && !isNamePseudoKey(value));
	const uniqueValues = [...new Set(values)].slice(0, 400);
	const index = new Map<string, string>();
	const add = (value: string | null | undefined, userId: string | null | undefined) => {
		if (value === null || value === undefined || userId === null || userId === undefined) return;
		const key = memoryPersonKey(value);
		if (key.length > 0 && !index.has(key)) index.set(key, userId);
	};
	if (uniqueValues.length > 0) {
		const lowered = uniqueValues.map((value) => value.toLowerCase());
		const database = ctx.db();
		const [userRows, aliasRows, identityRows] = await Promise.all([
			database.select({ id: users.id }).from(users).where(inArray(users.id, uniqueValues)),
			database
				.select({ alias: userAliases.alias, userId: userAliases.userId })
				.from(userAliases)
				.where(
					or(
						inArray(userAliases.alias, uniqueValues),
						inArray(sql<string>`lower(${userAliases.alias})`, lowered),
					),
				),
			database
				.select({
					canonicalUserId: identities.canonicalUserId,
					displayName: identities.displayName,
					externalId: identities.externalId,
				})
				.from(identities)
				.where(
					or(
						inArray(identities.displayName, uniqueValues),
						inArray(identities.externalId, uniqueValues),
						inArray(sql<string>`lower(${identities.displayName})`, lowered),
						inArray(sql<string>`lower(${identities.externalId})`, lowered),
					),
				),
		]);
		for (const row of userRows) add(row.id, row.id);
		for (const row of aliasRows) add(row.alias, row.userId);
		for (const row of identityRows) {
			add(row.displayName, row.canonicalUserId);
			add(row.externalId, row.canonicalUserId);
		}
	}
	for (const message of delta) {
		if (message.senderUserId === null) continue;
		index.set(memoryPersonKey(message.senderUserId), message.senderUserId);
		if (message.senderExternalId !== null && message.senderExternalId !== undefined) {
			index.set(memoryPersonKey(message.senderExternalId), message.senderUserId);
		}
		const name = message.senderDisplayName?.trim();
		if (name !== undefined && name.length > 0) {
			index.set(memoryPersonKey(name), message.senderUserId);
		}
	}
	return index;
}

export async function promptMemoryRefs(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	delta: readonly ConsolidationMessage[],
	now: string,
): Promise<{
	readonly existing: readonly ConsolidationPromptMemory[];
	readonly openTodos: readonly ConsolidationPromptMemory[];
}> {
	const sessionIds = await chatSessionIds(ctx, conversationId);
	const speakerIds = [
		...new Set(
			delta
				.map((message) => message.senderUserId)
				.filter((id): id is string => id !== null && id.length > 0),
		),
	];
	const scopeCondition = or(
		inArray(memories.conversationId, sessionIds),
		speakerIds.length === 0 ? undefined : inArray(memories.subjectUserId, speakerIds),
		eq(memories.scope, "global"),
		and(
			eq(memories.scope, "persona"),
			or(isNull(memories.conversationId), inArray(memories.conversationId, sessionIds)),
		),
	);
	const base = and(
		eq(memories.status, "active"),
		isNull(memories.revokedAt),
		ne(memories.kind, "summary"),
		scopeCondition,
	);
	const database = ctx.db();
	const [rows, todoRows] = await Promise.all([
		database
			.select()
			.from(memories)
			.where(base)
			.orderBy(desc(memories.importance), desc(memories.updatedAt))
			.limit(EMBED_PROMPT_MEMORY_LIMIT),
		database
			.select()
			.from(memories)
			.where(
				and(
					base,
					eq(memories.kind, "todo"),
					or(isNull(memories.expiresAt), gt(memories.expiresAt, now)),
				),
			)
			.orderBy(desc(memories.importance), desc(memories.updatedAt))
			.limit(EMBED_PROMPT_TODO_LIMIT),
	]);
	return {
		existing: rows.map(consolidationPromptMemory),
		openTodos: todoRows.map(consolidationPromptMemory),
	};
}
