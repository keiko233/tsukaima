import { and, desc, eq, ne } from "drizzle-orm";
import type { ConversationPolicy, MemoryStatus } from "@tsukaima/contracts";
import { messages } from "@tsukaima/db";
import { DEFAULT_PROMPTS } from "../prompt-defaults.ts";
import { isMetaPersonaNoise } from "./consolidation-parser.ts";
import { createMemory } from "./crud-repository.ts";
import { loadSession, recordAudit } from "./session-ownership.ts";
import { canonicalTextStem, errorMessage, inferExpiry, snippet } from "./tokenizer-scoring.ts";
import {
	EXTRACTION_MESSAGE_LIMIT,
	MEMORY_EXTRACTION_PROMPT_VERSION,
	type ExtractionCandidate,
	type MemoryRuntimeContext,
	type MessageRow,
} from "./types.ts";

export function heuristicCandidates(
	rows: readonly {
		readonly contentText: string | null;
		readonly direction: string;
		readonly id: string;
	}[],
	now: Date,
	timeZone?: string,
): { candidates: ExtractionCandidate[]; messageIds: string[] } {
	const candidates: ExtractionCandidate[] = [];
	const messageIds = rows.map((row) => row.id);
	const seen = new Set<string>();
	for (const row of rows) {
		if (row.direction !== "inbound") continue;
		const content = row.contentText?.trim();
		if (content === undefined || content.length === 0) continue;
		for (const sentence of content.split(/[\n.!?。！？]+/u)) {
			const line = sentence.trim();
			if (line.length < 3) continue;
			const push = (candidate: ExtractionCandidate) => {
				const key = canonicalTextStem(`${candidate.kind}:${candidate.summary}`);
				if (key.length === 0 || seen.has(key)) return;
				seen.add(key);
				candidates.push(candidate);
			};
			const likesMatch = /^(?:i\s+)?(?:really\s+)?(?:like|love|prefer|enjoy)\s+(.+)/iu.exec(line);
			if (likesMatch?.[1] !== undefined) {
				push({
					confidence: 0.72,
					content: line,
					importance: 0.6,
					kind: "preference",
					summary: `Prefers ${snippet(likesMatch[1])}`,
				});
				continue;
			}
			const dislike = /^i\s+(?:don't|do not|dislike|hate)\s+(?:like\s+)?(.+)/iu.exec(line);
			if (dislike?.[1] !== undefined) {
				push({
					confidence: 0.72,
					content: line,
					importance: 0.6,
					kind: "preference",
					summary: `Dislikes ${snippet(dislike[1])}`,
				});
				continue;
			}
			const named = /^(?:my name is|call me)\s+(.+)/iu.exec(line);
			if (named?.[1] !== undefined) {
				push({
					confidence: 0.8,
					content: line,
					importance: 0.75,
					kind: "person",
					summary: `Is called ${snippet(named[1])}`,
				});
				continue;
			}
			const remember = /^(?:remember(?: that)?|note that)\s+(.+)/iu.exec(line);
			if (remember?.[1] !== undefined) {
				push({
					confidence: 0.68,
					content: line,
					importance: 0.65,
					kind: "fact",
					summary: snippet(remember[1]),
				});
				continue;
			}
			const todo = /^(?:todo|task)\s*[:-]\s*(.+)/iu.exec(line);
			if (todo?.[1] !== undefined) {
				const expiresAt = inferExpiry(line, now, "todo", timeZone);
				push({
					confidence: 0.75,
					content: line,
					...(expiresAt === undefined ? {} : { expiresAt }),
					importance: 0.65,
					kind: "todo",
					summary: `Todo: ${snippet(todo[1])}`,
				});
				continue;
			}
			const need = /^(?:i\s+need to|i\s+have to|remind me to)\s+(.+)/iu.exec(line);
			if (need?.[1] !== undefined) {
				const expiresAt = inferExpiry(line, now, "todo", timeZone);
				push({
					confidence: 0.66,
					content: line,
					...(expiresAt === undefined ? {} : { expiresAt }),
					importance: 0.6,
					kind: "todo",
					summary: `Todo: ${snippet(need[1])}`,
				});
				continue;
			}
			const chineseLike = /^我(?:很)?(?:喜欢|爱|偏好)(.+)/u.exec(line);
			if (chineseLike?.[1] !== undefined) {
				push({
					confidence: 0.72,
					content: line,
					importance: 0.6,
					kind: "preference",
					summary: `喜欢 ${snippet(chineseLike[1])}`,
				});
				continue;
			}
			const chineseRemember = /^记住[：:\s]*(.+)/u.exec(line);
			if (chineseRemember?.[1] !== undefined) {
				push({
					confidence: 0.7,
					content: line,
					importance: 0.65,
					kind: "fact",
					summary: snippet(chineseRemember[1]),
				});
				continue;
			}
			const chineseTodo = /^(?:待办|任务)[：:\s]*(.+)/u.exec(line);
			if (chineseTodo?.[1] !== undefined) {
				const expiresAt = inferExpiry(line, now, "todo", timeZone);
				push({
					confidence: 0.72,
					content: line,
					...(expiresAt === undefined ? {} : { expiresAt }),
					importance: 0.65,
					kind: "todo",
					summary: `待办：${snippet(chineseTodo[1])}`,
				});
			}
		}
	}
	return { candidates, messageIds };
}

function llmCandidateSchema(value: unknown): ExtractionCandidate | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (
		typeof record.summary !== "string" ||
		record.summary.trim().length === 0 ||
		typeof record.kind !== "string" ||
		record.kind.trim().length === 0
	) {
		return undefined;
	}
	const confidence =
		typeof record.confidence === "number" && record.confidence >= 0 && record.confidence <= 1
			? record.confidence
			: 0.6;
	const importance =
		typeof record.importance === "number" && record.importance >= 0 && record.importance <= 1
			? record.importance
			: 0.5;
	const expiresAt =
		typeof record.expiresAt === "string" && Number.isFinite(Date.parse(record.expiresAt))
			? new Date(record.expiresAt).toISOString()
			: undefined;
	const content = typeof record.content === "string" ? record.content : record.summary;
	return {
		confidence,
		content,
		...(expiresAt === undefined ? {} : { expiresAt }),
		importance,
		kind: record.kind.trim().toLowerCase(),
		summary: snippet(record.summary, 1_000),
	};
}

