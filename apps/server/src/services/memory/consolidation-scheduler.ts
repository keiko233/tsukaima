import type {
	ConversationPolicy,
	MemoryConsolidationOutput,
	WarmStateCommitment,
	WarmStatePayload,
} from "@tsukaima/contracts";
import type { PluginTask } from "@tsukaima/sdk";
import { DEFAULT_PROMPTS } from "../prompt-defaults.ts";
import {
	closeResolvedCommitmentTodos,
	writeConsolidatedMemories,
} from "./consolidation-candidates.ts";
import {
	consolidationCursor,
	countPending,
	messageCursor,
	resetConsolidationState,
	saveConsolidationState,
	settledDelta,
} from "./consolidation-cursor.ts";
import {
	consolidationBatchKey,
	isPhaticMessage,
	nextConsolidationRunAt,
	parseConsolidationOutputDetailed,
	sanitizeConsolidationOutput,
	type ConsolidationMessage,
} from "./consolidation-parser.ts";
import {
	deterministicWarmState,
	mergeWarmState,
	renderConsolidationPrompt,
} from "./consolidation-state.ts";
import { heuristicCandidates } from "./extraction-heuristics.ts";
import {
	buildIdentityIndex,
	identityValues,
	personCardResolver,
	promptMemoryRefs,
} from "./identity-anchoring.ts";
import { loadWarmState } from "./recall-engine.ts";
import {
	createPluginTask,
	loadSession,
	recordAudit,
	resolveSessionInput,
} from "./session-ownership.ts";
import { errorMessage, nowIso } from "./tokenizer-scoring.ts";
import {
	CONSOLIDATION_RETRY_BASE_MS,
	CONSOLIDATION_TIMEOUT_MS,
	MEMORY_PLUGIN_ID,
	MEMORY_TASK_PERMISSIONS,
	type ConsolidatedMemoryInput,
	type ConsolidationCursor,
	type MemoryCompactInput,
	type MemoryCompactOutput,
	type MemoryConsolidationResult,
	type MemoryRuntimeContext,
	type WarmStateSession,
} from "./types.ts";
import { writeWarmState } from "./warm-state-store.ts";

export { resetConsolidationState };

async function scheduleConsolidationTask(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	runAtMs: number,
): Promise<void> {
	if (ctx.tasks === undefined) return;
	const [pending] = await ctx.tasks.list(
		MEMORY_PLUGIN_ID,
		{ conversationId, kind: "memory.consolidate", limit: 1, status: "pending" },
		MEMORY_TASK_PERMISSIONS,
	);
	if (pending !== undefined) {
		if (pending.nextRunAtMs !== runAtMs) {
			await ctx.tasks.update(
				MEMORY_PLUGIN_ID,
				pending.id,
				{ nextRunAtMs: runAtMs },
				MEMORY_TASK_PERMISSIONS,
			);
		}
		return;
	}
	await createPluginTask(ctx, {
		conversationId,
		kind: "memory.consolidate",
		maxAttempts: 1,
		nextRunAtMs: runAtMs,
		payload: { conversationId },
	});
}

async function noteActivity(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	policy: ConversationPolicy,
): Promise<void> {
	const cursor = await consolidationCursor(ctx, conversationId);
	const pending = await countPending(ctx, conversationId, cursor);
	if (pending === 0) return;
	const nowDate = ctx.now();
	const pendingSince = cursor.pendingSince ?? nowIso(nowDate);
	await saveConsolidationState(ctx, conversationId, { pendingMessages: pending, pendingSince });
	const pendingSinceMs = Date.parse(pendingSince);
	await scheduleConsolidationTask(
		ctx,
		conversationId,
		nextConsolidationRunAt({
			nowMs: nowDate.getTime(),
			pendingMessages: pending,
			pendingSinceMs: Number.isFinite(pendingSinceMs) ? pendingSinceMs : nowDate.getTime(),
			policy: policy.memoryConsolidation,
		}),
	);
}

export async function noteConversationActivity(
	ctx: MemoryRuntimeContext,
	input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
	},
): Promise<void> {
	try {
		const session = await resolveSessionInput(ctx, input);
		if (session === undefined || ctx.policyService === undefined) return;
		if (session.kind === "workspace" || session.kind === "goal") return;
		const policy = await ctx.policyService.effectivePolicy(session.id);
		if (policy.memoryEnabled === false || policy.memoryCompactionEnabled === false) return;
		const previous = ctx.noting.get(session.id) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(() => noteActivity(ctx, session.id, policy));
		ctx.noting.set(session.id, next);
		try {
			await next;
		} finally {
			if (ctx.noting.get(session.id) === next) ctx.noting.delete(session.id);
		}
	} catch (error) {
		ctx.logger.warn("memory consolidation scheduling failed", {
			error: errorMessage(error),
		});
	}
}

