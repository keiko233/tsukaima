import { and, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type {
	ConversationPolicy,
	MemoryScope,
	MemoryStatus,
	WarmStateCommitment,
	WarmStatePayload,
} from "@tsukaima/contracts";
import { memories } from "@tsukaima/db";
import {
	isMetaPersonaNoise,
	MEMORY_CONSOLIDATION_PROMPT_VERSION,
	type ConsolidationMessage,
} from "./consolidation-parser.ts";
import { createMemory } from "./crud-repository.ts";
import { chatSessionIds, ownsConversationMemory, recordAudit } from "./session-ownership.ts";
import {
	combine,
	computeMemoryDedupeKey,
	memoryPersonKey,
	mergeEvidence,
	nowIso,
	parseDate,
	parseEvidence,
	polarity,
	snippet,
	textOverlap,
} from "./tokenizer-scoring.ts";
import type {
	ConsolidatedMemoryInput,
	MemoryRow,
	MemoryRuntimeContext,
	WarmStateSession,
} from "./types.ts";

async function resolveCandidateTarget(
	ctx: MemoryRuntimeContext,
	candidate: ConsolidatedMemoryInput,
): Promise<MemoryRow | undefined> {
	const targetId = candidate.targetMemoryId;
	const targetKey = candidate.targetKey;
	if (targetId === undefined && targetKey === undefined) return undefined;
	const conditions: SQL[] = [];
	if (targetId !== undefined) conditions.push(eq(memories.id, targetId));
	if (targetKey !== undefined) {
		conditions.push(eq(memories.id, targetKey), eq(memories.dedupeKey, targetKey));
	}
	const [row] = await ctx
		.db()
		.select()
		.from(memories)
		.where(or(...conditions))
		.limit(1);
	return row;
}

async function canApplyTarget(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
	policy: ConversationPolicy,
	target: MemoryRow,
): Promise<boolean> {
	if (target.status !== "active" && target.status !== "pending") return false;
	if (target.revokedAt !== null) return false;
	const sharedWritesBlocked = session.kind === "group" && policy.sharedMemoryWriteEnabled === false;
	if (target.scope === "project" || target.scope === "ephemeral") return false;
	if (target.scope === "global" || target.scope === "persona") return !sharedWritesBlocked;
	if (target.scope === "user") return !sharedWritesBlocked;
	return ownsConversationMemory(ctx, session.id, target);
}

async function findNearDuplicate(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
	input: {
		readonly conversationId: string | null;
		readonly kind: string;
		readonly scope: string;
		readonly subjectUserId: string | undefined;
		readonly text: string;
	},
): Promise<{ readonly memory: MemoryRow; readonly overlap: number } | undefined> {
	const conditions: (SQL | undefined)[] = [
		eq(memories.status, "active"),
		isNull(memories.revokedAt),
		eq(memories.kind, input.kind),
		eq(memories.scope, input.scope as MemoryScope),
		input.subjectUserId === undefined
			? isNull(memories.subjectUserId)
			: eq(memories.subjectUserId, input.subjectUserId),
		input.conversationId === null
			? isNull(memories.conversationId)
			: eq(memories.conversationId, input.conversationId),
	];
	const rows = await ctx
		.db()
		.select()
		.from(memories)
		.where(combine(conditions))
		.orderBy(desc(memories.updatedAt))
		.limit(100);
	let best: { memory: MemoryRow; overlap: number } | undefined;
	for (const row of rows) {
		if (!(await ownsConversationMemory(ctx, session.id, row))) continue;
		const overlap = textOverlap(input.text, `${row.summary}\n${row.content}`);
		if (overlap < 0.8) continue;
		if (best === undefined || overlap > best.overlap) best = { memory: row, overlap };
	}
	return best;
}

async function applyCandidateUpdate(
	ctx: MemoryRuntimeContext,
	target: MemoryRow,
	candidate: ConsolidatedMemoryInput,
	subjectUserId: string | undefined,
	now: string,
): Promise<MemoryRow> {
	const textChanged =
		candidate.summary !== target.summary ||
		(candidate.content !== undefined && candidate.content !== target.content);
	const nextSubject = subjectUserId ?? target.subjectUserId;
	const dedupeKey = computeMemoryDedupeKey({
		conversationId: target.conversationId,
		kind: candidate.kind,
		projectId: target.projectId,
		scope: target.scope,
		subjectUserId: nextSubject,
		text: candidate.summary,
	});
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			confidence: candidate.confidence,
			content: candidate.content ?? candidate.summary,
			dedupeKey,
			...(textChanged ? { embeddingJson: null, embeddingModel: null } : {}),
			evidenceJson: mergeEvidence(
				target.evidenceJson,
				{ operation: "UPDATE", updatedBy: "consolidation" },
				now,
			),
			...(candidate.expiresAt === undefined
				? {}
				: { expiresAt: parseDate(candidate.expiresAt) ?? null }),
			importance: candidate.importance,
			kind: candidate.kind,
			...(subjectUserId === undefined ? {} : { subjectUserId }),
			summary: candidate.summary,
			updatedAt: now,
		})
		.where(eq(memories.id, target.id))
		.returning();
	const memory = row ?? target;
	await ctx.onMemoryMutated?.(memory);
	if (textChanged) void ctx.scheduleEmbeddingBackfill();
	await recordAudit(ctx, "memory.update", memory, "ok");
	return memory;
}

