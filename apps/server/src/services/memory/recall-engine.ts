import { and, desc, eq, gt, inArray, isNull, like, ne, or, sql, type SQL } from "drizzle-orm";
import type { MemoryScope, WarmStateAnswer, WarmStatePayload } from "@tsukaima/contracts";
import { memories } from "@tsukaima/db";
import { previewText } from "../../logging.ts";
import { parseWarmState } from "./consolidation-parser.ts";
import { readableMemorySessionIds, resolveGoalMemoryLineage } from "./goal-lineage.ts";
import { chatSessionIds, loadSession, warmKeyForSession } from "./session-ownership.ts";
import {
	combine,
	cosine,
	extractMemoryTokens,
	lexicalScore,
	nowIso,
	parseEvidence,
	partitionTrigramTokens,
	questionOverlap,
	recencyScore,
} from "./tokenizer-scoring.ts";
import {
	BEHAVIORAL_DIRECTIVE_KINDS,
	CANDIDATE_LIMIT,
	KEYWORD_CANDIDATES_PER_TOKEN,
	LOCAL_VECTOR_SEEDS,
	QA_MATCH_THRESHOLD,
	QA_RECALL_LIMIT,
	RECALL_WEIGHTS,
	type MemoryRecallInput,
	type MemoryRow,
	type MemoryRuntimeContext,
	type RankedMemory,
} from "./types.ts";

function cachedEmbedding(memory: MemoryRow, modelId: string): readonly number[] | undefined {
	if (memory.embeddingModel !== modelId || memory.embeddingJson === null) return undefined;
	try {
		const parsed: unknown = JSON.parse(memory.embeddingJson);
		return Array.isArray(parsed) && parsed.every((value) => typeof value === "number")
			? (parsed as number[])
			: undefined;
	} catch {
		return undefined;
	}
}

export function localVectorScores(
	candidates: readonly MemoryRow[],
	lexicalById: ReadonlyMap<string, number>,
): Map<string, number> {
	const scores = new Map<string, number>();
	const counts = new Map<string, number>();
	for (const memory of candidates) {
		if (memory.embeddingModel === null || memory.embeddingJson === null) continue;
		counts.set(memory.embeddingModel, (counts.get(memory.embeddingModel) ?? 0) + 1);
	}
	const modelId = [...counts.entries()].toSorted((left, right) => right[1] - left[1])[0]?.[0];
	if (modelId === undefined) return scores;
	const vectors = new Map<string, readonly number[]>();
	for (const memory of candidates) {
		const vector = cachedEmbedding(memory, modelId);
		if (vector !== undefined) vectors.set(memory.id, vector);
	}
	const seeds = candidates
		.filter((memory) => (lexicalById.get(memory.id) ?? 0) > 0 && vectors.has(memory.id))
		.toSorted((left, right) => (lexicalById.get(right.id) ?? 0) - (lexicalById.get(left.id) ?? 0))
		.slice(0, LOCAL_VECTOR_SEEDS);
	if (seeds.length === 0) return scores;
	const dimensions = vectors.get(seeds[0]?.id ?? "")?.length ?? 0;
	const centroid = Array.from({ length: dimensions }, () => 0);
	for (const seed of seeds) {
		const vector = vectors.get(seed.id) ?? [];
		for (let index = 0; index < dimensions; index += 1) {
			centroid[index] = (centroid[index] ?? 0) + (vector[index] ?? 0) / seeds.length;
		}
	}
	for (const [id, vector] of vectors) scores.set(id, Math.max(0, cosine(centroid, vector)));
	return scores;
}

/**
 * Hybrid recall on the prompt-render hot path: FTS5 trigram lexical search + already-stored
 * embeddings + importance/recency/pin, bounded by `limit`. Performs zero network calls.
 */
