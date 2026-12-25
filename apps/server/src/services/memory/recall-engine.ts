import { and, desc, eq, gt, inArray, isNull, like, ne, or, sql, type SQL } from "drizzle-orm";
import type { MemoryScope, WarmStateAnswer, WarmStatePayload } from "@tsukaima/contracts";
import { memories, memoryVfsChunks, memoryVfsNodes } from "@tsukaima/db";
import { previewText } from "../../logging.ts";
import { parseWarmState } from "./consolidation-parser.ts";
import { readableMemorySessionIds, resolveGoalMemoryLineage } from "./goal-lineage.ts";
import { getCachedPprAssociativeIndex } from "./ppr-associative-index.ts";
import { chatSessionIds, loadSession, warmKeyForSession } from "./session-ownership.ts";
import {
	combine,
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
	QA_MATCH_THRESHOLD,
	QA_RECALL_LIMIT,
	RECALL_WEIGHTS,
	type MemoryRecallInput,
	type MemoryRow,
	type MemoryRuntimeContext,
	type RankedMemory,
} from "./types.ts";
import {
	cosineFloat32WithNorm,
	decodeFloat32Blob,
	vectorNormFloat32,
} from "./vfs/sync-and-chunks.ts";

export const QUERY_EMBED_TIMEOUT_MS = 60;
const QUERY_EMBED_CACHE_MAX = 64;
const RRF_K = 60;
const PPR_RRF_BONUS_WEIGHT = 0.08;

const LEGACY_EMBED_CACHE_MAX = 512;
const queryVectorCache = new Map<string, Float32Array>();
const legacyEmbeddingCache = new Map<string, Float32Array>();

export function clearQueryEmbeddingCache(): void {
	queryVectorCache.clear();
	legacyEmbeddingCache.clear();
}

function cachedLegacyEmbedding(memory: MemoryRow, modelId: string): Float32Array | undefined {
	if (memory.embeddingModel !== modelId || memory.embeddingJson === null) return undefined;
	const key = `${memory.id}::${memory.updatedAt}::${modelId}`;
	const hit = legacyEmbeddingCache.get(key);
	if (hit !== undefined) {
		legacyEmbeddingCache.delete(key);
		legacyEmbeddingCache.set(key, hit);
		return hit;
	}
	try {
		const parsed: unknown = JSON.parse(memory.embeddingJson);
		if (
			!Array.isArray(parsed) ||
			parsed.length === 0 ||
			!parsed.every((v) => typeof v === "number")
		) {
			return undefined;
		}
		const vec = new Float32Array(parsed as number[]);
		if (legacyEmbeddingCache.size >= LEGACY_EMBED_CACHE_MAX) {
			const oldest = legacyEmbeddingCache.keys().next().value;
			if (oldest !== undefined) legacyEmbeddingCache.delete(oldest);
		}
		legacyEmbeddingCache.set(key, vec);
		return vec;
	} catch {
		return undefined;
	}
}

