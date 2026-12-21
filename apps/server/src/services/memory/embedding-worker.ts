import { and, desc, eq, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { memories, memoryVfsChunks, memoryVfsNodes } from "@tsukaima/db";
import { encodeFloat32Blob } from "./vfs/sync-and-chunks.ts";
import { createPluginTask } from "./session-ownership.ts";
import { errorMessage, nowIso } from "./tokenizer-scoring.ts";
import {
	EMBED_BACKFILL_DELAY_MS,
	EMBED_BATCH_SIZE,
	MEMORY_PLUGIN_ID,
	MEMORY_TASK_PERMISSIONS,
	type MemoryEmbeddingResult,
	type MemoryEmbeddingStatus,
	type MemoryEmbedPendingResult,
	type MemoryRuntimeContext,
} from "./types.ts";

function pendingEmbeddingCondition(currentModel: string | undefined): SQL {
	return currentModel === undefined
		? isNull(memories.embeddingJson)
		: (or(isNull(memories.embeddingJson), ne(memories.embeddingModel, currentModel)) ?? sql`1 = 1`);
}

async function countPendingEmbeddings(
	ctx: MemoryRuntimeContext,
	currentModel: string | undefined,
): Promise<number> {
	const [row] = await ctx
		.db()
		.select({ value: sql<number>`count(*)` })
		.from(memories)
		.where(
			and(
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
				pendingEmbeddingCondition(currentModel),
			),
		);
	return Number(row?.value ?? 0);
}

async function countNullEmbeddings(ctx: MemoryRuntimeContext): Promise<number> {
	const [row] = await ctx
		.db()
		.select({ value: sql<number>`count(*)` })
		.from(memories)
		.where(
			and(
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
				isNull(memories.embeddingJson),
			),
		);
	return Number(row?.value ?? 0);
}

function recordEmbeddingError(ctx: MemoryRuntimeContext, reason: string): void {
	ctx.embeddingState.failures += 1;
	ctx.embeddingState.lastError = reason;
	ctx.embeddingState.lastErrorAt = nowIso(ctx.now());
}

export async function scheduleEmbeddingBackfill(
	ctx: MemoryRuntimeContext,
	delayMs = EMBED_BACKFILL_DELAY_MS,
): Promise<void> {
	if (ctx.embed === undefined) return;
	try {
		if (delayMs === 0 && ctx.tasks !== undefined) {
			const [pending] = await ctx.tasks.list(
				MEMORY_PLUGIN_ID,
				{ kind: "memory.embed", limit: 1, status: "pending" },
				MEMORY_TASK_PERMISSIONS,
			);
			if (pending !== undefined) {
				await ctx.tasks.update(
					MEMORY_PLUGIN_ID,
					pending.id,
					{ nextRunAtMs: ctx.now().getTime() },
					MEMORY_TASK_PERMISSIONS,
				);
			}
		}
		await createPluginTask(ctx, {
			dedupeKey: "embed-backfill",
			kind: "memory.embed",
			nextRunAtMs: ctx.now().getTime() + Math.max(0, delayMs),
			payload: {},
		});
	} catch (error) {
		ctx.logger.debug("memory embedding scheduling failed", { error: errorMessage(error) });
	}
}

export async function embedPendingMemories(
	ctx: MemoryRuntimeContext,
	limit = EMBED_BATCH_SIZE,
): Promise<MemoryEmbedPendingResult> {
	if (ctx.embed === undefined) {
		const pending = await countNullEmbeddings(ctx);
		return {
			embedded: 0,
			lastError: "embedding provider is not configured",
			pending,
			status: "unavailable",
		};
	}
	const database = ctx.db();
	const currentModel = await ctx.embeddingModelId?.().catch(() => undefined);
	const batchSize = Math.max(1, limit);
	const rows = await database
		.select()
		.from(memories)
		.where(
			and(
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
				pendingEmbeddingCondition(currentModel),
			),
		)
		.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
		.limit(batchSize);
	if (rows.length === 0) {
		ctx.embeddingState.failures = 0;
		return { embedded: 0, pending: 0, status: "ok" };
	}
	let result: MemoryEmbeddingResult | undefined;
	try {
		result = await ctx.embed(rows.map((row) => row.summary));
	} catch (error) {
		const reason = errorMessage(error);
		recordEmbeddingError(ctx, reason);
		const pending = await countPendingEmbeddings(ctx, currentModel);
		ctx.logger.debug("memory embedding backfill unavailable", { error: reason });
		return { embedded: 0, lastError: reason, pending, status: "error" };
	}
	if (result === undefined) {
		const reason = "embedding provider returned no result";
		recordEmbeddingError(ctx, reason);
		const pending = await countPendingEmbeddings(ctx, currentModel);
		return { embedded: 0, lastError: reason, pending, status: "unavailable" };
	}
	if (result.status !== "ok") {
		recordEmbeddingError(ctx, result.reason);
		const pending = await countPendingEmbeddings(ctx, currentModel);
		return { embedded: 0, lastError: result.reason, pending, status: result.status };
	}
	if (result.vectors.length !== rows.length) {
		const reason = `embedding provider returned ${result.vectors.length} vectors for ${rows.length} texts`;
		recordEmbeddingError(ctx, reason);
		const pending = await countPendingEmbeddings(ctx, currentModel);
		return { embedded: 0, lastError: reason, pending, status: "error" };
	}
	const invalidVector = result.vectors.find(
		(vector) => vector.length === 0 || !vector.every((value) => Number.isFinite(value)),
	);
	if (invalidVector !== undefined) {
		const reason = "embedding provider returned an empty or non-finite vector";
		recordEmbeddingError(ctx, reason);
		const pending = await countPendingEmbeddings(ctx, currentModel);
		return { embedded: 0, lastError: reason, pending, status: "error" };
	}
	const modelId = result.modelId ?? currentModel ?? "unknown";
	let embedded = 0;
	database.transaction((tx) => {
		for (const [index, row] of rows.entries()) {
			const vector = result.vectors[index];
			if (vector === undefined) continue;
			tx.update(memories)
				.set({ embeddingJson: JSON.stringify(vector), embeddingModel: modelId })
				.where(eq(memories.id, row.id))
				.run();
			embedded += 1;
		}
	});
	ctx.embeddingState.failures = 0;
	ctx.embeddingState.lastSuccessAt = nowIso(ctx.now());
	const pending = await countPendingEmbeddings(ctx, currentModel);
	if (pending > 0) void scheduleEmbeddingBackfill(ctx);
	return {
		embedded,
		modelId,
		pending,
		status: "ok",
	};
}

export async function getEmbeddingStatus(
	ctx: MemoryRuntimeContext,
): Promise<MemoryEmbeddingStatus> {
	const currentModel = await ctx.embeddingModelId?.().catch(() => undefined);
	return {
		...(currentModel === undefined ? {} : { embeddingModelId: currentModel }),
		lastError: ctx.embeddingState.lastError,
		lastErrorAt: ctx.embeddingState.lastErrorAt,
		lastSuccessAt: ctx.embeddingState.lastSuccessAt,
		pendingRows: await countPendingEmbeddings(ctx, currentModel),
	};
}

export async function triggerEmbeddingBackfill(
	ctx: MemoryRuntimeContext,
): Promise<MemoryEmbedPendingResult> {
	ctx.embeddingState.failures = 0;
	await scheduleEmbeddingBackfill(ctx, 0);
	return embedPendingMemories(ctx);
}

export async function embedPendingChunks(
	ctx: MemoryRuntimeContext,
	limit = EMBED_BATCH_SIZE,
): Promise<MemoryEmbedPendingResult> {
	if (ctx.embed === undefined) {
		return {
			embedded: 0,
			lastError: "embedding provider is not configured",
			pending: 0,
			status: "unavailable",
		};
	}
	const database = ctx.db();
	const currentModel = await ctx.embeddingModelId?.().catch(() => undefined);
	const now = nowIso(ctx.now());
	const dirtyCond =
		currentModel === undefined
			? isNull(memoryVfsChunks.embeddingBlob)
			: (or(
					isNull(memoryVfsChunks.embeddingBlob),
					ne(memoryVfsChunks.embeddingModel, currentModel),
				) ?? sql`1 = 1`);

	const rows = await database
		.select({
			chunkText: memoryVfsChunks.chunkText,
			id: memoryVfsChunks.id,
		})
		.from(memoryVfsChunks)
		.innerJoin(memoryVfsNodes, eq(memoryVfsNodes.id, memoryVfsChunks.nodeId))
		.where(
			and(
				eq(memoryVfsNodes.status, "active"),
				isNull(memoryVfsNodes.revokedAt),
				or(isNull(memoryVfsNodes.validUntil), sql`${memoryVfsNodes.validUntil} > ${now}`),
				dirtyCond,
			),
		)
		.orderBy(
			desc(memoryVfsNodes.pinned),
			desc(memoryVfsNodes.importance),
			desc(memoryVfsChunks.updatedAt),
		)
		.limit(Math.max(1, limit));

	if (rows.length === 0) {
		return { embedded: 0, pending: 0, status: "ok" };
	}

	let result: MemoryEmbeddingResult | undefined;
	try {
		result = await ctx.embed(rows.map((r) => r.chunkText));
	} catch (error) {
		const reason = errorMessage(error);
		recordEmbeddingError(ctx, reason);
		return { embedded: 0, lastError: reason, pending: rows.length, status: "error" };
	}
	if (result === undefined || result.status !== "ok") {
		const reason = result === undefined ? "embedding provider returned no result" : result.reason;
		recordEmbeddingError(ctx, reason);
		return {
			embedded: 0,
			lastError: reason,
			pending: rows.length,
			status: result?.status ?? "unavailable",
		};
	}
	if (
		result.vectors.length !== rows.length ||
		result.vectors.some((v) => v.length === 0 || !v.every((n) => Number.isFinite(n)))
	) {
		const reason = "embedding provider returned invalid chunk vector batch";
		recordEmbeddingError(ctx, reason);
		return { embedded: 0, lastError: reason, pending: rows.length, status: "error" };
	}

	const modelId = result.modelId ?? currentModel ?? "unknown";
	let embedded = 0;
	database.transaction((tx) => {
		for (const [idx, row] of rows.entries()) {
			const vec = result.vectors[idx];
			if (vec === undefined) continue;
			tx.update(memoryVfsChunks)
				.set({
					embeddingBlob: encodeFloat32Blob(vec),
					embeddingDim: vec.length,
					embeddingModel: modelId,
					updatedAt: now,
				})
				.where(eq(memoryVfsChunks.id, row.id))
				.run();
			embedded += 1;
		}
	});

	const [remRow] = await database
		.select({ value: sql<number>`count(*)` })
		.from(memoryVfsChunks)
		.innerJoin(memoryVfsNodes, eq(memoryVfsNodes.id, memoryVfsChunks.nodeId))
		.where(
			and(
				eq(memoryVfsNodes.status, "active"),
				isNull(memoryVfsNodes.revokedAt),
				or(isNull(memoryVfsNodes.validUntil), sql`${memoryVfsNodes.validUntil} > ${now}`),
				dirtyCond,
			),
		);
	const pending = Number(remRow?.value ?? 0);
	if (pending > 0) void scheduleEmbeddingBackfill(ctx);
	return { embedded, modelId, pending, status: "ok" };
}