export async function recallMemories(
	ctx: MemoryRuntimeContext,
	input: MemoryRecallInput = {},
): Promise<RankedMemory[]> {
	const startedAt = performance.now();
	const database = ctx.db();
	const nowDate = ctx.now();
	const now = nowIso(nowDate);
	const conditions: (SQL | undefined)[] = [
		eq(memories.status, "active"),
		isNull(memories.revokedAt),
		or(isNull(memories.expiresAt), gt(memories.expiresAt, now)),
	];
	if (input.scopeFilter !== undefined) conditions.push(input.scopeFilter);
	const base = combine(conditions);
	const tokens = extractMemoryTokens(input.query ?? "");
	ctx.logger.trace("memory recall started", {
		conversationId: input.conversationId,
		limit: input.limit ?? 10,
		queryPreview: previewText(input.query ?? ""),
		tokens,
	});
	const byId = new Map<string, MemoryRow>();
	const { ftsMatchQuery, shortTokens, trigramTokens } = partitionTrigramTokens(tokens);
	let ftsSucceeded = false;
	if (ftsMatchQuery !== undefined) {
		try {
			const ftsRows = await database
				.select()
				.from(memories)
				.where(
					combine([
						base,
						sql`rowid IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ${ftsMatchQuery})`,
					]),
				)
				.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
				.limit(Math.min(CANDIDATE_LIMIT, KEYWORD_CANDIDATES_PER_TOKEN * trigramTokens.length));
			for (const row of ftsRows) byId.set(row.id, row);
			ftsSucceeded = true;
		} catch {
			ftsSucceeded = false;
		}
	}
	const fallbackLikeTokens = ftsSucceeded ? shortTokens : tokens;
	if (fallbackLikeTokens.length > 0) {
		const likeClauses = fallbackLikeTokens.flatMap((token) => {
			const pattern = `%${token}%`;
			return [like(memories.summary, pattern), like(memories.content, pattern)];
		});
		const rows = await database
			.select()
			.from(memories)
			.where(combine([base, or(...likeClauses)]))
			.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
			.limit(Math.min(CANDIDATE_LIMIT, KEYWORD_CANDIDATES_PER_TOKEN * fallbackLikeTokens.length));
		for (const row of rows) byId.set(row.id, row);
	}
	const baseline = await database
		.select()
		.from(memories)
		.where(base)
		.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
		.limit(CANDIDATE_LIMIT);
	for (const row of baseline) byId.set(row.id, row);
	const candidates = [...byId.values()];
	const lexicalById = new Map(
		candidates.map((memory) => [memory.id, lexicalScore(memory, tokens)] as const),
	);
	const vectors = localVectorScores(candidates, lexicalById);
	const ranked = candidates.map((memory) => {
		const lexical = lexicalById.get(memory.id) ?? 0;
		const vector = vectors.get(memory.id) ?? 0;
		const recency = recencyScore(memory.updatedAt, nowDate);
		const pinned = memory.pinned === 1 ? 0.2 : 0;
		const score =
			lexical * RECALL_WEIGHTS.lexical +
			vector * RECALL_WEIGHTS.vector +
			memory.importance * RECALL_WEIGHTS.importance +
			recency * RECALL_WEIGHTS.recency +
			pinned;
		return { lexical, memory, recency, score, vector };
	});
	ranked.sort((left, right) => {
		if (right.score !== left.score) return right.score - left.score;
		if (left.memory.pinned !== right.memory.pinned) {
			return right.memory.pinned - left.memory.pinned;
		}
		if (right.memory.importance !== left.memory.importance) {
			return right.memory.importance - left.memory.importance;
		}
		return right.memory.updatedAt.localeCompare(left.memory.updatedAt);
	});
	const selected = ranked.slice(0, Math.max(1, input.limit ?? 10));
	ctx.logger.debug("memory recall completed", {
		candidateCount: candidates.length,
		conversationId: input.conversationId,
		durationMs: Math.round(performance.now() - startedAt),
		returnedCount: selected.length,
		tokenCount: tokens.length,
		usedEmbeddings: vectors.size > 0,
	});
	return selected;
}