async function resolveTodoRow(
	ctx: MemoryRuntimeContext,
	target: MemoryRow,
	resolution: "cancelled" | "completed",
	resolvedBy: string,
	now: string,
): Promise<MemoryRow> {
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			evidenceJson: JSON.stringify({
				...parseEvidence(target.evidenceJson),
				operation: "RESOLVE",
				resolution,
				resolvedAt: now,
				resolvedBy,
			}),
			revokedAt: null,
			status: "expired",
			updatedAt: now,
		})
		.where(eq(memories.id, target.id))
		.returning();
	const memory = row ?? target;
	await ctx.onMemoryMutated?.(memory);
	await recordAudit(ctx, "memory.resolve", memory, "ok");
	return memory;
}

async function tombstoneMemory(
	ctx: MemoryRuntimeContext,
	target: MemoryRow,
	deletedBy: string,
	now: string,
): Promise<MemoryRow> {
	const [row] = await ctx
		.db()
		.update(memories)
		.set({
			evidenceJson: JSON.stringify({
				...parseEvidence(target.evidenceJson),
				deletedAt: now,
				deletedBy,
				operation: "DELETE",
				tombstone: true,
			}),
			revokedAt: now,
			status: "revoked",
			updatedAt: now,
		})
		.where(eq(memories.id, target.id))
		.returning();
	const memory = row ?? target;
	await ctx.onMemoryMutated?.(memory);
	await recordAudit(ctx, "memory.delete", memory, "ok");
	return memory;
}

async function writePendingReview(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
	candidate: ConsolidatedMemoryInput,
	subjectUserId: string | undefined,
	context: {
		readonly delta: readonly ConsolidationMessage[];
		readonly model: string;
		readonly reviewReason: string;
	},
): Promise<boolean> {
	const source = context.delta.at(-1);
	const result = await createMemory(ctx, {
		confidence: candidate.confidence,
		content: candidate.content ?? candidate.summary,
		conversationId: session.id,
		createdBy: "task",
		evidence: {
			extractor: "llm",
			operation: candidate.operation,
			range: {
				endMessageId: source?.id,
				startMessageId: context.delta[0]?.id,
			},
			reviewReason: context.reviewReason,
			sourceMessageId: source?.id,
			...(candidate.targetKey === undefined ? {} : { targetKey: candidate.targetKey }),
			...(candidate.targetMemoryId === undefined
				? {}
				: { targetMemoryId: candidate.targetMemoryId }),
		},
		extractionModel: context.model,
		extractionPromptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
		importance: candidate.importance,
		kind: candidate.kind,
		scope: "conversation",
		sourceConversationId: session.id,
		...(source === undefined ? {} : { sourceMessageId: source.id }),
		status: "pending",
		...(subjectUserId === undefined ? {} : { subjectUserId }),
		summary: snippet(candidate.summary, 1_000),
		visibility: "private",
	});
	if (result.memory.status !== "pending") return false;
	await recordAudit(ctx, "memory.extract.pending", result.memory, "ok");
	return true;
}