function parseLlmCandidates(text: string): ExtractionCandidate[] | undefined {
	const trimmed = text.trim();
	const start = trimmed.indexOf("[");
	const end = trimmed.lastIndexOf("]");
	if (start === -1 || end <= start) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
		if (!Array.isArray(parsed)) return undefined;
		const candidates = parsed
			.map(llmCandidateSchema)
			.filter((candidate): candidate is ExtractionCandidate => candidate !== undefined);
		return parsed.length > 0 && candidates.length === 0 ? undefined : candidates;
	} catch {
		return undefined;
	}
}

async function llmExtract(
	ctx: MemoryRuntimeContext,
	policy: ConversationPolicy,
	rows: readonly MessageRow[],
): Promise<ExtractionCandidate[] | undefined> {
	if (ctx.complete === undefined) return undefined;
	const transcript = rows
		.filter((row) => row.contentText !== null)
		.map((row) => `${row.direction}: ${snippet(row.contentText ?? "", 500)}`)
		.join("\n");
	const prompt = [
		(await ctx.extractionPrompt?.()) ?? DEFAULT_PROMPTS["memory-extraction"],
		"Keep only durable information supported by the conversation. Omit speculation, transient banter, and claims inferred solely from assistant replies. Memory stays in this conversation.",
		"Return ONLY a JSON array. Each item has: kind (fact|summary|setting|person|preference|style|glossary|todo|event|relationship|observation), summary (short), content, confidence (0..1), importance (0..1), optional expiresAt ISO date.",
		`Prompt version: ${policy.memoryExtractionPromptVersion}.`,
		"Conversation:",
		transcript,
	].join("\n");
	const text = await ctx.complete(prompt, policy.memoryExtractModel);
	if (text === undefined) return undefined;
	return parseLlmCandidates(text);
}