async function completeConsolidationPrompt(
	ctx: MemoryRuntimeContext,
	prompt: string,
	modelId: string | undefined,
): Promise<string | undefined> {
	const complete = ctx.complete;
	if (complete === undefined) return undefined;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`consolidation model timed out after ${CONSOLIDATION_TIMEOUT_MS}ms`));
		}, CONSOLIDATION_TIMEOUT_MS);
		timer.unref?.();
	});
	try {
		return await Promise.race([complete(prompt, modelId, controller.signal), timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function recordConsolidationFailure(
	ctx: MemoryRuntimeContext,
	input: {
		readonly batchKey: string;
		readonly config: ConversationPolicy["memoryConsolidation"];
		readonly conversationId: string;
		readonly cursor: ConsolidationCursor;
		readonly delta: readonly ConsolidationMessage[];
		readonly error: string;
		readonly policy: ConversationPolicy;
		readonly session: WarmStateSession;
		readonly through: ConsolidationMessage;
	},
): Promise<MemoryConsolidationResult> {
	const prior = input.cursor.failedBatchKey === input.batchKey ? input.cursor.failureCount : 0;
	const failures = prior + 1;
	const now = ctx.now();
	if (failures >= input.config.maxFailures) {
		const previous = (await loadWarmState(ctx, input.conversationId))?.state;
		const identityIndex = await buildIdentityIndex(
			ctx,
			input.delta,
			identityValues(undefined, previous),
		);
		const fallbackState = deterministicWarmState({
			canonicalizePersonKey: personCardResolver(identityIndex),
			delta: input.delta,
			policy: input.config,
			previous,
		});
		const fallbackCandidates = heuristicCandidates(
			input.delta.map((message) => ({
				contentText: message.text,
				direction: message.direction,
				id: message.id,
			})),
			now,
			ctx.timeZone,
		).candidates.map((candidate) => ({ ...candidate, operation: "ADD" as const }));
		await writeWarmState(ctx, input.session, fallbackState, {
			delta: input.delta,
			model: "deterministic-fallback",
			through: input.through,
		});
		await writeConsolidatedMemories(ctx, input.session, input.policy, fallbackCandidates, {
			delta: input.delta,
			extractor: "heuristic",
			identityIndex,
			model: "deterministic-fallback",
			previous,
			state: fallbackState,
		});
		await saveConsolidationState(ctx, input.conversationId, {
			droppedBatches: input.cursor.droppedBatches + 1,
			failedBatchKey: null,
			failureCount: 0,
			lastError: input.error.slice(0, 500),
			lastRunAt: nowIso(now),
			pendingMessages: 0,
			pendingSince: null,
			watermarkMessageId: input.through.id,
			watermarkOccurredAt: input.through.occurredAt,
		});
		await recordAudit(
			ctx,
			"memory.consolidate.drop",
			{
				id: input.conversationId,
				kind: "consolidation",
				scope: "conversation",
				status: "rejected",
			},
			"failed",
			input.error.slice(0, 200),
		);
		ctx.logger.warn("memory consolidation batch dropped after repeated failures", {
			conversationId: input.conversationId,
			error: input.error,
			failures,
		});
		const remaining = await countPending(ctx, input.conversationId, {
			watermarkMessageId: input.through.id,
			watermarkOccurredAt: input.through.occurredAt,
		});
		await saveConsolidationState(ctx, input.conversationId, {
			pendingMessages: remaining,
			pendingSince: remaining > 0 ? nowIso(now) : null,
		});
		if (remaining > 0) {
			await scheduleConsolidationTask(
				ctx,
				input.conversationId,
				nextConsolidationRunAt({
					nowMs: now.getTime(),
					pendingMessages: remaining,
					pendingSinceMs: now.getTime(),
					policy: input.config,
				}),
			);
		}
		return { reason: "max-failures", status: "dropped" };
	}
	await saveConsolidationState(ctx, input.conversationId, {
		failedBatchKey: input.batchKey,
		failureCount: failures,
		lastError: input.error.slice(0, 500),
		lastRunAt: nowIso(now),
	});
	await scheduleConsolidationTask(
		ctx,
		input.conversationId,
		now.getTime() + CONSOLIDATION_RETRY_BASE_MS * 2 ** (failures - 1),
	);
	ctx.logger.warn("memory consolidation failed; retry scheduled", {
		conversationId: input.conversationId,
		error: input.error.slice(0, 200),
		failures,
	});
	return { reason: input.error, status: "failed" };
}

export async function consolidateConversation(
	ctx: MemoryRuntimeContext,
	conversationId: string,
	options: { readonly throughMessageId?: string } = {},
): Promise<MemoryConsolidationResult> {
	const startedAt = performance.now();
	const session = await loadSession(ctx, conversationId);
	if (session === undefined || ctx.policyService === undefined) {
		return { reason: "no-session", status: "skipped" };
	}
	if (session.kind === "workspace") return { reason: "workspace", status: "skipped" };
	if (session.kind === "goal") return { reason: "goal", status: "skipped" };
	const policy = await ctx.policyService.effectivePolicy(session.id);
	if (policy.memoryEnabled === false || policy.memoryCompactionEnabled === false) {
		return { reason: "disabled", status: "skipped" };
	}
	if (ctx.consolidating.has(session.id)) return { reason: "busy", status: "skipped" };
	ctx.consolidating.add(session.id);
	try {
		const config = policy.memoryConsolidation;
		const cursor = await consolidationCursor(ctx, session.id);
		const throughLimit =
			options.throughMessageId === undefined
				? undefined
				: await messageCursor(ctx, session.id, options.throughMessageId);
		if (options.throughMessageId !== undefined && throughLimit === undefined) {
			return { reason: "through-missing", status: "skipped" };
		}
		const delta = await settledDelta(
			ctx,
			session.id,
			cursor,
			config.maxBatchMessages,
			throughLimit,
		);
		const through = delta.at(-1);
		const batchKey = consolidationBatchKey(delta);
		if (through === undefined || batchKey === undefined) {
			await saveConsolidationState(ctx, session.id, { pendingMessages: 0, pendingSince: null });
			return { reason: "empty", status: "skipped" };
		}
		const nowDate = ctx.now();
		const now = nowIso(nowDate);
		const previous = (await loadWarmState(ctx, session.id))?.state;
		const promptMemories = await promptMemoryRefs(ctx, session.id, delta, now);
		const substantive = delta.some(
			(message) => message.direction === "inbound" && !isPhaticMessage(message.text),
		);
		const useModel =
			substantive &&
			ctx.complete !== undefined &&
			(policy.memoryExtractModel !== undefined || ctx.llmEnabled());
		let state: WarmStatePayload;
		let candidates: ConsolidatedMemoryInput[];
		let model = "deterministic";
		let identityIndex = new Map<string, string>();
		let resolvedCommitments: readonly WarmStateCommitment[] = [];
		if (useModel && ctx.complete !== undefined) {
			const modelId = policy.memoryExtractModel ?? (await ctx.defaultModelId?.());
			let output: MemoryConsolidationOutput | undefined;
			let failure = "malformed consolidation output";
			try {
				const persona = await ctx.policyService.personaForSession({
					chatKind: session.kind,
					chatObjectId: session.chatObjectId,
					conversationId: session.id,
				});
				const prompt = renderConsolidationPrompt({
					chatKind: session.kind,
					delta,
					existingMemories: promptMemories.existing,
					instructions: (await ctx.extractionPrompt?.()) ?? DEFAULT_PROMPTS["memory-extraction"],
					nowIso: now,
					openTodos: promptMemories.openTodos,
					...(persona?.name === undefined ? {} : { personaName: persona.name }),
					policy: config,
					previous,
					...(ctx.timeZone === undefined ? {} : { timeZone: ctx.timeZone }),
				});
				const text = await completeConsolidationPrompt(ctx, prompt, modelId);
				if (text === undefined) {
					failure = "empty consolidation model response";
				} else {
					const parseResult = parseConsolidationOutputDetailed(text);
					if (parseResult.ok) {
						output = sanitizeConsolidationOutput(parseResult.data);
					} else {
						failure = parseResult.error;
						ctx.logger.warn("failed to parse memory consolidation output", {
							conversationId: session.id,
							error: parseResult.error,
						});
					}
				}
			} catch (error) {
				failure = errorMessage(error);
			}
			if (output === undefined) {
				return await recordConsolidationFailure(ctx, {
					batchKey,
					config,
					conversationId: session.id,
					cursor,
					delta,
					error: failure,
					policy,
					session,
					through,
				});
			}
			identityIndex = await buildIdentityIndex(ctx, delta, identityValues(output, previous));
			state = mergeWarmState({
				canonicalizePersonKey: personCardResolver(identityIndex),
				next: output.state,
				nowIso: now,
				policy: config,
				previous,
			});
			resolvedCommitments = output.state.commitments;
			candidates = output.memories.map((memory) => ({
				confidence: memory.confidence,
				...(memory.content === undefined ? {} : { content: memory.content }),
				...(memory.expiresAt === undefined ? {} : { expiresAt: memory.expiresAt }),
				importance: memory.importance,
				kind: memory.kind,
				operation: memory.operation,
				...(memory.subject === undefined ? {} : { subject: memory.subject }),
				summary: memory.summary,
				...(memory.targetKey === undefined ? {} : { targetKey: memory.targetKey }),
				...(memory.targetMemoryId === undefined ? {} : { targetMemoryId: memory.targetMemoryId }),
			}));
			model = modelId ?? "default";
		} else {
			identityIndex = await buildIdentityIndex(ctx, delta, identityValues(undefined, previous));
			state = deterministicWarmState({
				canonicalizePersonKey: personCardResolver(identityIndex),
				delta,
				policy: config,
				previous,
			});
			candidates = heuristicCandidates(
				delta.map((message) => ({
					contentText: message.text,
					direction: message.direction,
					id: message.id,
				})),
				nowDate,
				ctx.timeZone,
			).candidates.map((candidate) => ({ ...candidate, operation: "ADD" as const }));
		}
		const warm = await writeWarmState(ctx, session, state, { delta, model, through });
		const written = await writeConsolidatedMemories(ctx, session, policy, candidates, {
			delta,
			extractor: model === "deterministic" ? "heuristic" : "llm",
			identityIndex,
			model,
			previous,
			state,
		});
		await closeResolvedCommitmentTodos(
			ctx,
			session,
			previous,
			resolvedCommitments,
			identityIndex,
			now,
		);
		const remaining = await countPending(ctx, session.id, {
			watermarkMessageId: through.id,
			watermarkOccurredAt: through.occurredAt,
		});
		await saveConsolidationState(ctx, session.id, {
			failedBatchKey: null,
			failureCount: 0,
			lastError: null,
			lastRunAt: now,
			pendingMessages: remaining,
			pendingSince: remaining > 0 ? now : null,
			watermarkMessageId: through.id,
			watermarkOccurredAt: through.occurredAt,
		});
		if (remaining > 0) {
			await scheduleConsolidationTask(
				ctx,
				session.id,
				nextConsolidationRunAt({
					nowMs: nowDate.getTime(),
					pendingMessages: remaining,
					pendingSinceMs: nowDate.getTime(),
					policy: config,
				}),
			);
		}
		ctx.logger.debug("memory consolidation completed", {
			conversationId: session.id,
			durationMs: Math.round(performance.now() - startedAt),
			messageCount: delta.length,
			model,
			remaining,
			written,
		});
		return {
			memoryId: warm.id,
			messageCount: delta.length,
			status: "consolidated",
			written,
		};
	} finally {
		ctx.consolidating.delete(session.id);
	}
}

export async function compactSession(
	ctx: MemoryRuntimeContext,
	input: MemoryCompactInput,
): Promise<MemoryCompactOutput> {
	const session = await loadSession(ctx, input.conversationId);
	if (session === undefined) throw new Error("Conversation not found");
	if (session.kind === "workspace" || session.kind === "goal") {
		return { created: false, memory: undefined };
	}
	const result = await consolidateConversation(
		ctx,
		session.id,
		input.throughMessageId === undefined ? {} : { throughMessageId: input.throughMessageId },
	);
	const warm = await loadWarmState(ctx, session.id);
	return { created: result.status === "consolidated", memory: warm?.memory };
}

export async function handleConsolidationTask(
	ctx: MemoryRuntimeContext,
	task: PluginTask,
): Promise<{ outcome?: unknown }> {
	const conversationId =
		task.conversationId ??
		(typeof task.payload === "object" && task.payload !== null
			? (task.payload as { conversationId?: unknown }).conversationId
			: undefined);
	if (typeof conversationId !== "string") return { outcome: { skipped: "no-conversation" } };
	return { outcome: await consolidateConversation(ctx, conversationId) };
}
