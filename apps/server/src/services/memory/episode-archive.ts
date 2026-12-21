import { and, desc, eq, gte, inArray, like, lte, or, sql, type SQL } from "drizzle-orm";
import type { EpisodeArchiverPort } from "@tsukaima/core";
import { conversationMembers, conversations, memoryEpisodes, users } from "@tsukaima/db";
import {
	buildPorterFtsQuery,
	buildTrigramFtsQuery,
	extractEpisodeRecordPayload,
	MAX_EPISODE_READ_CHARS,
	redactEpisodeSecrets,
	sha256Hex,
	truncateEpisodeUtf8,
} from "./episode-sanitize.ts";
import { resolveGoalMemoryLineage } from "./goal-lineage.ts";
import { chatSessionIds, loadSession } from "./session-ownership.ts";
import { combine, nowIso, snippet } from "./tokenizer-scoring.ts";
import type { MemoryRuntimeContext } from "./types.ts";

const RRF_K = 60;
const MAX_EPISODE_SEARCH_LIMIT = 20;

export interface DirectEpisodeInput {
	readonly contentText: string;
	readonly conversationId: string;
	readonly harnessLogId?: string | null | undefined;
	readonly metadata?: Record<string, unknown> | undefined;
	readonly occurredAt?: string | undefined;
	readonly roleSummary: string;
	readonly seqEnd: number;
	readonly seqStart: number;
	readonly subjectUserId?: string | null | undefined;
	readonly surface: "chat" | "goal" | "realtime";
	readonly toolName?: string | null | undefined;
}

export interface EpisodeSearchInput {
	readonly after?: string | undefined;
	readonly before?: string | undefined;
	readonly limit?: number | undefined;
	readonly query: string;
	readonly sessionId: string;
	readonly toolName?: string | undefined;
}

export interface EpisodeSearchHit {
	readonly charCount: number;
	readonly conversationId: string;
	readonly episodeId: string;
	readonly occurredAt: string;
	readonly preview: string;
	readonly roleSummary: string;
	readonly score: number;
	readonly scope: "user" | "conversation" | "project";
	readonly seqEnd: number;
	readonly seqStart: number;
	readonly surface: "chat" | "goal" | "realtime";
	readonly toolName: string | null;
}

export interface EpisodeReadInput {
	readonly conversationId?: string | undefined;
	readonly episodeId?: string | undefined;
	readonly maxChars?: number | undefined;
	readonly offset?: number | undefined;
	readonly seq?: number | undefined;
	readonly sessionId: string;
}

export interface EpisodeReadOutput {
	readonly charCount: number;
	readonly contentSha256: string;
	readonly contentText: string;
	readonly conversationId: string;
	readonly episodeId: string;
	readonly hasMore: boolean;
	readonly nextOffset: number | null;
	readonly occurredAt: string;
	readonly offset: number;
	readonly roleSummary: string;
	readonly seqEnd: number;
	readonly seqStart: number;
	readonly surface: "chat" | "goal" | "realtime";
	readonly toolName: string | null;
}

export async function resolveAuthorizedEpisodeCondition(
	ctx: MemoryRuntimeContext,
	sessionId: string,
): Promise<SQL> {
	const session = await loadSession(ctx, sessionId);
	if (session === undefined) {
		throw new Error("Conversation not found.");
	}
	if (session.kind === "workspace" || session.kind === "coding" || session.kind === "realtime") {
		throw new Error(`Episode archive is not accessible from ${session.kind} sessions.`);
	}

	if (session.kind === "goal") {
		const lineage = await resolveGoalMemoryLineage(ctx, sessionId);
		if (lineage === undefined || lineage.policy.memoryEnabled === false) {
			throw new Error("Memory is disabled for this Goal session.");
		}
		const ownIds = await chatSessionIds(ctx, sessionId);
		const readableConvIds = [...new Set([...ownIds, ...lineage.parentSessionIds])];
		const clauses: (SQL | undefined)[] = [
			and(
				eq(memoryEpisodes.scope, "conversation"),
				inArray(memoryEpisodes.conversationId, readableConvIds),
			),
		];
		if (lineage.notebookAllowed) {
			clauses.push(
				and(
					eq(memoryEpisodes.scope, "project"),
					eq(memoryEpisodes.ownerId, lineage.notebookOwnerId),
				),
			);
		}
		if (lineage.parentSessionId !== null && lineage.ownerUserId !== null) {
			clauses.push(
				and(eq(memoryEpisodes.scope, "user"), eq(memoryEpisodes.ownerId, lineage.ownerUserId)),
			);
		}
		const combined = or(...clauses);
		if (combined === undefined) throw new Error("No authorized episode scopes.");
		return combined;
	}

	const policy = await ctx.policyService?.effectivePolicy(session.id);
	if (policy?.memoryEnabled === false) {
		throw new Error("Memory is disabled for this conversation.");
	}
	const ownIds = await chatSessionIds(ctx, session.id);
	const clauses: (SQL | undefined)[] = [
		and(eq(memoryEpisodes.scope, "conversation"), inArray(memoryEpisodes.conversationId, ownIds)),
	];

	if (session.kind !== "group") {
		const memberRows = await ctx
			.db()
			.select({ userId: conversationMembers.userId })
			.from(conversationMembers)
			.innerJoin(users, eq(users.id, conversationMembers.userId))
			.where(inArray(conversationMembers.conversationId, ownIds));
		const userIds = [...new Set(memberRows.map((row) => row.userId))];
		if (userIds.length > 0) {
			clauses.push(and(eq(memoryEpisodes.scope, "user"), inArray(memoryEpisodes.ownerId, userIds)));
		}
	}

	const combined = or(...clauses);
	if (combined === undefined) throw new Error("No authorized episode scopes.");
	return combined;
}