export async function extractForConversation(
	ctx: MemoryRuntimeContext,
	conversationId: string,
): Promise<{ candidates: number; written: number }> {
	const startedAt = performance.now();
	const database = ctx.db();
	const session = await loadSession(ctx, conversationId);
	if (session === undefined || ctx.policyService === undefined) {
		return { candidates: 0, written: 0 };
	}
	if (session.kind === "workspace" || session.kind === "goal") {
		return { candidates: 0, written: 0 };
	}
	const policy = await ctx.policyService.effectivePolicy(session.id);
	if (policy.memoryEnabled === false) return { candidates: 0, written: 0 };
	const rows = await database
		.select()
		.from(messages)
		.where(and(eq(messages.conversationId, session.id), ne(messages.kind, "tool")))
		.orderBy(desc(messages.occurredAt), desc(messages.id))
		.limit(EXTRACTION_MESSAGE_LIMIT);
	const chronological = rows.toReversed();
	if (chronological.length === 0) return { candidates: 0, written: 0 };
	let candidates: ExtractionCandidate[] | undefined;
	let extractor: "heuristic" | "llm" = "heuristic";
	let extractionModel = "deterministic";
	const useLlm =
		ctx.complete !== undefined && (policy.memoryExtractModel !== undefined || ctx.llmEnabled());
	if (useLlm) {
		try {
			const llm = await llmExtract(ctx, policy, chronological);
			if (llm !== undefined) {
				candidates = llm;
				extractor = "llm";
				extractionModel = policy.memoryExtractModel ?? "default";
			}
		} catch (error) {
			ctx.logger.warn("memory llm extraction failed; using heuristic fallback", {
				error: errorMessage(error),
			});
		}
	}
	if (candidates === undefined) {
		const heuristic = heuristicCandidates(chronological, ctx.now(), ctx.timeZone);
		candidates = heuristic.candidates;
	}
	const reviewRequired =
		policy.memoryReviewRequired || (session.kind === "group" && !policy.sharedMemoryWriteEnabled);
	let written = 0;
	for (const candidate of candidates) {
		if (written >= policy.memoryMaxWritesPerActivity) break;
		if (candidate.confidence < policy.memoryMinConfidence) continue;
		if (isMetaPersonaNoise(candidate.summary, candidate.content)) continue;
		const status: MemoryStatus = reviewRequired ? "pending" : "active";
		const messageIds = chronological.map((row) => row.id);
		const source = chronological.at(-1);
		const result = await createMemory(ctx, {
			confidence: candidate.confidence,
			content: candidate.content,
			conversationId: session.id,
			createdBy: "task",
			...(candidate.expiresAt === undefined ? {} : { expiresAt: candidate.expiresAt }),
			evidence: {
				extractor,
				messageIds,
				range: { endMessageId: messageIds.at(-1), startMessageId: messageIds[0] },
				sourceMessageId: source?.id,
			},
			extractionModel,
			extractionPromptVersion:
				extractor === "heuristic"
					? MEMORY_EXTRACTION_PROMPT_VERSION
					: policy.memoryExtractionPromptVersion,
			importance: candidate.importance,
			kind: candidate.kind,
			scope: "conversation",
			sourceConversationId: session.id,
			...(source === undefined ? {} : { sourceMessageId: source.id }),
			status,
			summary: candidate.summary,
			visibility: "private",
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
	ctx.logger.debug("memory extraction completed", {
		candidates: candidates.length,
		conversationId: session.id,
		durationMs: Math.round(performance.now() - startedAt),
		extractor,
		messageCount: chronological.length,
		written,
	});
	return { candidates: candidates.length, written };
}