export async function embedQueryWithBudget(
	ctx: MemoryRuntimeContext,
	query: string,
	expectedModelId: string,
	timeoutMs = QUERY_EMBED_TIMEOUT_MS,
): Promise<Float32Array | undefined> {
	if (ctx.embed === undefined) return undefined;
	const normalized = query.trim().replace(/\s+/gu, " ").slice(0, 512);
	if (normalized.length === 0) return undefined;
	const cacheKey = `${expectedModelId}::${normalized}`;
	const hit = queryVectorCache.get(cacheKey);
	if (hit !== undefined) {
		queryVectorCache.delete(cacheKey);
		queryVectorCache.set(cacheKey, hit);
		return hit;
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeoutPromise = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs));
			timer.unref?.();
		});
		const result = await Promise.race([
			ctx.embed([normalized]).catch(() => undefined),
			timeoutPromise,
		]);
		if (result === undefined || result.status !== "ok") return undefined;
		const vec = result.vectors[0];
		if (vec === undefined || vec.length === 0 || !vec.every((n) => Number.isFinite(n))) {
			return undefined;
		}
		const encoded = new Float32Array(vec);
		if (queryVectorCache.size >= QUERY_EMBED_CACHE_MAX) {
			const oldest = queryVectorCache.keys().next().value;
			if (oldest !== undefined) queryVectorCache.delete(oldest);
		}
		queryVectorCache.set(cacheKey, encoded);
		return encoded;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function loadCandidateVectors(
	ctx: MemoryRuntimeContext,
	candidates: readonly MemoryRow[],
	now: string,
): {
	readonly dominantModelId: string | undefined;
	readonly vectorsByMemoryId: ReadonlyMap<string, readonly Float32Array[]>;
} {
	const candidateIds = candidates.map((m) => m.id);
	if (candidateIds.length === 0) {
		return { dominantModelId: undefined, vectorsByMemoryId: new Map() };
	}

	const chunkRows = ctx
		.db()
		.select({
			embeddingBlob: memoryVfsChunks.embeddingBlob,
			embeddingModel: memoryVfsChunks.embeddingModel,
			legacyMemoryId: memoryVfsNodes.legacyMemoryId,
		})
		.from(memoryVfsChunks)
		.innerJoin(memoryVfsNodes, eq(memoryVfsNodes.id, memoryVfsChunks.nodeId))
		.where(
			and(
				inArray(memoryVfsNodes.legacyMemoryId, candidateIds),
				eq(memoryVfsNodes.status, "active"),
				isNull(memoryVfsNodes.revokedAt),
				or(isNull(memoryVfsNodes.validUntil), gt(memoryVfsNodes.validUntil, now)),
				sql`${memoryVfsChunks.embeddingBlob} IS NOT NULL`,
			),
		)
		.all();

	const modelCounts = new Map<string, number>();
	for (const row of chunkRows) {
		if (row.embeddingModel !== null) {
			modelCounts.set(row.embeddingModel, (modelCounts.get(row.embeddingModel) ?? 0) + 1);
		}
	}
	for (const mem of candidates) {
		if (mem.embeddingModel !== null && mem.embeddingJson !== null) {
			modelCounts.set(mem.embeddingModel, (modelCounts.get(mem.embeddingModel) ?? 0) + 1);
		}
	}
	const dominantModelId = [...modelCounts.entries()].toSorted((a, b) => b[1] - a[1])[0]?.[0];
	if (dominantModelId === undefined) {
		return { dominantModelId: undefined, vectorsByMemoryId: new Map() };
	}

	const vectorsByMemoryId = new Map<string, Float32Array[]>();
	for (const row of chunkRows) {
		if (row.legacyMemoryId === null || row.embeddingModel !== dominantModelId) continue;
		const decoded = decodeFloat32Blob(row.embeddingBlob);
		if (decoded === undefined) continue;
		const list = vectorsByMemoryId.get(row.legacyMemoryId) ?? [];
		list.push(decoded);
		vectorsByMemoryId.set(row.legacyMemoryId, list);
	}
	for (const mem of candidates) {
		if (vectorsByMemoryId.has(mem.id)) continue;
		const fallbackVec = cachedLegacyEmbedding(mem, dominantModelId);
		if (fallbackVec !== undefined) {
			vectorsByMemoryId.set(mem.id, [fallbackVec]);
		}
	}
	return { dominantModelId, vectorsByMemoryId };
}

function localChunkCentroidScores(
	vectorsByMemoryId: ReadonlyMap<string, readonly Float32Array[]>,
	lexicalById: ReadonlyMap<string, number>,
): Map<string, number> {
	const scores = new Map<string, number>();
	const seeds = [...lexicalById.entries()]
		.filter(([id, lex]) => lex > 0 && vectorsByMemoryId.has(id))
		.toSorted((a, b) => b[1] - a[1])
		.slice(0, 3);
	const firstVec = seeds[0] === undefined ? undefined : vectorsByMemoryId.get(seeds[0][0])?.[0];
	if (firstVec === undefined || firstVec.length === 0) return scores;
	const dims = firstVec.length;
	const centroid = new Float32Array(dims);
	let count = 0;
	for (const [seedId] of seeds) {
		const vec = vectorsByMemoryId.get(seedId)?.[0];
		if (vec === undefined || vec.length !== dims) continue;
		for (let i = 0; i < dims; i += 1) {
			centroid[i] = (centroid[i] ?? 0) + (vec[i] ?? 0);
		}
		count += 1;
	}
	if (count === 0) return scores;
	for (let i = 0; i < dims; i += 1) {
		centroid[i] = (centroid[i] ?? 0) / count;
	}
	const centroidNorm = vectorNormFloat32(centroid);
	for (const [memId, sliceVectors] of vectorsByMemoryId) {
		let best = 0;
		for (const vec of sliceVectors) {
			if (vec.length !== dims) continue;
			best = Math.max(best, cosineFloat32WithNorm(centroid, centroidNorm, vec));
		}
		if (best > 0) scores.set(memId, best);
	}
	return scores;
}

function cachedQueryEmbedding(query: string, expectedModelId: string): Float32Array | undefined {
	const normalized = query.trim().replace(/\s+/gu, " ").slice(0, 512);
	if (normalized.length === 0) return undefined;
	return queryVectorCache.get(`${expectedModelId}::${normalized}`);
}