async function resolveConversationForLogId(
	ctx: MemoryRuntimeContext,
	logId: string,
): Promise<{ readonly id: string; readonly kind: string } | undefined> {
	const database = ctx.db();
	const candidates = new Set<string>([logId]);
	const colonIdx = logId.lastIndexOf(":");
	if (colonIdx !== -1 && colonIdx + 1 < logId.length) {
		candidates.add(logId.slice(colonIdx + 1));
	}
	for (const candidate of candidates) {
		const [byId] = await database
			.select({ id: conversations.id, kind: conversations.kind })
			.from(conversations)
			.where(
				or(eq(conversations.id, candidate), eq(conversations.durableConversationId, candidate)),
			)
			.orderBy(desc(conversations.updatedAt))
			.limit(1);
		if (byId !== undefined) return byId;
	}
	return undefined;
}

export async function archiveDirectEpisodes(
	ctx: MemoryRuntimeContext,
	inputs: readonly DirectEpisodeInput[],
): Promise<readonly { readonly episodeId: string; readonly seqStart: number }[]> {
	if (inputs.length === 0) return [];
	const database = ctx.db();
	const archivedAt = nowIso(ctx.now());
	const results: { readonly episodeId: string; readonly seqStart: number }[] = [];

	for (const item of inputs) {
		const session = await loadSession(ctx, item.conversationId);
		if (session === undefined || session.kind === "workspace" || session.kind === "coding") {
			continue;
		}
		let scope: "user" | "conversation" | "project" = "conversation";
		let ownerId = session.id;
		if (session.kind === "goal") {
			const lineage = await resolveGoalMemoryLineage(ctx, session.id);
			if (lineage === undefined || lineage.policy.memoryEnabled === false) continue;
			if (lineage.notebookAllowed) {
				scope = "project";
				ownerId = lineage.notebookOwnerId;
			}
		} else {
			const policy = await ctx.policyService?.effectivePolicy(session.id);
			if (policy?.memoryEnabled === false) continue;
		}

		const redacted = redactEpisodeSecrets(item.contentText);
		if (redacted.trim().length === 0) continue;
		const { contentText, truncated } = truncateEpisodeUtf8(redacted);
		const contentSha256 = sha256Hex(contentText);
		const occurredAt = item.occurredAt ?? archivedAt;

		if (item.harnessLogId !== undefined && item.harnessLogId !== null) {
			const [existing] = await database
				.select({ id: memoryEpisodes.id })
				.from(memoryEpisodes)
				.where(
					and(
						eq(memoryEpisodes.harnessLogId, item.harnessLogId),
						eq(memoryEpisodes.seqStart, item.seqStart),
						eq(memoryEpisodes.seqEnd, item.seqEnd),
					),
				)
				.limit(1);
			if (existing !== undefined) {
				results.push({ episodeId: existing.id, seqStart: item.seqStart });
				continue;
			}
		}

		const episodeId = `ep_${ctx.id()}`;
		const inserted = database
			.insert(memoryEpisodes)
			.values({
				archivedAt,
				charCount: contentText.length,
				contentSha256,
				contentText,
				conversationId: session.id,
				harnessLogId: item.harnessLogId ?? null,
				id: episodeId,
				metadataJson: JSON.stringify({ ...item.metadata, truncated }),
				occurredAt,
				ownerId,
				revokedAt: null,
				roleSummary: item.roleSummary,
				scope,
				seqEnd: item.seqEnd,
				seqStart: item.seqStart,
				status: "active",
				subjectUserId: item.subjectUserId ?? null,
				surface: item.surface,
				toolName: item.toolName ?? null,
			})
			.onConflictDoNothing()
			.returning({ id: memoryEpisodes.id })
			.all();
		if (inserted.length > 0) {
			results.push({ episodeId, seqStart: item.seqStart });
		}
	}
	return results;
}