export async function sessionWarmState(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<
	| {
			readonly evidence: Record<string, unknown>;
			readonly memory: MemoryRow;
			readonly state: WarmStatePayload | undefined;
	  }
	| undefined
> {
	const [row] = await ctx
		.db()
		.select()
		.from(memories)
		.where(
			and(
				eq(memories.conversationId, conversationId),
				eq(memories.kind, "summary"),
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
			),
		)
		.orderBy(desc(memories.updatedAt), desc(memories.id))
		.limit(1);
	if (row === undefined) return undefined;
	const evidence = parseEvidence(row.evidenceJson);
	return { evidence, memory: row, state: parseWarmState(evidence) };
}

export async function loadWarmState(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<
	| {
			readonly evidence: Record<string, unknown>;
			readonly memory: MemoryRow;
			readonly state: WarmStatePayload | undefined;
	  }
	| undefined
> {
	const session = await loadSession(ctx, conversationId);
	if (session !== undefined) {
		const key = await warmKeyForSession(ctx, session);
		const [canonical] = await ctx
			.db()
			.select()
			.from(memories)
			.where(
				and(
					eq(memories.dedupeKey, key),
					eq(memories.kind, "summary"),
					eq(memories.status, "active"),
					isNull(memories.revokedAt),
				),
			)
			.orderBy(desc(memories.updatedAt), desc(memories.id))
			.limit(1);
		if (canonical !== undefined) {
			const evidence = parseEvidence(canonical.evidenceJson);
			return { evidence, memory: canonical, state: parseWarmState(evidence) };
		}
	}
	const sessionIds = await chatSessionIds(ctx, conversationId);
	const rows = await ctx
		.db()
		.select()
		.from(memories)
		.where(
			and(
				inArray(memories.conversationId, sessionIds),
				eq(memories.kind, "summary"),
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
			),
		)
		.orderBy(desc(memories.updatedAt), desc(memories.id))
		.limit(5);
	const row =
		rows.find(
			(candidate) =>
				candidate.updatedAt === rows[0]?.updatedAt && candidate.conversationId === conversationId,
		) ?? rows[0];
	if (row === undefined) return undefined;
	const evidence = parseEvidence(row.evidenceJson);
	return { evidence, memory: row, state: parseWarmState(evidence) };
}

export async function recallAnsweredQuestions(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	query: string,
	limit = QA_RECALL_LIMIT,
): Promise<WarmStateAnswer[]> {
	if (query.trim().length === 0) return [];
	const warm = await loadWarmState(ctx, conversationId);
	const answers = warm?.state?.answers ?? [];
	return answers
		.map((answer) => ({ answer, overlap: questionOverlap(answer.question, query) }))
		.filter((entry) => entry.overlap >= QA_MATCH_THRESHOLD)
		.toSorted((left, right) => {
			if (right.overlap !== left.overlap) return right.overlap - left.overlap;
			const leftAt = left.answer.answeredAt === undefined ? 0 : Date.parse(left.answer.answeredAt);
			const rightAt =
				right.answer.answeredAt === undefined ? 0 : Date.parse(right.answer.answeredAt);
			return (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
		})
		.slice(0, Math.max(0, limit))
		.map((entry) => entry.answer);
}

export async function recordSearch(
	ctx: MemoryRuntimeContext,
	conversationId: string | undefined,
	query: string,
	limit = 10,
	filters?: { readonly kind?: string | undefined; readonly scope?: MemoryScope | undefined },
): Promise<RankedMemory[]> {
	const session = conversationId === undefined ? undefined : await loadSession(ctx, conversationId);
	const lineage =
		session?.kind === "goal" && conversationId !== undefined
			? await resolveGoalMemoryLineage(ctx, conversationId)
			: undefined;
	if (lineage !== undefined && lineage.policy.memoryEnabled === false) return [];
	const ownSessionIds =
		conversationId === undefined ? undefined : await chatSessionIds(ctx, conversationId);
	const readableSessionIds =
		conversationId === undefined
			? undefined
			: lineage === undefined
				? ownSessionIds
				: await readableMemorySessionIds(ctx, conversationId);
	const scopes: (SQL | undefined)[] = [];
	if (ownSessionIds !== undefined && readableSessionIds !== undefined) {
		scopes.push(
			eq(memories.scope, "global"),
			and(
				eq(memories.scope, "persona"),
				or(inArray(memories.conversationId, ownSessionIds), isNull(memories.conversationId)),
			),
			and(eq(memories.scope, "conversation"), inArray(memories.conversationId, readableSessionIds)),
		);
		if (lineage !== undefined) {
			// The frozen owner is only reachable while the parent chat is still there; a deleted
			// parent fails closed for user memories as well as for the parent conversation.
			if (lineage.parentSessionId !== null && lineage.ownerUserId !== null) {
				scopes.push(
					and(eq(memories.scope, "user"), eq(memories.subjectUserId, lineage.ownerUserId)),
				);
			}
			if (lineage.notebookAllowed) {
				scopes.push(
					and(eq(memories.scope, "project"), eq(memories.projectId, lineage.notebookOwnerId)),
				);
			}
		}
	}
	let scopeCondition = scopes.length === 0 ? undefined : or(...scopes);
	if (
		lineage !== undefined &&
		lineage.policy.sharedMemoryEnabled === false &&
		scopeCondition !== undefined
	) {
		scopeCondition = and(scopeCondition, ne(memories.visibility, "shared"));
	}
	const extraConditions: (SQL | undefined)[] = [scopeCondition];
	if (filters?.kind !== undefined) extraConditions.push(eq(memories.kind, filters.kind));
	if (filters?.scope !== undefined) extraConditions.push(eq(memories.scope, filters.scope));
	const scopeFilter = combine(extraConditions);
	return recallMemories(ctx, {
		...(conversationId === undefined ? {} : { conversationId }),
		limit,
		query,
		scopeFilter,
	});
}

export async function behavioralDirectives(
	ctx: MemoryRuntimeContext,
	input: {
		readonly limit?: number | undefined;
		readonly scopeFilter?: SQL | undefined;
	} = {},
): Promise<MemoryRow[]> {
	const database = ctx.db();
	const now = nowIso(ctx.now());
	const conditions: (SQL | undefined)[] = [
		eq(memories.status, "active"),
		isNull(memories.revokedAt),
		or(isNull(memories.expiresAt), gt(memories.expiresAt, now)),
		inArray(memories.scope, ["global", "persona"]),
		inArray(memories.kind, BEHAVIORAL_DIRECTIVE_KINDS),
	];
	if (input.scopeFilter !== undefined) conditions.push(input.scopeFilter);
	return database
		.select()
		.from(memories)
		.where(combine(conditions))
		.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
		.limit(Math.max(1, input.limit ?? 6));
}