export async function writeConsolidatedMemories(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
	policy: ConversationPolicy,
	candidates: readonly ConsolidatedMemoryInput[],
	context: {
		readonly delta: readonly ConsolidationMessage[];
		readonly extractor: "heuristic" | "llm";
		readonly identityIndex: ReadonlyMap<string, string>;
		readonly model: string;
		readonly previous: WarmStatePayload | undefined;
		readonly state: WarmStatePayload;
	},
): Promise<number> {
	const reviewRequired =
		policy.memoryReviewRequired || (session.kind === "group" && !policy.sharedMemoryWriteEnabled);
	const userScopeKinds = new Set([
		"fact",
		"preference",
		"person",
		"relationship",
		"style",
		"glossary",
	]);
	const source = context.delta.at(-1);
	const now = nowIso(ctx.now());
	let written = 0;
	for (const candidate of candidates) {
		if (written >= policy.memoryMaxWritesPerActivity) break;
		if (isMetaPersonaNoise(candidate.summary, candidate.content)) continue;
		const expiresAt =
			candidate.expiresAt === undefined ? undefined : parseDate(candidate.expiresAt);
		const subjectUserId =
			candidate.subject === undefined
				? undefined
				: context.identityIndex.get(memoryPersonKey(candidate.subject));
		const userScoped =
			session.kind === "group" &&
			subjectUserId !== undefined &&
			policy.sharedMemoryWriteEnabled &&
			userScopeKinds.has(candidate.kind);
		const scope = userScoped ? "user" : "conversation";
		const conversationId = userScoped ? null : session.id;
		const target = await resolveCandidateTarget(ctx, candidate);
		const operation = candidate.operation;
		const lowConfidence = candidate.confidence < policy.memoryMinConfidence;
		if (lowConfidence) {
			const explicitTarget =
				target !== undefined ||
				candidate.targetKey !== undefined ||
				candidate.targetMemoryId !== undefined;
			if (operation === "ADD" && !explicitTarget) {
				const near = await findNearDuplicate(ctx, session, {
					conversationId,
					kind: candidate.kind,
					scope,
					subjectUserId,
					text: `${candidate.summary}\n${candidate.content ?? ""}`,
				});
				if (near === undefined) continue;
			}
			const pending = await writePendingReview(ctx, session, candidate, subjectUserId, {
				delta: context.delta,
				model: context.model,
				reviewReason: "low_confidence_conflict",
			});
			if (pending) written += 1;
			continue;
		}
		if (operation === "DELETE") {
			if (target === undefined || !(await canApplyTarget(ctx, session, policy, target))) {
				await recordAudit(
					ctx,
					"memory.delete",
					{
						id: candidate.targetMemoryId ?? candidate.targetKey ?? "unresolved",
						kind: candidate.kind,
						scope,
						status: "active",
					},
					"denied",
					"target_not_in_scope",
				);
				continue;
			}
			await tombstoneMemory(ctx, target, "consolidation", now);
			written += 1;
			continue;
		}
		if (operation === "RESOLVE") {
			if (
				target === undefined ||
				target.kind !== "todo" ||
				!(await canApplyTarget(ctx, session, policy, target))
			) {
				const pending = await writePendingReview(ctx, session, candidate, subjectUserId, {
					delta: context.delta,
					model: context.model,
					reviewReason: "todo_target_not_found",
				});
				if (pending) written += 1;
				continue;
			}
			const text = `${candidate.summary}\n${candidate.content ?? ""}`;
			const resolution = /cancelled|canceled|cancel|取消|放弃|不做了|不用了/iu.test(text)
				? "cancelled"
				: "completed";
			await resolveTodoRow(ctx, target, resolution, "consolidation", now);
			written += 1;
			continue;
		}
		if (operation === "UPDATE") {
			if (target === undefined || !(await canApplyTarget(ctx, session, policy, target))) {
				const pending = await writePendingReview(ctx, session, candidate, subjectUserId, {
					delta: context.delta,
					model: context.model,
					reviewReason: "update_target_not_found",
				});
				if (pending) written += 1;
				continue;
			}
			await applyCandidateUpdate(ctx, target, candidate, subjectUserId, now);
			written += 1;
			continue;
		}
		let duplicate = target;
		if (duplicate === undefined) {
			const near = await findNearDuplicate(ctx, session, {
				conversationId,
				kind: candidate.kind,
				scope,
				subjectUserId,
				text: `${candidate.summary}\n${candidate.content ?? ""}`,
			});
			duplicate = near?.memory;
		}
		if (duplicate !== undefined && (await canApplyTarget(ctx, session, policy, duplicate))) {
			const targetPolarity = polarity(`${duplicate.summary}\n${duplicate.content}`);
			const candidatePolarity = polarity(`${candidate.summary}\n${candidate.content ?? ""}`);
			if (targetPolarity === candidatePolarity) {
				await applyCandidateUpdate(ctx, duplicate, candidate, subjectUserId, now);
				written += 1;
				continue;
			}
		}
		if (duplicate !== undefined && !(await canApplyTarget(ctx, session, policy, duplicate))) {
			duplicate = undefined;
		}
		const status: MemoryStatus = reviewRequired ? "pending" : "active";
		const result = await createMemory(ctx, {
			confidence: candidate.confidence,
			content: candidate.content ?? candidate.summary,
			...(userScoped ? {} : { conversationId: session.id }),
			createdBy: "task",
			evidence: {
				extractor: context.extractor,
				operation: "ADD",
				range: {
					endMessageId: source?.id,
					startMessageId: context.delta[0]?.id,
				},
				sourceMessageId: source?.id,
				...(duplicate === undefined ? {} : { supersededTarget: duplicate.id }),
			},
			...(expiresAt === undefined ? {} : { expiresAt }),
			extractionModel: context.model,
			extractionPromptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
			importance: candidate.importance,
			kind: candidate.kind,
			scope,
			sourceConversationId: session.id,
			...(source === undefined ? {} : { sourceMessageId: source.id }),
			status,
			...(subjectUserId === undefined ? {} : { subjectUserId }),
			summary: snippet(candidate.summary, 1_000),
			...(duplicate === undefined ? {} : { supersedes: [duplicate.id] }),
			visibility: userScoped ? "shared" : "private",
		});
		if (result.memory.status === "revoked" || result.memory.status === "rejected") continue;
		written += 1;
		await recordAudit(
			ctx,
			status === "pending" ? "memory.extract.pending" : "memory.extract",
			result.memory,
			"ok",
		);
	}
	return written;
}