export function createEpisodeArchiver(ctx: MemoryRuntimeContext): EpisodeArchiverPort {
	return {
		async archiveBeforePrune({ entries, logId }): Promise<number> {
			if (entries.length === 0) return 0;
			const session = await resolveConversationForLogId(ctx, logId);
			if (session === undefined || session.kind === "workspace" || session.kind === "coding") {
				return 0;
			}
			const surface: "chat" | "goal" = session.kind === "goal" ? "goal" : "chat";
			const directInputs: DirectEpisodeInput[] = [];
			for (const entry of entries) {
				const extracted = extractEpisodeRecordPayload(entry.recordJson);
				if (extracted === null) continue;
				directInputs.push({
					contentText: extracted.text,
					conversationId: session.id,
					harnessLogId: logId,
					...(extracted.occurredAt === undefined ? {} : { occurredAt: extracted.occurredAt }),
					roleSummary: extracted.roleSummary,
					seqEnd: entry.seq,
					seqStart: entry.seq,
					surface,
					toolName: extracted.toolName,
				});
			}
			if (directInputs.length === 0) return 0;
			const archived = await archiveDirectEpisodes(ctx, directInputs);
			return archived.length;
		},
	};
}

export async function searchEpisodes(
	ctx: MemoryRuntimeContext,
	input: EpisodeSearchInput,
): Promise<EpisodeSearchHit[]> {
	const scopeCond = await resolveAuthorizedEpisodeCondition(ctx, input.sessionId);
	const limit = Math.min(MAX_EPISODE_SEARCH_LIMIT, Math.max(1, input.limit ?? 10));
	const filters: (SQL | undefined)[] = [
		eq(memoryEpisodes.status, "active"),
		scopeCond,
		input.toolName === undefined ? undefined : eq(memoryEpisodes.toolName, input.toolName),
		input.after === undefined ? undefined : gte(memoryEpisodes.occurredAt, input.after),
		input.before === undefined ? undefined : lte(memoryEpisodes.occurredAt, input.before),
	];
	const baseWhere = combine(filters);
	const database = ctx.db();

	if (input.query.trim().length === 0) {
		const recent = await database
			.select()
			.from(memoryEpisodes)
			.where(baseWhere)
			.orderBy(desc(memoryEpisodes.occurredAt), desc(memoryEpisodes.seqStart))
			.limit(limit);
		return recent.map((row, idx) => toSearchHit(row, 1 / (RRF_K + idx + 1)));
	}

	const { ftsQuery: trigramQuery, shortTerms } = buildTrigramFtsQuery(input.query);
	const porterQuery = buildPorterFtsQuery(input.query);
	const candidateLimit = Math.min(80, limit * 4);
	const rrfScores = new Map<string, number>();
	const rowsById = new Map<string, typeof memoryEpisodes.$inferSelect>();

	const mergeRanked = (rows: readonly (typeof memoryEpisodes.$inferSelect)[]) => {
		for (const [rank, row] of rows.entries()) {
			rowsById.set(row.id, row);
			rrfScores.set(row.id, (rrfScores.get(row.id) ?? 0) + 1 / (RRF_K + rank + 1));
		}
	};

	if (trigramQuery !== undefined) {
		const trigramRows = await database
			.select()
			.from(memoryEpisodes)
			.where(
				combine([
					baseWhere,
					sql`rowid IN (SELECT rowid FROM memory_episodes_fts_trigram WHERE memory_episodes_fts_trigram MATCH ${trigramQuery} ORDER BY bm25(memory_episodes_fts_trigram) LIMIT ${candidateLimit})`,
				]),
			)
			.limit(candidateLimit);
		mergeRanked(trigramRows);
	}

	if (porterQuery !== undefined) {
		const porterRows = await database
			.select()
			.from(memoryEpisodes)
			.where(
				combine([
					baseWhere,
					sql`rowid IN (SELECT rowid FROM memory_episodes_fts_porter WHERE memory_episodes_fts_porter MATCH ${porterQuery} ORDER BY bm25(memory_episodes_fts_porter) LIMIT ${candidateLimit})`,
				]),
			)
			.limit(candidateLimit);
		mergeRanked(porterRows);
	}

	if (shortTerms.length > 0) {
		const likeClauses = shortTerms.map((term) => like(memoryEpisodes.contentText, `%${term}%`));
		const shortRows = await database
			.select()
			.from(memoryEpisodes)
			.where(combine([baseWhere, or(...likeClauses)]))
			.orderBy(desc(memoryEpisodes.occurredAt))
			.limit(candidateLimit);
		mergeRanked(shortRows);
	}

	return [...rowsById.values()]
		.map((row) => toSearchHit(row, rrfScores.get(row.id) ?? 0))
		.toSorted((a, b) =>
			b.score !== a.score ? b.score - a.score : b.occurredAt.localeCompare(a.occurredAt),
		)
		.slice(0, limit);
}

