import { createHash } from "node:crypto";
import type { ModelMessage } from "@tanstack/ai";
import { estimateModelMessageTokens } from "./chat-host-helpers.ts";
import {
	DEFAULT_SUPERSESSION_GRACE_ROUNDS,
	analyzeToolSupersession,
	isArchivedToolOutputStub,
	isFailedToolPayload,
} from "./tool-supersession.ts";

export const DEFAULT_MICROCOMPACT_THRESHOLD_CHARS = 1_200;
export const DEFAULT_SUPERSEDED_MIN_CHARS = 320;
export const DEFAULT_KEEP_RECENT_TOOL_TURNS = 2;
export const DEFAULT_KEEP_RECENT_MESSAGES = 6;
export const MAX_CONSECUTIVE_COMPACTION_FAILURES = 3;

export interface EpisodeArchiveItem {
	readonly contentText: string;
	readonly occurredAt?: string | undefined;
	readonly roleSummary: string;
	readonly seq: number;
	readonly toolName?: string | null | undefined;
}

export interface ArchivedEpisodePointer {
	readonly episodeId: string;
	readonly seq: number;
}

/**
 * Narrow structural port linking `@tsukaima/core` 3-tier harness compaction to the L2 SQLite
 * episode archive (`memory_episodes`) without coupling `@tsukaima/core` to server services.
 */
export interface EpisodeStorePort {
	archiveEntries(input: {
		readonly conversationId: string;
		readonly entries: readonly EpisodeArchiveItem[];
		readonly harnessLogId?: string | undefined;
		readonly surface?: "chat" | "goal" | undefined;
	}): Promise<readonly ArchivedEpisodePointer[]>;
}

export interface MicrocompactOptions {
	readonly enableSupersession?: boolean | undefined;
	readonly episodePointersByIndex?: ReadonlyMap<number, ArchivedEpisodePointer> | undefined;
	readonly graceToolRounds?: number | undefined;
	readonly keepRecentMessages?: number | undefined;
	readonly keepRecentToolTurns?: number | undefined;
	readonly protectActiveErrors?: boolean | undefined;
	readonly supersededMinChars?: number | undefined;
	readonly thresholdChars?: number | undefined;
}

export interface MicrocompactResult {
	readonly changed: boolean;
	readonly compactedCount: number;
	readonly estimatedTokensAfter: number;
	readonly estimatedTokensBefore: number;
	readonly messages: ModelMessage[];
	readonly protectedErrorCount: number;
	readonly savedChars: number;
	readonly supersededCount: number;
}

