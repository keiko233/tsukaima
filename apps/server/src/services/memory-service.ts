import { randomUUID } from "node:crypto";
import type { SQL } from "drizzle-orm";
import type {
	ConversationPolicy,
	MemoryScope,
	WarmStateAnswer,
	WarmStatePayload,
} from "@tsukaima/contracts";
import { desc, eq } from "drizzle-orm";
import type { EpisodeArchiverPort, EpisodeStorePort } from "@tsukaima/core";
import { memoryEpisodes, type TsukaimaDatabase } from "@tsukaima/db";
import {
	compactSession,
	consolidateConversation,
	handleConsolidationTask,
	noteConversationActivity,
	resetConsolidationState,
} from "./memory/consolidation-scheduler.ts";
import {
	approveMemory,
	createMemory,
	getMemory,
	listMemories,
	pinMemory,
	rejectMemory,
	revokeMemory,
	updateMemory,
} from "./memory/crud-repository.ts";
import {
	archiveDirectEpisodes,
	createEpisodeArchiver,
	readEpisode,
	searchEpisodes,
	tombstoneEpisodesForConversation,
	tombstoneEpisodesForUser,
	type DirectEpisodeInput,
	type EpisodeReadInput,
	type EpisodeReadOutput,
	type EpisodeSearchHit,
	type EpisodeSearchInput,
} from "./memory/episode-archive.ts";
import {
	embedPendingChunks,
	embedPendingMemories,
	getEmbeddingStatus,
	scheduleEmbeddingBackfill,
	triggerEmbeddingBackfill,
} from "./memory/embedding-worker.ts";
import { extractForConversation } from "./memory/extraction-heuristics.ts";
import { resolveGoalMemoryLineage, type GoalMemoryLineage } from "./memory/goal-lineage.ts";
import {
	expireDueMemories,
	expireStalePendingAndTodos,
	hygieneAuditCandidates,
	mergeForHygiene,
	resolveForHygiene,
	revokeForHygiene,
	supersedeForHygiene,
} from "./memory/hygiene-expiry.ts";
import {
	behavioralDirectives,
	loadWarmState,
	recallAnsweredQuestions,
	recallMemories,
	recordSearch,
} from "./memory/recall-engine.ts";
import {
	chatSessionIds,
	createPluginTask,
	isCanonicalUser,
	isConversationParticipant,
	ownsConversationMemory,
	policyForConversation,
	sessionByDurableId,
} from "./memory/session-ownership.ts";
import {
	BEHAVIORAL_DIRECTIVE_KINDS,
	EMBED_BACKFILL_DELAY_MS,
	EMBED_BATCH_SIZE,
	EMBED_RETRY_BASE_MS,
	EMBED_RETRY_MAX_MS,
	MEMORY_EXTRACTION_PROMPT_VERSION,
	MEMORY_PLUGIN_ID,
	MEMORY_SERVICE_BINDING,
	QA_RECALL_LIMIT,
	warmDedupeKey,
	type EmbeddingRuntimeState,
	type MemoryCompactInput,
	type MemoryCompactOutput,
	type MemoryConsolidationResult,
	type MemoryCreateInput,
	type MemoryEmbeddingResult,
	type MemoryEmbeddingStatus,
	type MemoryEmbedPendingResult,
	type MemoryHygieneCandidate,
	type MemoryHygieneCandidateOptions,
	type MemoryHygieneReason,
	type MemoryListFilters,
	type MemoryRecallInput,
	type MemoryRecord,
	type MemoryRow,
	type MemoryRuntimeContext,
	type MemoryServiceOptions,
	type MemoryStaleExpiryOptions,
	type MemoryUpdateInput,
	type NotebookPatchedEvent,
	type RankedMemory,
	type WarmStateSession,
} from "./memory/types.ts";
import {
	formatVfsTreeText,
	ScopedMemoryVfsService,
	type MemoryVfsPatchOutput,
	type MemoryVfsReadOutput,
} from "./memory/vfs/store.ts";
import { reconcileWarmStates } from "./memory/warm-state-store.ts";
import type { PluginTaskService } from "./plugin-task-service.ts";
import { isValidTimeZone } from "./schedule-time.ts";