function toSearchHit(row: typeof memoryEpisodes.$inferSelect, score: number): EpisodeSearchHit {
	return {
		charCount: row.charCount,
		conversationId: row.conversationId,
		episodeId: row.id,
		occurredAt: row.occurredAt,
		preview: snippet(row.contentText, 220),
		roleSummary: row.roleSummary,
		scope: row.scope,
		score: Number(score.toFixed(6)),
		seqEnd: row.seqEnd,
		seqStart: row.seqStart,
		surface: row.surface,
		toolName: row.toolName,
	};
}

export async function readEpisode(
	ctx: MemoryRuntimeContext,
	input: EpisodeReadInput,
): Promise<EpisodeReadOutput> {
	const scopeCond = await resolveAuthorizedEpisodeCondition(ctx, input.sessionId);
	const database = ctx.db();

	let targetCond: SQL;
	if (input.episodeId !== undefined) {
		targetCond = eq(memoryEpisodes.id, input.episodeId);
	} else if (input.conversationId !== undefined && input.seq !== undefined) {
		targetCond = and(
			eq(memoryEpisodes.conversationId, input.conversationId),
			lte(memoryEpisodes.seqStart, input.seq),
			gte(memoryEpisodes.seqEnd, input.seq),
		)!;
	} else {
		throw new Error("Provide either episodeId or both conversationId and seq.");
	}

	const [row] = await database
		.select()
		.from(memoryEpisodes)
		.where(combine([eq(memoryEpisodes.status, "active"), scopeCond, targetCond]))
		.orderBy(desc(memoryEpisodes.archivedAt))
		.limit(1);

	if (row === undefined) {
		throw new Error("Episode not found or access denied.");
	}

	const offset = Math.max(0, Math.trunc(input.offset ?? 0));
	const maxChars = Math.min(
		MAX_EPISODE_READ_CHARS,
		Math.max(128, Math.trunc(input.maxChars ?? 4_000)),
	);
	const sliced = row.contentText.slice(offset, offset + maxChars);
	const nextOffset =
		offset + sliced.length < row.contentText.length ? offset + sliced.length : null;

	return {
		charCount: row.charCount,
		contentSha256: row.contentSha256,
		contentText: sliced,
		conversationId: row.conversationId,
		episodeId: row.id,
		hasMore: nextOffset !== null,
		nextOffset,
		occurredAt: row.occurredAt,
		offset,
		roleSummary: row.roleSummary,
		seqEnd: row.seqEnd,
		seqStart: row.seqStart,
		surface: row.surface,
		toolName: row.toolName,
	};
}

export async function tombstoneEpisodesForConversation(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<number> {
	const now = nowIso(ctx.now());
	const updated = ctx
		.db()
		.update(memoryEpisodes)
		.set({ revokedAt: now, status: "tombstoned" })
		.where(
			and(eq(memoryEpisodes.conversationId, conversationId), eq(memoryEpisodes.status, "active")),
		)
		.returning({ id: memoryEpisodes.id })
		.all();
	return updated.length;
}

export async function tombstoneEpisodesForUser(
	ctx: MemoryRuntimeContext,
	userId: string,
): Promise<number> {
	const now = nowIso(ctx.now());
	const updated = ctx
		.db()
		.update(memoryEpisodes)
		.set({ revokedAt: now, status: "tombstoned" })
		.where(
			and(
				eq(memoryEpisodes.status, "active"),
				or(
					eq(memoryEpisodes.subjectUserId, userId),
					and(eq(memoryEpisodes.scope, "user"), eq(memoryEpisodes.ownerId, userId)),
				),
			),
		)
		.returning({ id: memoryEpisodes.id })
		.all();
	return updated.length;
}