function shortSha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function serializeMessagePayload(content: ModelMessage["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const chunks: string[] = [];
	for (const part of content) {
		if (part.type === "text") {
			chunks.push(part.content);
		} else {
			chunks.push(JSON.stringify(part));
		}
	}
	return chunks.join("\n");
}

function buildToolNameByCallId(messages: readonly ModelMessage[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const msg of messages) {
		if (msg.role === "assistant" && Array.isArray(msg.toolCalls)) {
			for (const tc of msg.toolCalls) {
				if (tc.id && tc.function?.name) map.set(tc.id, tc.function.name);
			}
		}
	}
	return map;
}

function sanitizeStubToken(raw: string, fallback: string): string {
	const cleaned = raw.replace(/[^\w.:/-]+/gu, "_");
	return cleaned.length > 0 ? cleaned : fallback;
}

function buildPointerStub(input: {
	readonly charCount: number;
	readonly episodeRef: string;
	readonly hash: string;
	readonly supersededBySeq?: number | null | undefined;
	readonly toolName: string;
}): string {
	const safeToolName = sanitizeStubToken(input.toolName, "tool_result");
	const safeEpisodeRef = sanitizeStubToken(input.episodeRef, "seq:0");
	const supersededNote =
		input.supersededBySeq !== undefined && input.supersededBySeq !== null
			? `, superseded by seq:${input.supersededBySeq}`
			: "";
	return `[Archived tool output (${safeToolName}, ${input.charCount} chars, sha256:${input.hash}${supersededNote}) -> episode:${safeEpisodeRef}. Call episode_read or episode_search if exact raw lines are needed.]`;
}

/**
 * Stage A: Persist active messages to L2 `memory_episodes` prior to microcompaction or summary
 * eviction so zero raw ground truth is ever lost.
 */
export async function archiveMessagesToEpisodes(input: {
	readonly conversationId: string;
	readonly episodeStore: EpisodeStorePort | undefined;
	readonly harnessLogId?: string | undefined;
	readonly messages: readonly ModelMessage[];
	readonly surface?: "chat" | "goal" | undefined;
}): Promise<Map<number, ArchivedEpisodePointer>> {
	const map = new Map<number, ArchivedEpisodePointer>();
	if (input.episodeStore === undefined || input.messages.length === 0) {
		return map;
	}
	const entries: EpisodeArchiveItem[] = [];
	const seqToIndex = new Map<number, number>();
	const toolNameByCallId = buildToolNameByCallId(input.messages);
	for (const [idx, msg] of input.messages.entries()) {
		const text = serializeMessagePayload(msg.content).trim();
		if (text.length === 0) continue;
		const toolName =
			msg.role === "tool"
				? ((msg.toolCallId === undefined ? undefined : toolNameByCallId.get(msg.toolCallId)) ??
					"tool_result")
				: null;
		const seq = idx + 1;
		seqToIndex.set(seq, idx);
		entries.push({
			contentText: text,
			roleSummary: toolName !== null ? `tool:${toolName}` : msg.role,
			seq,
			toolName,
		});
	}
	if (entries.length === 0) return map;
	const archived = await input.episodeStore.archiveEntries({
		conversationId: input.conversationId,
		entries,
		...(input.harnessLogId === undefined ? {} : { harnessLogId: input.harnessLogId }),
		...(input.surface === undefined ? {} : { surface: input.surface }),
	});
	for (const item of archived) {
		const idx = seqToIndex.get(item.seq);
		if (idx !== undefined) {
			map.set(idx, item);
		}
	}
	return map;
}

/**
 * Stage B: Zero-LLM deterministic microcompaction. Collapses bulky tool results (`> 1,200` chars)
 * and matured superseded tool outputs outside the protected tail window into compact L2 episode
 * pointers while keeping message roles, `toolCallId` pairings, and active error outputs intact.
 */
export function microcompactToolPayloads(
	messages: readonly ModelMessage[],
	options: MicrocompactOptions = {},
): MicrocompactResult {
	const thresholdChars = Math.max(
		256,
		Math.trunc(options.thresholdChars ?? DEFAULT_MICROCOMPACT_THRESHOLD_CHARS),
	);
	const supersededMinChars = Math.max(
		128,
		Math.trunc(options.supersededMinChars ?? DEFAULT_SUPERSEDED_MIN_CHARS),
	);
	const keepRecentMessages = Math.max(
		1,
		Math.trunc(options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES),
	);
	const keepRecentToolTurns = Math.max(
		0,
		Math.trunc(options.keepRecentToolTurns ?? DEFAULT_KEEP_RECENT_TOOL_TURNS),
	);
	const enableSupersession = options.enableSupersession ?? true;
	const protectActiveErrors = options.protectActiveErrors ?? true;
	const graceToolRounds = options.graceToolRounds ?? DEFAULT_SUPERSESSION_GRACE_ROUNDS;

	const estimatedTokensBefore = messages.reduce(
		(sum, msg) => sum + estimateModelMessageTokens(msg),
		0,
	);
	if (messages.length <= keepRecentMessages) {
		return {
			changed: false,
			compactedCount: 0,
			estimatedTokensAfter: estimatedTokensBefore,
			estimatedTokensBefore,
			messages: [...messages],
			protectedErrorCount: 0,
			savedChars: 0,
			supersededCount: 0,
		};
	}

	const protectedIndices = new Set<number>();
	for (let i = Math.max(0, messages.length - keepRecentMessages); i < messages.length; i += 1) {
		protectedIndices.add(i);
	}
	let toolTurnsSeen = 0;
	for (let i = messages.length - 1; i >= 0 && toolTurnsSeen < keepRecentToolTurns; i -= 1) {
		if (messages[i]?.role === "tool") {
			protectedIndices.add(i);
			toolTurnsSeen += 1;
		}
	}

	const supersession = enableSupersession
		? analyzeToolSupersession(messages, { graceToolRounds })
		: undefined;
	const toolNameByCallId = buildToolNameByCallId(messages);

	let compactedCount = 0;
	let protectedErrorCount = 0;
	let savedChars = 0;
	let supersededCount = 0;
	const nextMessages: ModelMessage[] = messages.map((msg, idx) => {
		if (protectedIndices.has(idx) || msg.role !== "tool") {
			return msg;
		}
		const serialized = serializeMessagePayload(msg.content);
		if (isArchivedToolOutputStub(serialized)) {
			return msg;
		}
		const entry = supersession?.byMessageIndex.get(idx);
		const isFailed = entry?.isFailed ?? isFailedToolPayload(serialized);
		if (
			protectActiveErrors &&
			isFailed &&
			(entry === undefined || entry.supersededByIndex === null)
		) {
			protectedErrorCount += 1;
			return msg;
		}

		const isMaturedSuperseded =
			enableSupersession &&
			entry !== undefined &&
			entry.supersededByIndex !== null &&
			!entry.withinGraceWindow;
		const shouldCompactForSupersession =
			isMaturedSuperseded && serialized.length >= supersededMinChars;
		const shouldCompactForSize = serialized.length > thresholdChars;
		if (!shouldCompactForSupersession && !shouldCompactForSize) {
			return msg;
		}

		const pointer = options.episodePointersByIndex?.get(idx);
		const episodeRef = pointer !== undefined ? pointer.episodeId : `seq:${idx + 1}`;
		const toolName =
			(msg.toolCallId === undefined ? undefined : toolNameByCallId.get(msg.toolCallId)) ??
			"tool_result";
		const stub = buildPointerStub({
			charCount: serialized.length,
			episodeRef,
			hash: shortSha256(serialized),
			supersededBySeq: isMaturedSuperseded ? entry.supersededBySeq : null,
			toolName,
		});
		if (stub.length >= serialized.length) return msg;
		compactedCount += 1;
		if (isMaturedSuperseded) {
			supersededCount += 1;
		}
		savedChars += serialized.length - stub.length;
		return {
			...msg,
			content: stub,
		};
	});

	const estimatedTokensAfter =
		compactedCount === 0
			? estimatedTokensBefore
			: nextMessages.reduce((sum, msg) => sum + estimateModelMessageTokens(msg), 0);

	return {
		changed: compactedCount > 0,
		compactedCount,
		estimatedTokensAfter,
		estimatedTokensBefore,
		messages: nextMessages,
		protectedErrorCount,
		savedChars,
		supersededCount,
	};
}

/**
 * Stage C circuit breaker preventing infinite per-turn LLM summarization retries when an upstream
 * summarization endpoint consistently times out or errors (`MAX_CONSECUTIVE_COMPACTION_FAILURES = 3`).
 */
export class CompactionCircuitBreaker {
	readonly #failures = new Map<string, number>();
	readonly #maxFailures: number;

	constructor(maxFailures: number = MAX_CONSECUTIVE_COMPACTION_FAILURES) {
		this.#maxFailures = Math.max(1, Math.trunc(maxFailures));
	}

	static key(threadId: string, epoch = 0): string {
		return `${threadId}::${epoch}`;
	}

	failureCount(threadId: string, epoch = 0): number {
		return this.#failures.get(CompactionCircuitBreaker.key(threadId, epoch)) ?? 0;
	}

	isOpen(threadId: string, epoch = 0): boolean {
		return this.failureCount(threadId, epoch) >= this.#maxFailures;
	}

	recordFailure(threadId: string, epoch = 0): number {
		const k = CompactionCircuitBreaker.key(threadId, epoch);
		const next = (this.#failures.get(k) ?? 0) + 1;
		this.#failures.set(k, next);
		return next;
	}

	recordSuccess(threadId: string, epoch = 0): void {
		this.#failures.delete(CompactionCircuitBreaker.key(threadId, epoch));
	}

	reset(threadId: string): void {
		const prefix = `${threadId}::`;
		for (const k of this.#failures.keys()) {
			if (k.startsWith(prefix)) this.#failures.delete(k);
		}
	}
}