export {
	BEHAVIORAL_DIRECTIVE_KINDS,
	formatVfsTreeText,
	MEMORY_EXTRACTION_PROMPT_VERSION,
	MEMORY_PLUGIN_ID,
	MEMORY_SERVICE_BINDING,
	ScopedMemoryVfsService,
	warmDedupeKey,
	type MemoryCompactInput,
	type MemoryCompactOutput,
	type MemoryConsolidationResult,
	type MemoryCreateInput,
	type MemoryEmbeddingResult,
	type MemoryEmbeddingStatus,
	type MemoryEmbedPendingResult,
	type MemoryHygieneCandidate,
	type MemoryHygieneCandidateOptions,
	type MemoryHygieneReason,
	type MemoryListFilters,
	type MemoryRecallInput,
	type MemoryRecord,
	type MemoryServiceOptions,
	type MemoryStaleExpiryOptions,
	type MemoryUpdateInput,
	type MemoryVfsPatchOutput,
	type MemoryVfsReadOutput,
	type NotebookPatchedEvent,
	type RankedMemory,
	type WarmStateSession,
};

export type { GoalMemoryLineage } from "./memory/goal-lineage.ts";
export type {
	DirectEpisodeInput,
	EpisodeReadInput,
	EpisodeReadOutput,
	EpisodeSearchHit,
	EpisodeSearchInput,
} from "./memory/episode-archive.ts";

export {
	canonicalTextStem,
	computeMemoryDedupeKey,
	extractMemoryTokens,
	inferExpiry,
} from "./memory/tokenizer-scoring.ts";

/**
 * Owns memory lifecycle, review transitions, deduplication, expiry, FTS5 trigram + vector hybrid
 * recall, Scoped Memory VFS (`this.vfs`), additive consolidation, and background extraction.
 */