function rrfRankMap(entries: readonly [string, number][]): Map<string, number> {
	const sorted = entries.filter(([, value]) => value > 0).toSorted((a, b) => b[1] - a[1]);
	const out = new Map<string, number>();
	for (const [idx, [id]] of sorted.entries()) {
		out.set(id, 1 / (RRF_K + idx + 1));
	}
	return out;
}

/**
 * Bounded Hybrid Recall: FTS5 trigram match + lexical token scoring + 60ms query embedding
 * against Float32 Markdown section chunks + LRU-cached in-RAM CSR Personalized PageRank bonus.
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
		sql`NOT EXISTS (SELECT 1 FROM memory_vfs_nodes vn WHERE vn.legacy_memory_id = ${memories.id} AND vn.valid_until IS NOT NULL AND vn.valid_until <= ${now})`,
	];
	if (input.scopeFilter !== undefined) conditions.push(input.scopeFilter);
	const base = combine(conditions);
	const rawQuery = input.query ?? "";
	const tokens = extractMemoryTokens(rawQuery);
	ctx.logger.trace("memory recall started", {
		conversationId: input.conversationId,
		limit: input.limit ?? 10,
		queryPreview: previewText(rawQuery),
		tokens,
	});

	const byId = new Map<string, MemoryRow>();
	const ftsRankById = new Map<string, number>();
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
			for (const [idx, row] of ftsRows.entries()) {
				byId.set(row.id, row);
				ftsRankById.set(row.id, 1 / (RRF_K + idx + 1));
			}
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

	let vectors = new Map<string, number>();
	if (candidates.length > 0) {
		const { dominantModelId, vectorsByMemoryId } = loadCandidateVectors(ctx, candidates, now);
		if (dominantModelId !== undefined && vectorsByMemoryId.size > 0) {
			const queryVec =
				rawQuery.trim().length === 0
					? undefined
					: input.allowQueryEmbedding === true
						? await embedQueryWithBudget(ctx, rawQuery, dominantModelId)
						: cachedQueryEmbedding(rawQuery, dominantModelId);
			if (queryVec !== undefined) {
				const queryNorm = vectorNormFloat32(queryVec);
				for (const [memId, sliceVectors] of vectorsByMemoryId) {
					let best = 0;
					for (const vec of sliceVectors) {
						if (vec.length !== queryVec.length) continue;
						best = Math.max(best, cosineFloat32WithNorm(queryVec, queryNorm, vec));
					}
					if (best > 0) vectors.set(memId, best);
				}
			} else if (input.allowQueryEmbedding !== true) {
				vectors = localChunkCentroidScores(vectorsByMemoryId, lexicalById);
			}
		}
	}

	let pprScores = new Map<string, number>();
	if (candidates.length >= 3 && tokens.length >= 2) {
		const pprIndex = getCachedPprAssociativeIndex(
			candidates.map((memory) => ({
				digest: memory.updatedAt,
				id: memory.id,
				text: `${memory.summary}\n${memory.content ?? ""}`,
			})),
		);
		const seedPassageIds = [...lexicalById.entries()]
			.filter(([, lex]) => lex > 0)
			.toSorted((a, b) => b[1] - a[1])
			.slice(0, 3)
			.map(([id]) => id);
		pprScores = pprIndex.score(rawQuery, { iterations: 4, seedPassageIds });
	}

	const lexicalRrf = rrfRankMap([...lexicalById.entries()]);
	const vectorRrf = rrfRankMap([...vectors.entries()]);
	const pprRrf = rrfRankMap([...pprScores.entries()]);
	const usePpr = pprRrf.size > 0;
	const rrfScale = RRF_K + 1;

	const ranked = candidates.map((memory) => {
		const lexical = lexicalById.get(memory.id) ?? 0;
		const vector = vectors.get(memory.id) ?? 0;
		const recency = recencyScore(memory.updatedAt, nowDate);
		const pinned = memory.pinned === 1 ? 0.2 : 0;
		const baseRrf =
			((ftsRankById.get(memory.id) ?? 0) +
				(lexicalRrf.get(memory.id) ?? 0) +
				(vectorRrf.get(memory.id) ?? 0)) *
			(rrfScale / 3);
		const pprBonus = usePpr ? (pprRrf.get(memory.id) ?? 0) * rrfScale * PPR_RRF_BONUS_WEIGHT : 0;
		const score =
			lexical * RECALL_WEIGHTS.lexical +
			vector * RECALL_WEIGHTS.vector +
			baseRrf * 0.25 +
			pprBonus +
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
		usedPpr: usePpr,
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
		allowQueryEmbedding: true,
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