export async function closeResolvedCommitmentTodos(
	ctx: MemoryRuntimeContext,
	session: WarmStateSession,
	previous: WarmStatePayload | undefined,
	nextCommitments: readonly WarmStateCommitment[],
	identityIndex: ReadonlyMap<string, string>,
	now: string,
): Promise<number> {
	const prior = new Map((previous?.commitments ?? []).map((item) => [item.key, item] as const));
	const changed = nextCommitments.filter((commitment) => {
		if (commitment.status === "open") return false;
		const before = prior.get(commitment.key);
		return before === undefined || before.status === "open";
	});
	if (changed.length === 0) return 0;
	const sessionIds = await chatSessionIds(ctx, session.id);
	const todos = await ctx
		.db()
		.select()
		.from(memories)
		.where(
			and(
				inArray(memories.conversationId, sessionIds),
				eq(memories.kind, "todo"),
				eq(memories.status, "active"),
				isNull(memories.revokedAt),
			),
		)
		.limit(100);
	const resolved = new Set<string>();
	let count = 0;
	for (const commitment of changed) {
		const owner =
			commitment.owner === undefined || commitment.owner === "self"
				? undefined
				: identityIndex.get(memoryPersonKey(commitment.owner));
		for (const todo of todos) {
			if (resolved.has(todo.id)) continue;
			const overlap = textOverlap(commitment.text, `${todo.summary}\n${todo.content}`);
			const ownerMatch = owner !== undefined && todo.subjectUserId === owner;
			if (overlap < (ownerMatch ? 0.3 : 0.5)) continue;
			await resolveTodoRow(
				ctx,
				todo,
				commitment.status === "cancelled" ? "cancelled" : "completed",
				"warm-commitment",
				now,
			);
			resolved.add(todo.id);
			count += 1;
		}
	}
	return count;
}