export class MemoryService {
	readonly vfs: ScopedMemoryVfsService;
	readonly #ctx: MemoryRuntimeContext;
	readonly #embeddingState: EmbeddingRuntimeState = {
		failures: 0,
		lastError: null,
		lastErrorAt: null,
		lastSuccessAt: null,
	};
	#schedulerStarted = false;

	constructor(options: MemoryServiceOptions) {
		const database = options.database;
		const db = (): TsukaimaDatabase => {
			const resolved = database();
			if (resolved === undefined) throw new Error("Domain database is not ready");
			return resolved;
		};
		const timeZone =
			options.timeZone !== undefined && isValidTimeZone(options.timeZone)
				? options.timeZone
				: undefined;
		this.#ctx = {
			audit: options.audit,
			complete: options.complete,
			consolidating: new Set<string>(),
			db,
			defaultModelId: options.defaultModelId,
			embed: options.embed,
			embeddingModelId: options.embeddingModelId,
			embeddingState: this.#embeddingState,
			extractionPrompt: options.extractionPrompt,
			id: options.id ?? randomUUID,
			llmEnabled: options.llmEnabled ?? (() => false),
			logger: options.logger.child("tsukaima::server::memory"),
			noting: new Map<string, Promise<void>>(),
			now: options.now ?? (() => new Date()),
			onMemoryMutated: (row: MemoryRow) => this.vfs.syncFromLegacyMemory(row),
			onNotebookPatched: options.onNotebookPatched,
			onPendingChanged: options.onPendingChanged,
			policyService: options.policyService,
			scheduleEmbeddingBackfill: (delayMs?: number) => this.scheduleEmbeddingBackfill(delayMs),
			tasks: options.tasks,
			timeZone,
		};
		this.vfs = new ScopedMemoryVfsService(this.#ctx);
	}

	async list(filters: MemoryListFilters = {}): Promise<MemoryRow[]> {
		return listMemories(this.#ctx, filters);
	}

	async get(id: string): Promise<MemoryRow | undefined> {
		return getMemory(this.#ctx, id);
	}

	async isCanonicalUser(userId: string): Promise<boolean> {
		return isCanonicalUser(this.#ctx, userId);
	}

	async isConversationParticipant(conversationId: string, userId: string): Promise<boolean> {
		return isConversationParticipant(this.#ctx, conversationId, userId);
	}

	async sessionByDurableId(
		durableConversationId: string,
	): Promise<{ id: string; kind: string } | undefined> {
		return sessionByDurableId(this.#ctx, durableConversationId);
	}

	async policyForConversation(conversationId: string): Promise<ConversationPolicy | undefined> {
		return policyForConversation(this.#ctx, conversationId);
	}

	async goalMemoryLineage(sessionId: string): Promise<GoalMemoryLineage | undefined> {
		return resolveGoalMemoryLineage(this.#ctx, sessionId);
	}

	async create(input: MemoryCreateInput): Promise<{ memory: MemoryRow; merged: boolean }> {
		return createMemory(this.#ctx, input);
	}

	async update(input: MemoryUpdateInput): Promise<MemoryRow> {
		return updateMemory(this.#ctx, input);
	}

	async approve(id: string): Promise<MemoryRow> {
		return approveMemory(this.#ctx, id);
	}

	async reject(id: string): Promise<MemoryRow> {
		return rejectMemory(this.#ctx, id);
	}

	async revoke(id: string): Promise<MemoryRow> {
		return revokeMemory(this.#ctx, id);
	}

	async pin(id: string, pinned: boolean): Promise<MemoryRow> {
		return pinMemory(this.#ctx, id, pinned);
	}

	async expireDue(): Promise<number> {
		return expireDueMemories(this.#ctx);
	}

	async expireStalePendingAndTodos(options: MemoryStaleExpiryOptions = {}): Promise<number> {
		return expireStalePendingAndTodos(this.#ctx, options);
	}

	async hygieneAuditCandidates(
		options: MemoryHygieneCandidateOptions = {},
	): Promise<MemoryHygieneCandidate[]> {
		return hygieneAuditCandidates(this.#ctx, options);
	}

	isConsolidating(conversationId: string): boolean {
		return this.#ctx.consolidating.has(conversationId);
	}

	async revokeForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
	}): Promise<MemoryRow> {
		return revokeForHygiene(this.#ctx, input);
	}

	async resolveForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
	}): Promise<MemoryRow> {
		return resolveForHygiene(this.#ctx, input);
	}

	async supersedeForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
		readonly targetId: string;
	}): Promise<MemoryRow> {
		return supersedeForHygiene(this.#ctx, input);
	}

	async mergeForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly redundantIds: readonly string[];
		readonly runId: string;
		readonly targetId: string;
	}): Promise<{ readonly mergedIds: readonly string[]; readonly target: MemoryRow }> {
		return mergeForHygiene(this.#ctx, input);
	}

	async recall(input: MemoryRecallInput = {}): Promise<RankedMemory[]> {
		return recallMemories(this.#ctx, input);
	}

	async compactSession(input: MemoryCompactInput): Promise<MemoryCompactOutput> {
		return compactSession(this.#ctx, input);
	}

	async chatSessionIds(conversationId: string): Promise<string[]> {
		return chatSessionIds(this.#ctx, conversationId);
	}

	async ownsConversationMemory(
		sessionId: string,
		memory: { readonly conversationId: string | null; readonly scope: string },
	): Promise<boolean> {
		return ownsConversationMemory(this.#ctx, sessionId, memory);
	}

	async warmState(conversationId: string): Promise<
		| {
				readonly evidence: Record<string, unknown>;
				readonly memory: MemoryRow;
				readonly state: WarmStatePayload | undefined;
		  }
		| undefined
	> {
		return loadWarmState(this.#ctx, conversationId);
	}

	async recallAnsweredQuestions(
		conversationId: string,
		query: string,
		limit = QA_RECALL_LIMIT,
	): Promise<WarmStateAnswer[]> {
		return recallAnsweredQuestions(this.#ctx, conversationId, query, limit);
	}

	async recordSearch(
		conversationId: string | undefined,
		query: string,
		limit = 10,
		filters?: { readonly kind?: string | undefined; readonly scope?: MemoryScope | undefined },
	): Promise<RankedMemory[]> {
		return recordSearch(this.#ctx, conversationId, query, limit, filters);
	}

	async behavioralDirectives(
		input: {
			readonly limit?: number | undefined;
			readonly scopeFilter?: SQL | undefined;
		} = {},
	): Promise<MemoryRow[]> {
		return behavioralDirectives(this.#ctx, input);
	}

	async noteConversationActivity(input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
	}): Promise<void> {
		await noteConversationActivity(this.#ctx, input);
	}

	async consolidateConversation(
		conversationId: string,
		options: { readonly throughMessageId?: string } = {},
	): Promise<MemoryConsolidationResult> {
		return consolidateConversation(this.#ctx, conversationId, options);
	}

	registerTaskHandlers(tasks: PluginTaskService): void {
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.expire", async () => {
			const expired = await this.expireDue();
			return { outcome: { expired } };
		});
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.embed", async () => {
			const outcome = await this.embedPending();
			if (outcome.pending === 0) return { outcome };
			const failed = outcome.status !== "ok";
			const delayMs = failed
				? Math.min(
						EMBED_RETRY_MAX_MS,
						EMBED_RETRY_BASE_MS * 2 ** Math.max(0, this.#embeddingState.failures - 1),
					)
				: EMBED_BACKFILL_DELAY_MS;
			return { nextRunAtMs: this.#ctx.now().getTime() + delayMs, outcome };
		});
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.consolidate", async (task) =>
			handleConsolidationTask(this.#ctx, task),
		);
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.extract", async (task) =>
			handleConsolidationTask(this.#ctx, task),
		);
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.compact", async (task) =>
			handleConsolidationTask(this.#ctx, task),
		);
	}

	async start(): Promise<void> {
		await this.reconcileWarmStates();
		if (this.#schedulerStarted || this.#ctx.tasks === undefined) return;
		this.#schedulerStarted = true;
		const existing = await this.#ctx.tasks.list(MEMORY_PLUGIN_ID, {
			kind: "memory.expire",
			status: ["pending", "running"],
		});
		if (existing.length === 0) {
			await createPluginTask(this.#ctx, {
				dedupeKey: "expire-periodic",
				intervalMs: 3_600_000,
				kind: "memory.expire",
				payload: {},
			});
		}
		await this.scheduleEmbeddingBackfill();
	}

	async resetConsolidationState(conversationId: string): Promise<void> {
		await resetConsolidationState(this.#ctx, conversationId);
	}

	async reconcileWarmStates(): Promise<{ readonly rekeyed: number; readonly revoked: number }> {
		return reconcileWarmStates(this.#ctx);
	}

	async extractForConversation(
		conversationId: string,
	): Promise<{ candidates: number; written: number }> {
		return extractForConversation(this.#ctx, conversationId);
	}

	async embedPending(limit = EMBED_BATCH_SIZE): Promise<MemoryEmbedPendingResult> {
		return embedPendingMemories(this.#ctx, limit);
	}

	async embeddingStatus(): Promise<MemoryEmbeddingStatus> {
		return getEmbeddingStatus(this.#ctx);
	}

	async triggerEmbeddingBackfill(): Promise<MemoryEmbedPendingResult> {
		return triggerEmbeddingBackfill(this.#ctx);
	}

	async scheduleEmbeddingBackfill(delayMs = EMBED_BACKFILL_DELAY_MS): Promise<void> {
		await scheduleEmbeddingBackfill(this.#ctx, delayMs);
	}

	async embedPendingChunks(limit = EMBED_BATCH_SIZE): Promise<MemoryEmbedPendingResult> {
		return embedPendingChunks(this.#ctx, limit);
	}

	episodeArchiver(): EpisodeArchiverPort {
		return createEpisodeArchiver(this.#ctx);
	}

	episodeStorePort(): EpisodeStorePort {
		return {
			archiveEntries: async ({ conversationId, entries, harnessLogId, surface }) => {
				const archived = await archiveDirectEpisodes(
					this.#ctx,
					entries.map((entry) => ({
						contentText: entry.contentText,
						conversationId,
						...(harnessLogId === undefined ? {} : { harnessLogId }),
						...(entry.occurredAt === undefined ? {} : { occurredAt: entry.occurredAt }),
						roleSummary: entry.roleSummary,
						seqEnd: entry.seq,
						seqStart: entry.seq,
						surface: surface ?? "chat",
						toolName: entry.toolName ?? null,
					})),
				);
				return archived.map((item) => ({ episodeId: item.episodeId, seq: item.seqStart }));
			},
		};
	}

	async archiveEpisodes(
		inputs: readonly DirectEpisodeInput[],
	): Promise<readonly { readonly episodeId: string; readonly seqStart: number }[]> {
		return archiveDirectEpisodes(this.#ctx, inputs);
	}

	async searchEpisodes(input: EpisodeSearchInput): Promise<EpisodeSearchHit[]> {
		return searchEpisodes(this.#ctx, input);
	}

	async readEpisode(input: EpisodeReadInput): Promise<EpisodeReadOutput> {
		return readEpisode(this.#ctx, input);
	}

	async listRecentEpisodeIds(conversationId: string, limit = 8): Promise<readonly string[]> {
		const rows = await this.#ctx
			.db()
			.select({ id: memoryEpisodes.id })
			.from(memoryEpisodes)
			.where(eq(memoryEpisodes.conversationId, conversationId))
			.orderBy(desc(memoryEpisodes.seqEnd))
			.limit(Math.max(1, Math.min(20, limit)));
		return rows.map((row) => row.id);
	}

	async tombstoneEpisodesForConversation(conversationId: string): Promise<number> {
		const count = await tombstoneEpisodesForConversation(this.#ctx, conversationId);
		this.vfs.l0ManifestCache.clear();
		return count;
	}

	async tombstoneEpisodesForUser(userId: string): Promise<number> {
		const count = await tombstoneEpisodesForUser(this.#ctx, userId);
		this.vfs.l0ManifestCache.clear();
		return count;
	}
}
