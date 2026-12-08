import { createHash, randomUUID } from "node:crypto";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	lte,
	ne,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type {
	ConversationPolicy,
	MemoryConsolidationOutput,
	MemoryScope,
	MemoryStatus,
	WarmStateAnswer,
	WarmStateCommitment,
	WarmStatePayload,
} from "@tsukaima/contracts";
import {
	chatSnapshots,
	conversations,
	conversationMembers,
	identities,
	memories,
	memoryConsolidationState,
	messages,
	users,
	userAliases,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry, PluginPermission, PluginTask } from "@tsukaima/sdk";
import { previewText, type Logger } from "../logging.ts";
import { isRecord } from "../records.ts";
import type { ConversationPolicyService } from "./conversation-policy.ts";
import {
	consolidationBatchKey,
	deterministicWarmState,
	isMetaPersonaNoise,
	isNamePseudoKey,
	isPhaticMessage,
	MEMORY_CONSOLIDATION_PROMPT_VERSION,
	mergeWarmState,
	nextConsolidationRunAt,
	parseConsolidationOutputDetailed,
	parseWarmState,
	renderConsolidationPrompt,
	renderWarmStateLines,
	sanitizeConsolidationOutput,
	WARM_STATE_EVIDENCE_KEY,
	type CanonicalPersonKeyResolver,
	type ConsolidationMessage,
	type ConsolidationPromptMemory,
} from "./memory-consolidation.ts";
import type { PluginTaskService } from "./plugin-task-service.ts";
import { isValidTimeZone, localParts, zonedTimeToUtc } from "./schedule-time.ts";

export const MEMORY_PLUGIN_ID = "memory";
export const MEMORY_SERVICE_BINDING = "tsukaima.memory.service";
export const MEMORY_EXTRACTION_PROMPT_VERSION = "memory-extract-v1";
import { DEFAULT_PROMPTS } from "./prompt-defaults.ts";

/** @deprecated Pre-Batch-5 regex compaction version; consolidation uses its own version. */
export const MEMORY_COMPACTION_PROMPT_VERSION = "memory-compact-v1";

/** First retry delay of a failed consolidation batch; doubles per failure. */
const CONSOLIDATION_RETRY_BASE_MS = 30_000;
/** Hard ceiling for one consolidation model call, independent of provider behavior. */
const CONSOLIDATION_TIMEOUT_MS = 90_000;
const QA_RECALL_LIMIT = 2;
/**
 * Tuned on synthetic English and CJK recurring-question pairs: questions that share a subject
 * and intent land around 0.4-0.8, while unrelated small talk stays below it.
 */
const QA_MATCH_THRESHOLD = 0.35;
const EXTRACTION_MESSAGE_LIMIT = 30;
const CANDIDATE_LIMIT = 120;
const KEYWORD_CANDIDATES_PER_TOKEN = 30;
const MAX_QUERY_TOKENS = 24;
/** Memory kinds that carry an always-on behavioral directive rather than a topic-bound fact. */
export const BEHAVIORAL_DIRECTIVE_KINDS = ["style", "preference", "persona"] as const;
/**
 * Recall blend. Lexical evidence leads, stored vectors add semantic signal, and prior
 * importance/recency only break ties: prompt rendering must not be dominated by old rows.
 */
const RECALL_WEIGHTS = {
	importance: 0.1,
	lexical: 0.5,
	recency: 0.05,
	vector: 0.35,
} as const;
/** Strongest lexical hits whose stored embeddings form the local recall centroid. */
const LOCAL_VECTOR_SEEDS = 3;
const EMBED_BATCH_SIZE = 32;
const EMBED_BACKFILL_DELAY_MS = 5_000;
const EMBED_RETRY_BASE_MS = 30_000;
const EMBED_RETRY_MAX_MS = 15 * 60_000;
const EMBED_PROMPT_MEMORY_LIMIT = 40;
const EMBED_PROMPT_TODO_LIMIT = 20;
/** Unreviewed `pending` memories are noise after two weeks even without an explicit TTL. */
const DEFAULT_STALE_PENDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
/** Active `todo` memories are intentionally longer-lived, but not permanent. */
const DEFAULT_STALE_TODO_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
/** Hard cap so one hygiene pass never scans or writes an unbounded candidate set. */
const HYGIENE_BATCH_LIMIT = 200;
const LOW_CONFIDENCE_THRESHOLD = 0.5;
const MEMORY_TASK_PERMISSIONS: readonly PluginPermission[] = [
	"tasks.create",
	"tasks.get",
	"tasks.list",
	"tasks.cancel",
	"tasks.watch",
];

type MemoryRow = typeof memories.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

export type MemoryRecord = MemoryRow;

export interface MemoryCreateInput {
	/**
	 * Explicit caller opt-in to re-activate a `revoked`/`rejected` row matched by `dedupeKey`.
	 * Ignored when `createdBy === "task"` so background consolidation never silently resurrects
	 * forgotten or rejected memories.
	 */
	readonly allowRevive?: boolean | undefined;
	readonly confidence?: number | undefined;
	readonly content?: string | undefined;
	readonly conversationId?: string | undefined;
	readonly createdBy?: "agent" | "user" | "migration" | "system" | "task" | undefined;
	readonly dedupeKey?: string | undefined;
	readonly evidence?: Record<string, unknown> | undefined;
	readonly evidenceJson?: string | undefined;
	readonly expiresAt?: string | undefined;
	readonly extractionModel?: string | undefined;
	readonly extractionPromptVersion?: string | undefined;
	readonly importance?: number | undefined;
	readonly kind: string;
	readonly pinned?: boolean | undefined;
	readonly projectId?: string | undefined;
	readonly scope: MemoryScope;
	readonly sourceActivityId?: string | undefined;
	readonly sourceConversationId?: string | undefined;
	readonly sourceEntryId?: string | undefined;
	readonly sourceMessageId?: string | undefined;
	readonly status?: MemoryStatus | undefined;
	readonly subjectUserId?: string | undefined;
	readonly summary: string;
	readonly supersedes?: readonly string[] | undefined;
	readonly visibility?: string | undefined;
}

export interface MemoryUpdateInput {
	readonly confidence?: number | undefined;
	readonly content?: string | undefined;
	readonly dedupeKey?: string | null | undefined;
	readonly expiresAt?: string | null | undefined;
	readonly id: string;
	readonly importance?: number | undefined;
	readonly kind?: string | undefined;
	readonly pinned?: boolean | undefined;
	readonly status?: MemoryStatus | undefined;
	readonly summary?: string | undefined;
	readonly supersedes?: readonly string[] | undefined;
	readonly visibility?: string | undefined;
}

export interface MemoryListFilters {
	readonly conversationId?: string | undefined;
	readonly kind?: string | undefined;
	readonly limit?: number | undefined;
	readonly offset?: number | undefined;
	readonly query?: string | undefined;
	readonly scope?: MemoryScope | undefined;
	readonly status?: MemoryStatus | undefined;
	readonly subjectUserId?: string | undefined;
}

export interface MemoryRecallInput {
	readonly conversationId?: string | undefined;
	readonly limit?: number | undefined;
	readonly query?: string | undefined;
	readonly scopeFilter?: SQL | undefined;
}

export interface MemoryStaleExpiryOptions {
	readonly limit?: number | undefined;
	readonly pendingMaxAgeMs?: number | undefined;
	readonly todoMaxAgeMs?: number | undefined;
}

export type MemoryHygieneReason =
	| "cross_conversation_duplicate"
	| "low_confidence"
	| "stale_pending"
	| "stale_todo";

export interface MemoryHygieneCandidate {
	readonly memory: MemoryRow;
	readonly reasons: readonly MemoryHygieneReason[];
}

export interface MemoryHygieneCandidateOptions {
	readonly limit?: number | undefined;
	readonly pendingMaxAgeMs?: number | undefined;
	readonly todoMaxAgeMs?: number | undefined;
}

export interface RankedMemory {
	readonly lexical: number;
	readonly memory: MemoryRow;
	readonly recency: number;
	readonly score: number;
	readonly vector: number;
}

export interface MemoryCompactInput {
	readonly conversationId: string;
	readonly throughMessageId?: string | undefined;
}

export interface MemoryCompactOutput {
	readonly created: boolean;
	readonly memory: MemoryRow | undefined;
}

export type MemoryConsolidationResult =
	| {
			readonly status: "consolidated";
			readonly memoryId: string;
			readonly messageCount: number;
			readonly written: number;
	  }
	| {
			readonly status: "skipped" | "failed" | "dropped";
			readonly reason: string;
	  };

interface ConsolidationCursor {
	readonly droppedBatches: number;
	readonly failedBatchKey: string | null;
	readonly failureCount: number;
	readonly pendingSince: string | null;
	readonly watermarkMessageId: string | null;
	readonly watermarkOccurredAt: string | null;
}

/** Durable memory proposed by a consolidation pass (model or deterministic fallback). */
interface ConsolidatedMemoryInput {
	readonly confidence: number;
	readonly content?: string;
	readonly expiresAt?: string;
	readonly importance: number;
	readonly kind: string;
	readonly operation: "ADD" | "UPDATE" | "RESOLVE" | "DELETE";
	readonly subject?: string;
	readonly summary: string;
	readonly targetKey?: string;
	readonly targetMemoryId?: string;
}

export type MemoryEmbeddingResult =
	| {
			readonly modelId?: string;
			readonly status: "ok";
			readonly vectors: readonly (readonly number[])[];
	  }
	| {
			readonly reason: string;
			readonly status: "error" | "unavailable";
	  };

export interface MemoryEmbedPendingResult {
	readonly embedded: number;
	readonly lastError?: string;
	readonly modelId?: string;
	readonly pending: number;
	readonly status: "error" | "ok" | "unavailable";
}

export interface MemoryEmbeddingStatus {
	readonly embeddingModelId?: string;
	readonly lastError: string | null;
	readonly lastErrorAt: string | null;
	readonly lastSuccessAt: string | null;
	/** Active, non-revoked rows missing a vector for the current embedding model. */
	readonly pendingRows: number;
}

/** Conversation fields needed to anchor a canonical warm-state row. */
export interface WarmStateSession {
	readonly chatObjectId: string | null;
	readonly id: string;
	readonly kind: string;
	readonly snapshotIsolated?: boolean;
}

/**
 * Canonical warm-state dedupe key. Ordinary chat sessions share one row per `chatObjectId`;
 * workspace sessions and sessions isolated by an applied snapshot keep a per-session row.
 */
export function warmDedupeKey(session: WarmStateSession): string {
	if (
		session.kind === "workspace" ||
		session.snapshotIsolated === true ||
		session.chatObjectId === null ||
		session.chatObjectId.length === 0
	) {
		return `warm:session:${session.id}`;
	}
	return `warm:chat:${session.chatObjectId}`;
}

export interface MemoryServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void>;
	readonly complete?: (
		prompt: string,
		modelId?: string,
		signal?: AbortSignal,
	) => Promise<string | undefined>;
	/**
	 * Default consolidation model id (runtime `memoryModelId`), separate from the chat persona
	 * model. `ConversationPolicy.memoryExtractModel` overrides it per conversation.
	 */
	readonly defaultModelId?: () => Promise<string | undefined>;
	readonly extractionPrompt?: () => Promise<string>;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly embed?: (texts: readonly string[]) => Promise<MemoryEmbeddingResult | undefined>;
	/** Model the embedding provider currently uses; rows embedded with another model are refreshed. */
	readonly embeddingModelId?: () => Promise<string | undefined>;
	readonly id?: () => string;
	readonly llmEnabled?: () => boolean;
	readonly logger: Logger;
	readonly now?: () => Date;
	readonly policyService?: ConversationPolicyService;
	readonly tasks?: PluginTaskService;
	/** IANA zone used for prompt timestamps and relative expiry inference. */
	readonly timeZone?: string | undefined;
}

interface ExtractionCandidate {
	readonly confidence: number;
	readonly content: string;
	readonly expiresAt?: string;
	readonly importance: number;
	readonly kind: string;
	readonly summary: string;
}

const STOPWORDS = new Set([
	"about",
	"after",
	"again",
	"also",
	"and",
	"are",
	"because",
	"been",
	"but",
	"can",
	"could",
	"for",
	"from",
	"have",
	"just",
	"like",
	"not",
	"that",
	"the",
	"their",
	"them",
	"then",
	"there",
	"these",
	"they",
	"this",
	"was",
	"were",
	"what",
	"when",
	"will",
	"with",
	"would",
	"you",
	"your",
]);

const CJK_STOPWORDS = new Set([
	"一个",
	"一种",
	"一下",
	"一点",
	"一直",
	"也是",
	"以及",
	"以后",
	"以前",
	"但是",
	"或者",
	"所以",
	"因为",
	"如果",
	"虽然",
	"不过",
	"而且",
	"然后",
	"其实",
	"已经",
	"现在",
	"时候",
	"自己",
	"大家",
	"他们",
	"她们",
	"它们",
	"我们",
	"你们",
	"我的",
	"你的",
	"他的",
	"她的",
	"它的",
	"谁的",
	"啥的",
	"的是",
	"了的",
	"的了",
	"好的",
	"真的",
	"是的",
	"有的",
	"别的",
	"那个",
	"这个",
	"哪个",
	"这么",
	"那么",
	"怎么",
	"什么",
	"为什么",
	"可以",
	"可以吗",
	"能不能",
	"要不要",
	"不是",
	"没有",
	"不会",
	"不能",
	"不要",
	"就是",
	"还是",
	"都是",
	"就会",
	"也就",
	"有点",
	"觉得",
	"知道",
	"好像",
	"正在",
	"这样",
	"那样",
	"只是",
	"应该",
	"可能",
	"的话",
	"到底",
	"关于",
	"对于",
	"好吗",
	"行吧",
	"嗯嗯",
	"哈哈",
	"呵呵",
]);

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_PARTICLES = /^[的了呢吗啊吧呀嘛哦嗯]$/u;

function isCjkStopwordToken(token: string): boolean {
	if (CJK_STOPWORDS.has(token)) return true;
	return (
		token.length === 2 && CJK_PARTICLES.test(token[0] ?? "") && CJK_PARTICLES.test(token[1] ?? "")
	);
}

function cjkBigrams(raw: string): string[] {
	const grams: string[] = [];
	const push = (index: number) => {
		const gram = raw.slice(index, index + 2);
		if (!isCjkStopwordToken(gram)) grams.push(gram);
	};
	if (raw.length <= 6) {
		for (let index = 0; index + 2 <= raw.length; index += 1) push(index);
		return grams;
	}
	// Walk outside-in so long unpunctuated CJK runs preserve tail predicates/nouns as well as heads.
	let left = 0;
	let right = raw.length - 2;
	while (left <= right) {
		push(right);
		if (left < right) push(left);
		left += 1;
		right -= 1;
	}
	return grams;
}

function nowIso(date: Date): string {
	return date.toISOString();
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function hygieneBatchLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(HYGIENE_BATCH_LIMIT, Math.floor(limit ?? HYGIENE_BATCH_LIMIT)));
}

function combine(conditions: readonly (SQL | undefined)[]): SQL {
	const filtered = conditions.filter((condition): condition is SQL => condition !== undefined);
	if (filtered.length === 0) return sql`1 = 1`;
	return and(...filtered) ?? sql`1 = 1`;
}

/** Deterministic dedupe key: normalized scope + subject + kind + canonical fact stem. */
export function computeMemoryDedupeKey(input: {
	readonly conversationId?: string | null | undefined;
	readonly kind: string;
	readonly projectId?: string | null | undefined;
	readonly scope: string;
	readonly subjectUserId?: string | null | undefined;
	readonly text: string;
}): string {
	const stem = canonicalTextStem(input.text);
	const subject = input.subjectUserId ?? input.conversationId ?? input.projectId ?? "";
	return createHash("sha256")
		.update([input.scope, subject, input.kind.toLowerCase(), stem].join("|"), "utf8")
		.digest("hex")
		.slice(0, 40);
}

export function canonicalTextStem(text: string): string {
	const tokens = text
		.toLowerCase()
		.normalize("NFKC")
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/u)
		.filter((token) => token.length > 1 && !STOPWORDS.has(token) && !/^\p{P}+$/u.test(token));
	return tokens.slice(0, 16).join(" ");
}

export function extractMemoryTokens(text: string, limit = MAX_QUERY_TOKENS): string[] {
	const buckets: string[][] = [];
	for (const raw of text
		.toLowerCase()
		.normalize("NFKC")
		.split(/[^\p{L}\p{N}]+/u)) {
		if (raw.length < 2 || STOPWORDS.has(raw) || isCjkStopwordToken(raw)) continue;
		if (CJK.test(raw)) {
			const bucket: string[] = [];
			if (raw.length <= 12) bucket.push(raw);
			if (raw.length >= 3) bucket.push(...cjkBigrams(raw));
			if (bucket.length > 0) buckets.push(bucket);
		} else {
			buckets.push([raw.slice(0, 32)]);
		}
	}
	const tokens = new Set<string>();
	const maxBucketLength = buckets.reduce((max, bucket) => Math.max(max, bucket.length), 0);
	for (let offset = 0; offset < maxBucketLength && tokens.size < limit; offset += 1) {
		for (const bucket of buckets) {
			const token = bucket[offset];
			if (token === undefined) continue;
			tokens.add(token);
			if (tokens.size >= limit) break;
		}
	}
	return [...tokens].slice(0, limit);
}

function polarity(text: string): "negative" | "positive" {
	return /\b(?:not|never|no|dislike|dislikes|hate|hates|don't|doesn't|dont|讨厌|不喜欢|别)\b/iu.test(
		text,
	)
		? "negative"
		: "positive";
}

function textOverlap(left: string, right: string): number {
	const leftTokens = new Set(extractMemoryTokens(left, 32));
	const rightTokens = new Set(extractMemoryTokens(right, 32));
	if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
	let shared = 0;
	for (const token of leftTokens) if (rightTokens.has(token)) shared += 1;
	return shared / Math.max(leftTokens.size, rightTokens.size);
}

/** Interrogative stems carry the intent of a recurring question even when the wording shifts. */
const QUESTION_STEMS =
	/(?:when|where|who|what|which|how|why|time|date|几点|什么时候|哪天|哪里|谁|什么|怎么|为什么|多少)/gu;

/**
 * Similarity for QA consistency. Token overlap handles reordered English phrasing, while a
 * character-bigram containment check keeps short CJK questions comparable without a model.
 */
function shortBigrams(text: string): Set<string> {
	const stripped = text.replace(/[^\p{L}\p{N}\p{Script=Han}]+/gu, "");
	if (stripped.length < 2) return new Set(stripped.length === 1 ? [stripped] : []);
	return new Set(
		Array.from({ length: stripped.length - 1 }, (_, index) => stripped.slice(index, index + 2)),
	);
}

function questionOverlap(left: string, right: string): number {
	const tokenOverlap = textOverlap(left, right);
	const normalizedLeft = left.toLowerCase().normalize("NFKC");
	const normalizedRight = right.toLowerCase().normalize("NFKC");
	const leftBigrams = shortBigrams(normalizedLeft);
	const rightBigrams = shortBigrams(normalizedRight);
	let bigramOverlap = 0;
	if (leftBigrams.size > 0 && rightBigrams.size > 0) {
		let shared = 0;
		for (const bigram of leftBigrams) if (rightBigrams.has(bigram)) shared += 1;
		bigramOverlap = shared / Math.max(leftBigrams.size, rightBigrams.size);
	}
	const leftHasQuestionStem = QUESTION_STEMS.test(normalizedLeft);
	QUESTION_STEMS.lastIndex = 0;
	const rightHasQuestionStem = QUESTION_STEMS.test(normalizedRight);
	QUESTION_STEMS.lastIndex = 0;
	const stemBoost = leftHasQuestionStem && rightHasQuestionStem ? 0.1 : 0;
	return Math.min(1, Math.max(tokenOverlap, bigramOverlap) + stemBoost);
}

function parseEvidence(value: string | null): Record<string, unknown> {
	if (value === null || value.trim().length === 0) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function mergeEvidence(
	existing: string | null,
	next: Record<string, unknown> | undefined,
	now: string,
): string | null {
	if (next === undefined) return existing;
	const previous = parseEvidence(existing);
	const occurrences =
		typeof previous.occurrences === "number" ? Math.max(1, previous.occurrences) : 1;
	return JSON.stringify({
		...previous,
		...next,
		mergedAt: now,
		occurrences: occurrences + 1,
	});
}

function snippet(text: string, limit = 160): string {
	return text.replace(/\s+/gu, " ").trim().slice(0, limit);
}

function consolidationPromptMemory(row: MemoryRow): ConsolidationPromptMemory {
	return {
		dedupeKey: row.dedupeKey,
		id: row.id,
		kind: row.kind,
		scope: row.scope,
		subjectUserId: row.subjectUserId,
		summary: row.summary,
	};
}

/** Canonical comparison key for person-card keys and display names. */
function memoryPersonKey(value: string): string {
	return value.trim().toLowerCase().normalize("NFKC");
}

function cosine(left: readonly number[], right: readonly number[]): number {
	const length = Math.min(left.length, right.length);
	if (length === 0) return 0;
	let dot = 0;
	let leftMagnitude = 0;
	let rightMagnitude = 0;
	for (let index = 0; index < length; index += 1) {
		const l = left[index] ?? 0;
		const r = right[index] ?? 0;
		dot += l * r;
		leftMagnitude += l * l;
		rightMagnitude += r * r;
	}
	if (leftMagnitude === 0 || rightMagnitude === 0) return 0;
	return dot / Math.sqrt(leftMagnitude * rightMagnitude);
}

function recencyScore(updatedAt: string, now: Date): number {
	const timestamp = Date.parse(updatedAt);
	if (!Number.isFinite(timestamp)) return 0;
	const ageDays = Math.max(0, (now.getTime() - timestamp) / 86_400_000);
	return 1 / (1 + ageDays / 30);
}

function lexicalScore(
	memory: Pick<MemoryRow, "content" | "summary">,
	tokens: readonly string[],
): number {
	if (tokens.length === 0) return 0;
	const haystack = `${memory.summary}\n${memory.content}`.toLowerCase();
	let hits = 0;
	for (const token of tokens) if (haystack.includes(token)) hits += 1;
	if (hits === 0) return 0;
	// Any keyword match should strongly outrank unrelated pinned/high-importance memories.
	return Math.min(1, 0.55 + 0.45 * (hits / Math.max(1, Math.min(tokens.length, 6))));
}

function pinnedValue(value: boolean | undefined): number {
	return value === true ? 1 : 0;
}

function hashText(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function parseDate(value: string): string | undefined {
	const timestamp = Date.parse(value);
	if (!Number.isFinite(timestamp)) return undefined;
	return new Date(timestamp).toISOString();
}

function localEndOfDay(atMs: number, timeZone: string, dayOffset = 0): string {
	const parts = localParts(atMs, timeZone);
	const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset));
	const endMs =
		zonedTimeToUtc(
			{
				day: shifted.getUTCDate(),
				month: shifted.getUTCMonth() + 1,
				year: shifted.getUTCFullYear(),
			},
			{ hour: 23, minute: 59 },
			timeZone,
		) + 59_000;
	return new Date(endMs).toISOString();
}

/**
 * Relative expiry inference anchored to the configured chat time zone. The UTC fallback keeps
 * deterministic tests and unconfigured embedders working, but real chats run in local wall time.
 */
export function inferExpiry(
	text: string,
	now: Date,
	kind: string,
	timeZone?: string,
): string | undefined {
	const zone = timeZone !== undefined && isValidTimeZone(timeZone) ? timeZone : "UTC";
	const iso = /\b(\d{4}-\d{2}-\d{2})\b/u.exec(text);
	if (iso?.[1] !== undefined) {
		const [year, month, day] = iso[1].split("-").map(Number);
		if (year === undefined || month === undefined || day === undefined) return undefined;
		const endMs = zonedTimeToUtc({ day, month, year }, { hour: 23, minute: 59 }, zone) + 59_000;
		return new Date(endMs).toISOString();
	}
	const lower = text.toLowerCase();
	if (/后天/u.test(lower)) return localEndOfDay(now.getTime(), zone, 2);
	if (/明天|tomorrow/u.test(lower)) return localEndOfDay(now.getTime(), zone, 1);
	if (/今天|today|tonight/u.test(lower)) return localEndOfDay(now.getTime(), zone, 0);
	if (/下周|next week/u.test(lower)) return localEndOfDay(now.getTime(), zone, 7);
	if (kind === "todo" || kind === "event") return localEndOfDay(now.getTime(), zone, 7);
	return undefined;
}

function heuristicCandidates(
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

/**
 * Owns memory lifecycle, review transitions, deduplication, expiry, hybrid recall, additive
 * compaction, and background extraction. Raw memory or chat content is never logged here.
 */
export class MemoryService {
	readonly #audit: ((entry: AuditEntry) => Promise<void>) | undefined;
	readonly #complete:
		| ((prompt: string, modelId?: string, signal?: AbortSignal) => Promise<string | undefined>)
		| undefined;
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #extractionPrompt: MemoryServiceOptions["extractionPrompt"];
	readonly #embed:
		| ((texts: readonly string[]) => Promise<MemoryEmbeddingResult | undefined>)
		| undefined;
	readonly #embeddingModelId: MemoryServiceOptions["embeddingModelId"];
	readonly #id: () => string;
	readonly #llmEnabled: () => boolean;
	readonly #logger: Logger;
	readonly #now: () => Date;
	readonly #policyService: ConversationPolicyService | undefined;
	readonly #tasks: PluginTaskService | undefined;
	readonly #defaultModelId: MemoryServiceOptions["defaultModelId"];
	readonly #timeZone: string | undefined;
	readonly #consolidating = new Set<string>();
	readonly #noting = new Map<string, Promise<void>>();
	#schedulerStarted = false;
	#embeddingFailures = 0;
	#lastEmbeddingError: string | null = null;
	#lastEmbeddingErrorAt: string | null = null;
	#lastEmbeddingSuccessAt: string | null = null;

	constructor(options: MemoryServiceOptions) {
		this.#audit = options.audit;
		this.#complete = options.complete;
		this.#database = options.database;
		this.#extractionPrompt = options.extractionPrompt;
		this.#embed = options.embed;
		this.#embeddingModelId = options.embeddingModelId;
		this.#id = options.id ?? randomUUID;
		this.#llmEnabled = options.llmEnabled ?? (() => false);
		this.#logger = options.logger.child("tsukaima::server::memory");
		this.#now = options.now ?? (() => new Date());
		this.#policyService = options.policyService;
		this.#tasks = options.tasks;
		this.#defaultModelId = options.defaultModelId;
		this.#timeZone =
			options.timeZone !== undefined && isValidTimeZone(options.timeZone)
				? options.timeZone
				: undefined;
	}

	#db(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	async list(filters: MemoryListFilters = {}): Promise<MemoryRow[]> {
		const database = this.#db();
		const conditions: (SQL | undefined)[] = [];
		if (filters.status !== undefined) conditions.push(eq(memories.status, filters.status));
		if (filters.scope !== undefined) conditions.push(eq(memories.scope, filters.scope));
		if (filters.kind !== undefined) conditions.push(eq(memories.kind, filters.kind));
		if (filters.conversationId !== undefined) {
			conditions.push(eq(memories.conversationId, filters.conversationId));
		}
		if (filters.subjectUserId !== undefined) {
			conditions.push(eq(memories.subjectUserId, filters.subjectUserId));
		}
		if (filters.query !== undefined && filters.query.trim().length > 0) {
			const pattern = `%${filters.query.trim()}%`;
			conditions.push(
				or(
					like(memories.summary, pattern),
					like(memories.content, pattern),
					like(memories.dedupeKey, pattern),
				),
			);
		}
		return database
			.select()
			.from(memories)
			.where(combine(conditions))
			.orderBy(desc(memories.pinned), desc(memories.updatedAt), asc(memories.id))
			.limit(Math.max(1, filters.limit ?? 100))
			.offset(Math.max(0, filters.offset ?? 0));
	}

	async get(id: string): Promise<MemoryRow | undefined> {
		const [row] = await this.#db().select().from(memories).where(eq(memories.id, id)).limit(1);
		return row;
	}

	/** Validate a caller-supplied subject id; nicknames and aliases are not accepted here. */
	async isCanonicalUser(userId: string): Promise<boolean> {
		const [row] = await this.#db()
			.select({ id: users.id })
			.from(users)
			.where(eq(users.id, userId))
			.limit(1);
		return row !== undefined;
	}

	async isConversationParticipant(conversationId: string, userId: string): Promise<boolean> {
		const [row] = await this.#db()
			.select({ userId: conversationMembers.userId })
			.from(conversationMembers)
			.where(
				and(
					eq(conversationMembers.conversationId, conversationId),
					eq(conversationMembers.userId, userId),
				),
			)
			.limit(1);
		return row !== undefined;
	}

	/** Resolve a durable conversation id (model/tool context) to its domain session. */
	async sessionByDurableId(
		durableConversationId: string,
	): Promise<{ id: string; kind: string } | undefined> {
		const [row] = await this.#db()
			.select({ id: conversations.id, kind: conversations.kind })
			.from(conversations)
			.where(eq(conversations.durableConversationId, durableConversationId))
			.orderBy(desc(conversations.updatedAt))
			.limit(1);
		return row;
	}

	async policyForConversation(conversationId: string): Promise<ConversationPolicy | undefined> {
		return this.#policyService?.effectivePolicy(conversationId);
	}

	async create(input: MemoryCreateInput): Promise<{ memory: MemoryRow; merged: boolean }> {
		const database = this.#db();
		const nowDate = this.#now();
		const now = nowIso(nowDate);
		const id = this.#id();
		const dedupeKey =
			input.dedupeKey ??
			computeMemoryDedupeKey({
				conversationId: input.conversationId,
				kind: input.kind,
				projectId: input.projectId,
				scope: input.scope,
				subjectUserId: input.subjectUserId,
				text: input.summary,
			});
		const evidence =
			input.evidence ??
			(input.evidenceJson === undefined ? undefined : parseEvidence(input.evidenceJson));
		{
			const [existing] = await database
				.select()
				.from(memories)
				.where(eq(memories.dedupeKey, dedupeKey))
				.limit(1);
			if (existing !== undefined) {
				if (existing.status === "revoked" || existing.status === "rejected") {
					const allowRevive = input.allowRevive === true && input.createdBy !== "task";
					if (!allowRevive) {
						this.#logger.debug("memory create skipped for tombstoned dedupe key", {
							createdBy: input.createdBy ?? "agent",
							kind: existing.kind,
							memoryId: existing.id,
							scope: existing.scope,
							status: existing.status,
						});
						return { memory: existing, merged: false };
					}
				}
				const status =
					existing.status === "revoked" || existing.status === "rejected"
						? (input.status ?? "active")
						: input.status === "active"
							? "active"
							: existing.status;
				const confidence =
					input.confidence === undefined
						? existing.confidence
						: 1 - (1 - existing.confidence) * (1 - input.confidence);
				const textChanged =
					input.summary !== existing.summary ||
					(input.content !== undefined && input.content !== existing.content);
				const [updated] = await database
					.update(memories)
					.set({
						confidence,
						content: input.content ?? existing.content,
						...(textChanged ? { embeddingJson: null, embeddingModel: null } : {}),
						evidenceJson: mergeEvidence(existing.evidenceJson, evidence ?? {}, now),
						expiresAt: input.expiresAt ?? existing.expiresAt,
						importance: Math.max(existing.importance, input.importance ?? 0),
						pinned: Math.max(existing.pinned, pinnedValue(input.pinned)),
						revokedAt: null,
						status,
						summary: input.summary,
						updatedAt: now,
					})
					.where(eq(memories.id, existing.id))
					.returning();
				const memory = updated ?? existing;
				await this.#recordAudit("memory.merge", memory, "ok");
				this.#logger.debug("memory merged", {
					kind: memory.kind,
					memoryId: memory.id,
					scope: memory.scope,
					status: memory.status,
				});
				if (textChanged) void this.scheduleEmbeddingBackfill();
				return { memory, merged: true };
			}
		}
		const superseded = await this.#supersedeConflicts({
			conversationId: input.conversationId ?? null,
			excludeId: id,
			kind: input.kind,
			projectId: input.projectId ?? null,
			scope: input.scope,
			subjectUserId: input.subjectUserId ?? null,
			supersedes: input.supersedes,
			supersededBy: id,
			text: `${input.summary}\n${input.content ?? ""}`,
		});
		const [row] = await database
			.insert(memories)
			.values({
				confidence: input.confidence ?? 0.8,
				content: input.content ?? input.summary,
				conversationId: input.conversationId ?? null,
				createdAt: now,
				createdBy: input.createdBy ?? "agent",
				dedupeKey,
				...(evidence === undefined ? {} : { evidenceJson: JSON.stringify(evidence) }),
				expiresAt: input.expiresAt ?? null,
				...(input.extractionModel === undefined ? {} : { extractionModel: input.extractionModel }),
				...(input.extractionPromptVersion === undefined
					? {}
					: { extractionPromptVersion: input.extractionPromptVersion }),
				id,
				importance: input.importance ?? 0.5,
				kind: input.kind,
				pinned: pinnedValue(input.pinned),
				projectId: input.projectId ?? null,
				revokedAt: null,
				scope: input.scope,
				sourceActivityId: input.sourceActivityId ?? null,
				sourceConversationId: input.sourceConversationId ?? input.conversationId ?? null,
				sourceEntryId: input.sourceEntryId ?? null,
				sourceMessageId: input.sourceMessageId ?? null,
				status: input.status ?? "active",
				subjectUserId: input.subjectUserId ?? null,
				summary: input.summary,
				updatedAt: now,
				visibility: input.visibility ?? "private",
			})
			.returning();
		if (row === undefined) throw new Error("Memory insert did not return a row");
		await this.#recordAudit("memory.create", row, "ok");
		void this.scheduleEmbeddingBackfill();
		if (superseded.length > 0) {
			this.#logger.info("memory superseded stale rows", {
				count: superseded.length,
				memoryId: row.id,
			});
		}
		this.#logger.debug("memory created", {
			kind: row.kind,
			memoryId: row.id,
			scope: row.scope,
			status: row.status,
		});
		return { memory: row, merged: false };
	}

	async update(input: MemoryUpdateInput): Promise<MemoryRow> {
		const database = this.#db();
		const existing = await this.get(input.id);
		if (existing === undefined) throw new Error("Memory not found");
		const nowDate = this.#now();
		const now = nowIso(nowDate);
		const textChanged =
			(input.summary !== undefined && input.summary !== existing.summary) ||
			(input.content !== undefined && input.content !== existing.content);
		const dedupeKey =
			input.dedupeKey === null
				? null
				: (input.dedupeKey ??
					(textChanged
						? computeMemoryDedupeKey({
								conversationId: existing.conversationId,
								kind: input.kind ?? existing.kind,
								projectId: existing.projectId,
								scope: existing.scope,
								subjectUserId: existing.subjectUserId,
								text: input.summary ?? existing.summary,
							})
						: existing.dedupeKey));
		const summary = input.summary ?? existing.summary;
		const content = input.content ?? existing.content;
		const superseded = await this.#supersedeConflicts({
			conversationId: existing.conversationId,
			excludeId: existing.id,
			kind: input.kind ?? existing.kind,
			projectId: existing.projectId,
			scope: existing.scope,
			subjectUserId: existing.subjectUserId,
			supersedes: input.supersedes,
			supersededBy: existing.id,
			text: `${summary}\n${content}`,
		});
		const status = input.status ?? existing.status;
		const [row] = await database
			.update(memories)
			.set({
				confidence: input.confidence ?? existing.confidence,
				content,
				dedupeKey,
				...(textChanged ? { embeddingJson: null, embeddingModel: null } : {}),
				...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
				importance: input.importance ?? existing.importance,
				kind: input.kind ?? existing.kind,
				pinned: input.pinned === undefined ? existing.pinned : pinnedValue(input.pinned),
				revokedAt: status === "revoked" ? (existing.revokedAt ?? now) : null,
				status,
				summary,
				updatedAt: now,
				visibility: input.visibility ?? existing.visibility,
			})
			.where(eq(memories.id, existing.id))
			.returning();
		if (row === undefined) throw new Error("Memory update did not return a row");
		await this.#recordAudit("memory.update", row, "ok");
		if (textChanged) void this.scheduleEmbeddingBackfill();
		if (superseded.length > 0) {
			this.#logger.info("memory update superseded stale rows", {
				count: superseded.length,
				memoryId: row.id,
			});
		}
		this.#logger.debug("memory updated", {
			kind: row.kind,
			memoryId: row.id,
			scope: row.scope,
			status: row.status,
		});
		return row;
	}

	async approve(id: string): Promise<MemoryRow> {
		const existing = await this.get(id);
		if (existing === undefined) throw new Error("Memory not found");
		if (existing.status !== "pending" && existing.status !== "active") {
			throw new Error(`Only pending memories can be approved (current: ${existing.status})`);
		}
		return this.#setStatus(id, "active");
	}

	async reject(id: string): Promise<MemoryRow> {
		const existing = await this.get(id);
		if (existing === undefined) throw new Error("Memory not found");
		if (existing.status !== "pending") {
			throw new Error(`Only pending memories can be rejected (current: ${existing.status})`);
		}
		return this.#setStatus(id, "rejected");
	}

	async revoke(id: string): Promise<MemoryRow> {
		const existing = await this.get(id);
		if (existing === undefined) throw new Error("Memory not found");
		const now = nowIso(this.#now());
		const [row] = await this.#db()
			.update(memories)
			.set({ revokedAt: existing.revokedAt ?? now, status: "revoked", updatedAt: now })
			.where(eq(memories.id, id))
			.returning();
		if (row === undefined) throw new Error("Memory revoke did not return a row");
		await this.#recordAudit("memory.revoke", row, "ok");
		this.#logger.debug("memory revoked", {
			kind: row.kind,
			memoryId: row.id,
			scope: row.scope,
		});
		return row;
	}

	async pin(id: string, pinned: boolean): Promise<MemoryRow> {
		const existing = await this.get(id);
		if (existing === undefined) throw new Error("Memory not found");
		const [row] = await this.#db()
			.update(memories)
			.set({ pinned: pinnedValue(pinned), updatedAt: nowIso(this.#now()) })
			.where(eq(memories.id, id))
			.returning();
		if (row === undefined) throw new Error("Memory pin did not return a row");
		await this.#recordAudit(pinned ? "memory.pin" : "memory.unpin", row, "ok");
		return row;
	}

	async expireDue(): Promise<number> {
		const now = nowIso(this.#now());
		const rows = await this.#db()
			.update(memories)
			.set({ status: "expired", updatedAt: now })
			.where(
				and(
					inArray(memories.status, ["active", "pending"]),
					lte(memories.expiresAt, now),
					isNull(memories.revokedAt),
				),
			)
			.returning({ id: memories.id });
		if (rows.length > 0) {
			await this.#recordAudit(
				"memory.expire",
				{
					id: rows.map((row) => row.id).join(","),
					kind: "sweep",
					scope: "global",
					status: "expired",
				},
				"ok",
			);
		}
		if (rows.length > 0) this.#logger.info("expired due memories", { count: rows.length });
		return rows.length;
	}

	/**
	 * Deterministic TTL sweep for rows that never got an explicit expiry: unreviewed pending
	 * memories and long-lived open todos. Every transition stores why it happened so a later
	 * review can distinguish TTL expiry from an explicit `expiresAt`.
	 */
	async expireStalePendingAndTodos(options: MemoryStaleExpiryOptions = {}): Promise<number> {
		const pendingMaxAgeMs = Math.max(
			0,
			options.pendingMaxAgeMs ?? DEFAULT_STALE_PENDING_MAX_AGE_MS,
		);
		const todoMaxAgeMs = Math.max(0, options.todoMaxAgeMs ?? DEFAULT_STALE_TODO_MAX_AGE_MS);
		const limit = hygieneBatchLimit(options.limit);
		const database = this.#db();
		const nowDate = this.#now();
		const now = nowIso(nowDate);
		const pendingCutoff = nowIso(new Date(nowDate.getTime() - pendingMaxAgeMs));
		const todoCutoff = nowIso(new Date(nowDate.getTime() - todoMaxAgeMs));
		const rows = await database
			.select()
			.from(memories)
			.where(
				and(
					isNull(memories.expiresAt),
					isNull(memories.revokedAt),
					or(
						and(eq(memories.status, "pending"), lte(memories.createdAt, pendingCutoff)),
						and(
							eq(memories.status, "active"),
							eq(memories.kind, "todo"),
							lte(memories.createdAt, todoCutoff),
						),
					),
				),
			)
			.orderBy(asc(memories.createdAt), asc(memories.id))
			.limit(limit);
		if (rows.length === 0) return 0;
		for (const row of rows) {
			const staleKind = row.status === "pending" ? "pending" : "todo";
			const maxAgeMs = staleKind === "pending" ? pendingMaxAgeMs : todoMaxAgeMs;
			const evidence = mergeEvidence(
				row.evidenceJson,
				{
					agedAt: row.createdAt,
					maxAgeMs,
					previousStatus: row.status,
					reason: "stale_ttl",
					staleKind,
				},
				now,
			);
			await database
				.update(memories)
				.set({ evidenceJson: evidence, status: "expired", updatedAt: now })
				.where(eq(memories.id, row.id));
		}
		const pendingCount = rows.filter((row) => row.status === "pending").length;
		await this.#recordAudit(
			"memory.expire_stale",
			{
				id: rows.map((row) => row.id).join(","),
				kind: "sweep",
				scope: "global",
				status: "expired",
			},
			"ok",
			"stale_ttl",
		);
		this.#logger.info("expired stale memories", {
			count: rows.length,
			pending: pendingCount,
			todos: rows.length - pendingCount,
		});
		return rows.length;
	}

	/**
	 * Review queue for deterministic hygiene: old pending/todo rows, low-confidence memories, and
	 * same-kind near-duplicates that appear in more than one conversation. Each query is bounded,
	 * and the merged result is capped by `options.limit`.
	 */
	async hygieneAuditCandidates(
		options: MemoryHygieneCandidateOptions = {},
	): Promise<MemoryHygieneCandidate[]> {
		const limit = hygieneBatchLimit(options.limit);
		const database = this.#db();
		const nowDate = this.#now();
		const pendingCutoff = nowIso(
			new Date(
				nowDate.getTime() -
					Math.max(0, options.pendingMaxAgeMs ?? DEFAULT_STALE_PENDING_MAX_AGE_MS),
			),
		);
		const todoCutoff = nowIso(
			new Date(
				nowDate.getTime() - Math.max(0, options.todoMaxAgeMs ?? DEFAULT_STALE_TODO_MAX_AGE_MS),
			),
		);
		const reasonsById = new Map<string, { memory: MemoryRow; reasons: Set<MemoryHygieneReason> }>();
		const add = (rows: readonly MemoryRow[], reason: MemoryHygieneReason): void => {
			for (const row of rows) {
				const existing = reasonsById.get(row.id);
				if (existing === undefined) {
					reasonsById.set(row.id, { memory: row, reasons: new Set([reason]) });
				} else {
					existing.reasons.add(reason);
				}
			}
		};
		add(
			await database
				.select()
				.from(memories)
				.where(
					and(
						eq(memories.status, "pending"),
						isNull(memories.expiresAt),
						isNull(memories.revokedAt),
						lte(memories.createdAt, pendingCutoff),
					),
				)
				.orderBy(asc(memories.createdAt), asc(memories.id))
				.limit(limit),
			"stale_pending",
		);
		add(
			await database
				.select()
				.from(memories)
				.where(
					and(
						eq(memories.status, "active"),
						eq(memories.kind, "todo"),
						isNull(memories.expiresAt),
						isNull(memories.revokedAt),
						lte(memories.createdAt, todoCutoff),
					),
				)
				.orderBy(asc(memories.createdAt), asc(memories.id))
				.limit(limit),
			"stale_todo",
		);
		add(
			await database
				.select()
				.from(memories)
				.where(
					and(
						inArray(memories.status, ["active", "pending"]),
						isNull(memories.revokedAt),
						lt(memories.confidence, LOW_CONFIDENCE_THRESHOLD),
					),
				)
				.orderBy(asc(memories.confidence), desc(memories.updatedAt), asc(memories.id))
				.limit(limit),
			"low_confidence",
		);
		const duplicatePool = await database
			.select()
			.from(memories)
			.where(
				and(
					inArray(memories.status, ["active", "pending"]),
					isNull(memories.revokedAt),
					isNotNull(memories.conversationId),
				),
			)
			.orderBy(desc(memories.updatedAt), asc(memories.id))
			.limit(HYGIENE_BATCH_LIMIT * 2);
		const duplicateGroups = new Map<string, MemoryRow[]>();
		for (const row of duplicatePool) {
			const stem = canonicalTextStem(`${row.summary}\n${row.content}`);
			if (stem.length === 0) continue;
			const key = `${row.kind}\u0000${stem}`;
			const group = duplicateGroups.get(key);
			if (group === undefined) {
				duplicateGroups.set(key, [row]);
			} else {
				group.push(row);
			}
		}
		for (const group of duplicateGroups.values()) {
			const conversationIds = new Set(
				group
					.map((row) => row.conversationId)
					.filter((conversationId): conversationId is string => conversationId !== null),
			);
			if (conversationIds.size < 2) continue;
			add(group, "cross_conversation_duplicate");
		}
		return [...reasonsById.values()]
			.toSorted((left, right) => {
				if (right.reasons.size !== left.reasons.size) {
					return right.reasons.size - left.reasons.size;
				}
				if (left.memory.updatedAt !== right.memory.updatedAt) {
					return left.memory.updatedAt.localeCompare(right.memory.updatedAt);
				}
				return left.memory.id.localeCompare(right.memory.id);
			})
			.slice(0, limit)
			.map(({ memory, reasons }) => ({ memory, reasons: [...reasons].toSorted() }));
	}

	/** True while a background consolidation pass owns this conversation. */
	isConsolidating(conversationId: string): boolean {
		return this.#consolidating.has(conversationId);
	}

	/**
	 * Revoke one memory as part of a hygiene run. Evidence is merged into the existing JSON so a
	 * later operator can tell which run made the decision and why.
	 */
	async revokeForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
	}): Promise<MemoryRow> {
		const existing = await this.get(input.id);
		if (existing === undefined) throw new Error("Memory not found");
		const now = nowIso(this.#now());
		const [row] = await this.#db()
			.update(memories)
			.set({
				evidenceJson: mergeEvidence(existing.evidenceJson, input.evidence, now),
				revokedAt: existing.revokedAt ?? now,
				status: "revoked",
				updatedAt: now,
			})
			.where(eq(memories.id, input.id))
			.returning();
		if (row === undefined) throw new Error("Memory revoke did not return a row");
		await this.#recordAudit("memory.revoke", row, "ok", "hygiene_run");
		return row;
	}

	/** Expire a stale or completed todo as part of a hygiene run, retaining resolution evidence. */
	async resolveForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
	}): Promise<MemoryRow> {
		const existing = await this.get(input.id);
		if (existing === undefined) throw new Error("Memory not found");
		if (existing.kind !== "todo") {
			throw new Error("Only todo memories can be resolved by a hygiene run");
		}
		if (existing.status === "revoked" || existing.status === "rejected") {
			throw new Error(`Cannot resolve a ${existing.status} memory`);
		}
		const now = nowIso(this.#now());
		const [row] = await this.#db()
			.update(memories)
			.set({
				evidenceJson: mergeEvidence(existing.evidenceJson, input.evidence, now),
				status: "expired",
				updatedAt: now,
			})
			.where(eq(memories.id, input.id))
			.returning();
		if (row === undefined) throw new Error("Memory resolve did not return a row");
		await this.#recordAudit("memory.resolve", row, "ok", "hygiene_run");
		return row;
	}

	/** Merge a duplicate into a target memory as part of a hygiene run. */
	async supersedeForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly id: string;
		readonly targetId: string;
	}): Promise<MemoryRow> {
		const existing = await this.get(input.id);
		if (existing === undefined) throw new Error("Memory not found");
		const target = await this.get(input.targetId);
		if (target === undefined) throw new Error("Target memory not found");
		if (existing.id === target.id) throw new Error("Cannot supersede a memory with itself");
		const now = nowIso(this.#now());
		const [row] = await this.#db()
			.update(memories)
			.set({
				evidenceJson: mergeEvidence(
					existing.evidenceJson,
					{ ...input.evidence, supersededBy: target.id },
					now,
				),
				revokedAt: existing.revokedAt ?? now,
				status: "revoked",
				updatedAt: now,
			})
			.where(eq(memories.id, input.id))
			.returning();
		if (row === undefined) throw new Error("Memory supersede did not return a row");
		await this.#recordAudit("memory.supersede", row, "ok", "hygiene_run");
		return row;
	}

	/**
	 * Merge duplicates into `targetId` and revoke the redundant rows. The target keeps its
	 * canonical text; confidence/importance are coalesced upward and the evidence names the run.
	 */
	async mergeForHygiene(input: {
		readonly evidence: Record<string, unknown>;
		readonly redundantIds: readonly string[];
		readonly runId: string;
		readonly targetId: string;
	}): Promise<{ readonly mergedIds: readonly string[]; readonly target: MemoryRow }> {
		const target = await this.get(input.targetId);
		if (target === undefined) throw new Error("Target memory not found");
		const redundantIds = [
			...new Set(input.redundantIds.filter((id) => id !== input.targetId)),
		].slice(0, 200);
		if (redundantIds.length === 0) return { mergedIds: [], target };
		const database = this.#db();
		const now = nowIso(this.#now());
		const rows = await database.select().from(memories).where(inArray(memories.id, redundantIds));
		if (rows.length !== redundantIds.length)
			throw new Error("One or more redundant memories not found");
		const confidence = Math.max(target.confidence, ...rows.map((row) => row.confidence));
		const importance = Math.max(target.importance, ...rows.map((row) => row.importance));
		const pinned = Math.max(target.pinned, ...rows.map((row) => row.pinned));
		const updatedTarget = await database.transaction((tx) => {
			const [row] = tx
				.update(memories)
				.set({
					confidence,
					evidenceJson: mergeEvidence(
						target.evidenceJson,
						{
							...input.evidence,
							mergedMemoryIds: redundantIds,
						},
						now,
					),
					importance,
					pinned,
					updatedAt: now,
				})
				.where(eq(memories.id, target.id))
				.returning()
				.all();
			if (row === undefined) throw new Error("Memory merge did not return a row");
			for (const redundant of rows) {
				tx.update(memories)
					.set({
						evidenceJson: mergeEvidence(
							redundant.evidenceJson,
							{
								...input.evidence,
								hygieneRunId: input.runId,
								supersededBy: target.id,
							},
							now,
						),
						revokedAt: redundant.revokedAt ?? now,
						status: "revoked",
						updatedAt: now,
					})
					.where(eq(memories.id, redundant.id))
					.run();
			}
			return row;
		});
		for (const redundant of rows) {
			await this.#recordAudit("memory.supersede", redundant, "ok", "hygiene_run");
			await this.#recordAudit("memory.merge", redundant, "ok", "hygiene_run");
		}
		return { mergedIds: redundantIds, target: updatedTarget };
	}

	/**
	 * Hybrid recall on the prompt-render hot path: lexical + already-stored embeddings +
	 * importance/recency/pin, bounded by `limit`. It performs no network calls; embeddings are
	 * computed in the background by `memory.embed` (see {@link embedPending}).
	 */
	async recall(input: MemoryRecallInput = {}): Promise<RankedMemory[]> {
		const startedAt = performance.now();
		const database = this.#db();
		const nowDate = this.#now();
		const now = nowIso(nowDate);
		const conditions: (SQL | undefined)[] = [
			eq(memories.status, "active"),
			isNull(memories.revokedAt),
			or(isNull(memories.expiresAt), gt(memories.expiresAt, now)),
		];
		if (input.scopeFilter !== undefined) conditions.push(input.scopeFilter);
		const base = combine(conditions);
		const tokens = extractMemoryTokens(input.query ?? "");
		this.#logger.trace("memory recall started", {
			conversationId: input.conversationId,
			limit: input.limit ?? 10,
			queryPreview: previewText(input.query ?? ""),
			tokens,
		});
		const byId = new Map<string, MemoryRow>();
		for (const token of tokens) {
			const pattern = `%${token}%`;
			const rows = await database
				.select()
				.from(memories)
				.where(
					combine([base, or(like(memories.summary, pattern), like(memories.content, pattern))]),
				)
				.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
				.limit(KEYWORD_CANDIDATES_PER_TOKEN);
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
		const vectors = this.#localVectorScores(candidates, lexicalById);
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
		this.#logger.debug("memory recall completed", {
			candidateCount: candidates.length,
			conversationId: input.conversationId,
			durationMs: Math.round(performance.now() - startedAt),
			returnedCount: selected.length,
			tokenCount: tokens.length,
			usedEmbeddings: vectors.size > 0,
		});
		return selected;
	}

	/**
	 * Admin "compact now": run one consolidation pass immediately (bypassing the idle debounce)
	 * and return the conversation's merged warm-state row. `messages` rows are read only.
	 */
	async compactSession(input: MemoryCompactInput): Promise<MemoryCompactOutput> {
		const session = await this.#session(input.conversationId);
		if (session === undefined) throw new Error("Conversation not found");
		// Coding sessions are isolated from the chat memory graph in both directions.
		if (session.kind === "workspace") return { created: false, memory: undefined };
		const result = await this.consolidateConversation(
			session.id,
			input.throughMessageId === undefined ? {} : { throughMessageId: input.throughMessageId },
		);
		const warm = await this.warmState(session.id);
		return { created: result.status === "consolidated", memory: warm?.memory };
	}

	/**
	 * Active chat sessions under the same `chatObjectId`, so daily session rotation preserves
	 * `conversation`-scoped memories, warm state, and Q&A consistency. Workspace sessions and
	 * snapshot-restored sessions stay bounded to a single `conversationId`.
	 */
	async chatSessionIds(conversationId: string): Promise<string[]> {
		const database = this.#db();
		const [current] = await database
			.select({
				chatObjectId: conversations.chatObjectId,
				id: conversations.id,
				kind: conversations.kind,
			})
			.from(conversations)
			.where(eq(conversations.id, conversationId))
			.limit(1);
		if (current === undefined || current.kind === "workspace" || current.chatObjectId === null) {
			return [conversationId];
		}
		const [applied] = await database
			.select({ id: chatSnapshots.id })
			.from(chatSnapshots)
			.where(and(eq(chatSnapshots.conversationId, current.id), eq(chatSnapshots.status, "applied")))
			.limit(1);
		if (applied !== undefined) return [current.id];
		const siblings = await database
			.select({ id: conversations.id })
			.from(conversations)
			.where(
				and(
					eq(conversations.chatObjectId, current.chatObjectId),
					ne(conversations.kind, "workspace"),
					eq(conversations.status, "active"),
				),
			)
			.orderBy(desc(conversations.updatedAt));
		const ids = new Set<string>([current.id]);
		for (const row of siblings) ids.add(row.id);
		return [...ids];
	}

	async ownsConversationMemory(
		sessionId: string,
		memory: { readonly conversationId: string | null; readonly scope: string },
	): Promise<boolean> {
		if (memory.conversationId === null) return true;
		if (memory.conversationId === sessionId) return true;
		if (memory.scope === "workspace" || memory.scope === "project") return false;
		const sessionIds = await this.chatSessionIds(sessionId);
		return sessionIds.includes(memory.conversationId);
	}

	/** Warm summary/state row for a single session (ignoring sibling daily sessions). */
	async #sessionWarmState(conversationId: string): Promise<
		| {
				readonly evidence: Record<string, unknown>;
				readonly memory: MemoryRow;
				readonly state: WarmStatePayload | undefined;
		  }
		| undefined
	> {
		const [row] = await this.#db()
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

	/** Whether an applied chat snapshot isolates this session from its daily siblings. */
	async #snapshotIsolated(conversationId: string): Promise<boolean> {
		const [row] = await this.#db()
			.select({ id: chatSnapshots.id })
			.from(chatSnapshots)
			.where(
				and(eq(chatSnapshots.conversationId, conversationId), eq(chatSnapshots.status, "applied")),
			)
			.limit(1);
		return row !== undefined;
	}

	/** Canonical dedupe key for this session, including applied-snapshot isolation. */
	async #warmKeyForSession(session: WarmStateSession): Promise<string> {
		return warmDedupeKey({
			...session,
			snapshotIsolated: await this.#snapshotIsolated(session.id),
		});
	}

	/** Warm summary/state row for prompt injection: latest active `summary` memory across this chat. */
	async warmState(conversationId: string): Promise<
		| {
				readonly evidence: Record<string, unknown>;
				readonly memory: MemoryRow;
				/** Structured merged state; `undefined` for pre-Batch-5 regex rows. */
				readonly state: WarmStatePayload | undefined;
		  }
		| undefined
	> {
		const session = await this.#session(conversationId);
		if (session !== undefined) {
			const key = await this.#warmKeyForSession(session);
			const [canonical] = await this.#db()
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
		// Upgrade fallback: pre-canonical rows were keyed `warm:<conversationId>` and kept one row
		// per daily session, so the newest active sibling summary still seeds the next pass.
		const sessionIds = await this.chatSessionIds(conversationId);
		const rows = await this.#db()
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

	/**
	 * QA consistency recall: earlier answers to questions similar to `query`, taken from the
	 * merged warm state. Local and synchronous with the turn; no model or network call.
	 */
	async recallAnsweredQuestions(
		conversationId: string,
		query: string,
		limit = QA_RECALL_LIMIT,
	): Promise<WarmStateAnswer[]> {
		if (query.trim().length === 0) return [];
		const warm = await this.warmState(conversationId);
		const answers = warm?.state?.answers ?? [];
		return answers
			.map((answer) => ({ answer, overlap: questionOverlap(answer.question, query) }))
			.filter((entry) => entry.overlap >= QA_MATCH_THRESHOLD)
			.toSorted((left, right) => {
				if (right.overlap !== left.overlap) return right.overlap - left.overlap;
				const leftAt =
					left.answer.answeredAt === undefined ? 0 : Date.parse(left.answer.answeredAt);
				const rightAt =
					right.answer.answeredAt === undefined ? 0 : Date.parse(right.answer.answeredAt);
				return (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
			})
			.slice(0, Math.max(0, limit))
			.map((entry) => entry.answer);
	}

	async recordSearch(
		conversationId: string | undefined,
		query: string,
		limit = 10,
		filters?: { readonly kind?: string | undefined; readonly scope?: MemoryScope | undefined },
	) {
		const sessionIds =
			conversationId === undefined ? undefined : await this.chatSessionIds(conversationId);
		const scopeCondition =
			sessionIds === undefined
				? undefined
				: or(
						eq(memories.scope, "global"),
						and(
							eq(memories.scope, "persona"),
							or(inArray(memories.conversationId, sessionIds), isNull(memories.conversationId)),
						),
						and(eq(memories.scope, "conversation"), inArray(memories.conversationId, sessionIds)),
					);
		const extraConditions: (SQL | undefined)[] = [scopeCondition];
		if (filters?.kind !== undefined) extraConditions.push(eq(memories.kind, filters.kind));
		if (filters?.scope !== undefined) extraConditions.push(eq(memories.scope, filters.scope));
		const scopeFilter = combine(extraConditions);
		return this.recall({
			...(conversationId === undefined ? {} : { conversationId }),
			limit,
			query,
			scopeFilter,
		});
	}

	/**
	 * Always-on behavioral directives for one conversation: active `global` (and `persona`)
	 * style/preference/persona rows that must shape every turn regardless of the current
	 * message. Query-ranked recall cannot find them when the turn topic is unrelated (a
	 * "多发表情包" rule has no lexical overlap with "中午吃什么"), so they are loaded
	 * unconditionally and bounded here.
	 *
	 * `scopeFilter` is the caller's already policy-gated scope predicate, so a conversation
	 * with `sharedMemoryEnabled === false` never sees a shared row.
	 */
	async behavioralDirectives(
		input: {
			readonly limit?: number | undefined;
			readonly scopeFilter?: SQL | undefined;
		} = {},
	): Promise<MemoryRow[]> {
		const database = this.#db();
		const now = nowIso(this.#now());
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

	/**
	 * Single post-turn trigger for background memory work. Cheap and idempotent: it counts the
	 * unconsolidated messages and (re)schedules one idle-debounced `memory.consolidate` task per
	 * conversation. It never calls a model, so firing it from several lifecycle events (reply
	 * delivered, activity window closed) still yields at most one consolidation run per window.
	 */
	async noteConversationActivity(input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
	}): Promise<void> {
		try {
			const session = await this.#resolveSessionInput(input);
			if (session === undefined || this.#policyService === undefined) return;
			if (session.kind === "workspace") return;
			const policy = await this.#policyService.effectivePolicy(session.id);
			if (policy.memoryEnabled === false || policy.memoryCompactionEnabled === false) return;
			// Serialize notes per conversation so concurrent hooks cannot create two pending tasks.
			const previous = this.#noting.get(session.id) ?? Promise.resolve();
			const next = previous
				.catch(() => undefined)
				.then(() => this.#noteActivity(session.id, policy));
			this.#noting.set(session.id, next);
			try {
				await next;
			} finally {
				if (this.#noting.get(session.id) === next) this.#noting.delete(session.id);
			}
		} catch (error) {
			this.#logger.warn("memory consolidation scheduling failed", {
				error: errorMessage(error),
			});
		}
	}

	/** @deprecated Use {@link noteConversationActivity}; kept for plugin/test callers. */
	async scheduleExtraction(input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
		readonly entryId?: string;
		readonly activityId?: string;
	}): Promise<void> {
		await this.noteConversationActivity({
			...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			...(input.durableConversationId === undefined
				? {}
				: { durableConversationId: input.durableConversationId }),
		});
	}

	/** @deprecated Use {@link noteConversationActivity}; kept for plugin/test callers. */
	async scheduleCompaction(input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
	}): Promise<void> {
		await this.noteConversationActivity(input);
	}

	/**
	 * One background semantic consolidation pass: read the settled delta after the watermark,
	 * merge it with the previous warm state (model when available, deterministic otherwise),
	 * write the merged state and durable memories, then advance the watermark. A batch whose
	 * model output fails `maxFailures` times is dropped and audited instead of retried forever.
	 */
	async consolidateConversation(
		conversationId: string,
		options: { readonly throughMessageId?: string } = {},
	): Promise<MemoryConsolidationResult> {
		const startedAt = performance.now();
		const session = await this.#session(conversationId);
		if (session === undefined || this.#policyService === undefined) {
			return { reason: "no-session", status: "skipped" };
		}
		if (session.kind === "workspace") return { reason: "workspace", status: "skipped" };
		const policy = await this.#policyService.effectivePolicy(session.id);
		if (policy.memoryEnabled === false || policy.memoryCompactionEnabled === false) {
			return { reason: "disabled", status: "skipped" };
		}
		// Never two overlapping passes (and model calls) for the same conversation window.
		if (this.#consolidating.has(session.id)) return { reason: "busy", status: "skipped" };
		this.#consolidating.add(session.id);
		try {
			const config = policy.memoryConsolidation;
			const cursor = await this.#consolidationCursor(session.id);
			const throughLimit =
				options.throughMessageId === undefined
					? undefined
					: await this.#messageCursor(session.id, options.throughMessageId);
			if (options.throughMessageId !== undefined && throughLimit === undefined) {
				return { reason: "through-missing", status: "skipped" };
			}
			const delta = await this.#settledDelta(
				session.id,
				cursor,
				config.maxBatchMessages,
				throughLimit,
			);
			const through = delta.at(-1);
			const batchKey = consolidationBatchKey(delta);
			if (through === undefined || batchKey === undefined) {
				await this.#saveConsolidationState(session.id, { pendingMessages: 0, pendingSince: null });
				return { reason: "empty", status: "skipped" };
			}
			const nowDate = this.#now();
			const now = nowIso(nowDate);
			const previous = (await this.warmState(session.id))?.state;
			const promptMemories = await this.#promptMemoryRefs(session.id, delta, now);
			const substantive = delta.some(
				(message) => message.direction === "inbound" && !isPhaticMessage(message.text),
			);
			const useModel =
				substantive &&
				this.#complete !== undefined &&
				(policy.memoryExtractModel !== undefined || this.#llmEnabled());
			let state: WarmStatePayload;
			let candidates: ConsolidatedMemoryInput[];
			let model = "deterministic";
			let identityIndex = new Map<string, string>();
			let resolvedCommitments: readonly WarmStateCommitment[] = [];
			if (useModel && this.#complete !== undefined) {
				const modelId = policy.memoryExtractModel ?? (await this.#defaultModelId?.());
				let output: MemoryConsolidationOutput | undefined;
				let failure = "malformed consolidation output";
				try {
					const persona = await this.#policyService.personaForSession({
						chatKind: session.kind,
						chatObjectId: session.chatObjectId,
						conversationId: session.id,
					});
					const prompt = renderConsolidationPrompt({
						chatKind: session.kind,
						delta,
						existingMemories: promptMemories.existing,
						instructions:
							(await this.#extractionPrompt?.()) ?? DEFAULT_PROMPTS["memory-extraction"],
						nowIso: now,
						openTodos: promptMemories.openTodos,
						...(persona?.name === undefined ? {} : { personaName: persona.name }),
						policy: config,
						previous,
						...(this.#timeZone === undefined ? {} : { timeZone: this.#timeZone }),
					});
					const text = await this.#completeConsolidationPrompt(prompt, modelId);
					if (text === undefined) {
						failure = "empty consolidation model response";
					} else {
						const parseResult = parseConsolidationOutputDetailed(text);
						if (parseResult.ok) {
							output = sanitizeConsolidationOutput(parseResult.data);
						} else {
							failure = parseResult.error;
							this.#logger.warn("failed to parse memory consolidation output", {
								conversationId: session.id,
								error: parseResult.error,
							});
						}
					}
				} catch (error) {
					failure = errorMessage(error);
				}
				if (output === undefined) {
					return await this.#recordConsolidationFailure({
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
				identityIndex = await this.#buildIdentityIndex(
					delta,
					this.#identityValues(output, previous),
				);
				state = mergeWarmState({
					canonicalizePersonKey: this.#personCardResolver(identityIndex),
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
				identityIndex = await this.#buildIdentityIndex(
					delta,
					this.#identityValues(undefined, previous),
				);
				state = deterministicWarmState({
					canonicalizePersonKey: this.#personCardResolver(identityIndex),
					delta,
					policy: config,
					previous,
				});
				// Only explicit statements ("remember …", "my name is …", "todo: …") survive offline.
				candidates = heuristicCandidates(
					delta.map((message) => ({
						contentText: message.text,
						direction: message.direction,
						id: message.id,
					})),
					nowDate,
					this.#timeZone,
				).candidates.map((candidate) => ({ ...candidate, operation: "ADD" as const }));
			}
			const warm = await this.#writeWarmState(session, state, { delta, model, through });
			const written = await this.#writeConsolidatedMemories(session, policy, candidates, {
				delta,
				extractor: model === "deterministic" ? "heuristic" : "llm",
				identityIndex,
				model,
				previous,
				state,
			});
			await this.#closeResolvedCommitmentTodos(
				session,
				previous,
				resolvedCommitments,
				identityIndex,
				now,
			);
			const remaining = await this.#countPending(session.id, {
				watermarkMessageId: through.id,
				watermarkOccurredAt: through.occurredAt,
			});
			await this.#saveConsolidationState(session.id, {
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
				await this.#scheduleConsolidationTask(
					session.id,
					nextConsolidationRunAt({
						nowMs: nowDate.getTime(),
						pendingMessages: remaining,
						pendingSinceMs: nowDate.getTime(),
						policy: config,
					}),
				);
			}
			this.#logger.debug("memory consolidation completed", {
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
			this.#consolidating.delete(session.id);
		}
	}

	/**
	 * Bounded model call: the provider receives an AbortSignal and the pass also races a hard
	 * timeout, so a provider that ignores the signal cannot hold the conversation's pass forever.
	 */
	async #completeConsolidationPrompt(
		prompt: string,
		modelId: string | undefined,
	): Promise<string | undefined> {
		const complete = this.#complete;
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

	/** Install durable task handlers. Actions are idempotent so retries are safe. */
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
						EMBED_RETRY_BASE_MS * 2 ** Math.max(0, this.#embeddingFailures - 1),
					)
				: EMBED_BACKFILL_DELAY_MS;
			return { nextRunAtMs: this.#now().getTime() + delayMs, outcome };
		});
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.consolidate", async (task) =>
			this.#handleConsolidationTask(task),
		);
		// Pre-Batch-5 task kinds that may still be queued after an upgrade.
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.extract", async (task) =>
			this.#handleConsolidationTask(task),
		);
		tasks.registerHandler(MEMORY_PLUGIN_ID, "memory.compact", async (task) =>
			this.#handleConsolidationTask(task),
		);
	}

	async start(): Promise<void> {
		await this.reconcileWarmStates();
		if (this.#schedulerStarted || this.#tasks === undefined) return;
		this.#schedulerStarted = true;
		const tasks = this.#tasks;
		const existing = await tasks.list(MEMORY_PLUGIN_ID, {
			kind: "memory.expire",
			status: ["pending", "running"],
		});
		if (existing.length === 0) {
			await this.#createTask({
				dedupeKey: "expire-periodic",
				intervalMs: 3_600_000,
				kind: "memory.expire",
				payload: {},
			});
		}
		await this.scheduleEmbeddingBackfill();
	}

	async #handleConsolidationTask(task: PluginTask): Promise<{ outcome?: unknown }> {
		const conversationId =
			task.conversationId ??
			(typeof task.payload === "object" && task.payload !== null
				? (task.payload as { conversationId?: unknown }).conversationId
				: undefined);
		if (typeof conversationId !== "string") return { outcome: { skipped: "no-conversation" } };
		return { outcome: await this.consolidateConversation(conversationId) };
	}

	async #noteActivity(conversationId: string, policy: ConversationPolicy): Promise<void> {
		const cursor = await this.#consolidationCursor(conversationId);
		const pending = await this.#countPending(conversationId, cursor);
		if (pending === 0) return;
		const nowDate = this.#now();
		const pendingSince = cursor.pendingSince ?? nowIso(nowDate);
		await this.#saveConsolidationState(conversationId, { pendingMessages: pending, pendingSince });
		const pendingSinceMs = Date.parse(pendingSince);
		await this.#scheduleConsolidationTask(
			conversationId,
			nextConsolidationRunAt({
				nowMs: nowDate.getTime(),
				pendingMessages: pending,
				pendingSinceMs: Number.isFinite(pendingSinceMs) ? pendingSinceMs : nowDate.getTime(),
				policy: policy.memoryConsolidation,
			}),
		);
	}

	/** Move the one pending consolidation task to `runAtMs`, or create it. */
	async #scheduleConsolidationTask(conversationId: string, runAtMs: number): Promise<void> {
		if (this.#tasks === undefined) return;
		const [pending] = await this.#tasks.list(
			MEMORY_PLUGIN_ID,
			{ conversationId, kind: "memory.consolidate", limit: 1, status: "pending" },
			MEMORY_TASK_PERMISSIONS,
		);
		if (pending !== undefined) {
			if (pending.nextRunAtMs !== runAtMs) {
				await this.#tasks.update(
					MEMORY_PLUGIN_ID,
					pending.id,
					{ nextRunAtMs: runAtMs },
					MEMORY_TASK_PERMISSIONS,
				);
			}
			return;
		}
		// No dedupe key: a running pass must not swallow the follow-up for newer messages.
		await this.#createTask({
			conversationId,
			kind: "memory.consolidate",
			// Failures are tracked per batch in `memory_consolidation_state`, not by task retries.
			maxAttempts: 1,
			nextRunAtMs: runAtMs,
			payload: { conversationId },
		});
	}

	async #recordConsolidationFailure(input: {
		readonly batchKey: string;
		readonly config: ConversationPolicy["memoryConsolidation"];
		readonly conversationId: string;
		readonly cursor: ConsolidationCursor;
		readonly delta: readonly ConsolidationMessage[];
		readonly error: string;
		readonly policy: ConversationPolicy;
		readonly session: WarmStateSession;
		readonly through: ConsolidationMessage;
	}): Promise<MemoryConsolidationResult> {
		const prior = input.cursor.failedBatchKey === input.batchKey ? input.cursor.failureCount : 0;
		const failures = prior + 1;
		const now = this.#now();
		if (failures >= input.config.maxFailures) {
			const previous = (await this.warmState(input.conversationId))?.state;
			const identityIndex = await this.#buildIdentityIndex(
				input.delta,
				this.#identityValues(undefined, previous),
			);
			const fallbackState = deterministicWarmState({
				canonicalizePersonKey: this.#personCardResolver(identityIndex),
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
				this.#timeZone,
			).candidates.map((candidate) => ({ ...candidate, operation: "ADD" as const }));
			await this.#writeWarmState(input.session, fallbackState, {
				delta: input.delta,
				model: "deterministic-fallback",
				through: input.through,
			});
			await this.#writeConsolidatedMemories(input.session, input.policy, fallbackCandidates, {
				delta: input.delta,
				extractor: "heuristic",
				identityIndex,
				model: "deterministic-fallback",
				previous,
				state: fallbackState,
			});
			// Drop the batch: advance the watermark past it so it can never loop.
			await this.#saveConsolidationState(input.conversationId, {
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
			await this.#recordAudit(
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
			this.#logger.warn("memory consolidation batch dropped after repeated failures", {
				conversationId: input.conversationId,
				error: input.error,
				failures,
			});
			const remaining = await this.#countPending(input.conversationId, {
				watermarkMessageId: input.through.id,
				watermarkOccurredAt: input.through.occurredAt,
			});
			await this.#saveConsolidationState(input.conversationId, {
				pendingMessages: remaining,
				pendingSince: remaining > 0 ? nowIso(now) : null,
			});
			if (remaining > 0) {
				await this.#scheduleConsolidationTask(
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
		await this.#saveConsolidationState(input.conversationId, {
			failedBatchKey: input.batchKey,
			failureCount: failures,
			lastError: input.error.slice(0, 500),
			lastRunAt: nowIso(now),
		});
		await this.#scheduleConsolidationTask(
			input.conversationId,
			now.getTime() + CONSOLIDATION_RETRY_BASE_MS * 2 ** (failures - 1),
		);
		this.#logger.warn("memory consolidation failed; retry scheduled", {
			conversationId: input.conversationId,
			error: input.error.slice(0, 200),
			failures,
		});
		return { reason: input.error, status: "failed" };
	}

	/**
	 * Durable cursor of one conversation. Without a state row, the watermark of the newest
	 * pre-Batch-5 compaction summary is adopted so an upgrade does not re-read old history.
	 */
	async #consolidationCursor(conversationId: string): Promise<ConsolidationCursor> {
		const database = this.#db();
		const [row] = await database
			.select()
			.from(memoryConsolidationState)
			.where(eq(memoryConsolidationState.conversationId, conversationId))
			.limit(1);
		if (row !== undefined) {
			return {
				droppedBatches: row.droppedBatches,
				failedBatchKey: row.failedBatchKey,
				failureCount: row.failureCount,
				pendingSince: row.pendingSince,
				watermarkMessageId: row.watermarkMessageId,
				watermarkOccurredAt: row.watermarkOccurredAt,
			};
		}
		// Only a single-session warm row carries a valid watermark for this session's transcript.
		const legacy = await this.#sessionWarmState(conversationId);
		const legacyId = legacy?.evidence.compactedThroughMessageId;
		const legacyAt = legacy?.evidence.compactedThroughAt;
		// `ChatSnapshotService` deletes this row when it restores a transcript, so a restored
		// conversation never keeps a watermark past its restored history.
		return {
			droppedBatches: 0,
			failedBatchKey: null,
			failureCount: 0,
			pendingSince: null,
			watermarkMessageId: typeof legacyId === "string" ? legacyId : null,
			watermarkOccurredAt: typeof legacyAt === "string" ? legacyAt : null,
		};
	}

	/** Forget the consolidation cursor, e.g. after a chat snapshot rewrites the transcript. */
	async resetConsolidationState(conversationId: string): Promise<void> {
		await this.#db()
			.delete(memoryConsolidationState)
			.where(eq(memoryConsolidationState.conversationId, conversationId));
	}

	async #saveConsolidationState(
		conversationId: string,
		patch: Partial<Omit<typeof memoryConsolidationState.$inferInsert, "conversationId">>,
	): Promise<void> {
		const updatedAt = nowIso(this.#now());
		await this.#db()
			.insert(memoryConsolidationState)
			.values({ ...patch, conversationId, updatedAt })
			.onConflictDoUpdate({
				set: { ...patch, updatedAt },
				target: memoryConsolidationState.conversationId,
			});
	}

	#deltaCondition(
		conversationId: string,
		cursor: Pick<ConsolidationCursor, "watermarkMessageId" | "watermarkOccurredAt">,
		through?: { readonly id: string; readonly occurredAt: string },
	): SQL {
		const after =
			cursor.watermarkOccurredAt === null || cursor.watermarkMessageId === null
				? undefined
				: or(
						gt(messages.occurredAt, cursor.watermarkOccurredAt),
						and(
							eq(messages.occurredAt, cursor.watermarkOccurredAt),
							gt(messages.id, cursor.watermarkMessageId),
						),
					);
		const before =
			through === undefined
				? undefined
				: or(
						lte(messages.occurredAt, through.occurredAt),
						and(eq(messages.occurredAt, through.occurredAt), lte(messages.id, through.id)),
					);
		return combine([
			eq(messages.conversationId, conversationId),
			ne(messages.kind, "tool"),
			inArray(messages.direction, ["inbound", "outbound"]),
			after,
			before,
		]);
	}

	/** Load the cursor of an explicit `compactSession` upper bound, scoped to the conversation. */
	async #messageCursor(
		conversationId: string,
		messageId: string,
	): Promise<{ readonly id: string; readonly occurredAt: string } | undefined> {
		const [row] = await this.#db()
			.select({ id: messages.id, occurredAt: messages.occurredAt })
			.from(messages)
			.where(and(eq(messages.conversationId, conversationId), eq(messages.id, messageId)))
			.limit(1);
		return row;
	}

	async #countPending(
		conversationId: string,
		cursor: Pick<ConsolidationCursor, "watermarkMessageId" | "watermarkOccurredAt">,
	): Promise<number> {
		const [row] = await this.#db()
			.select({ value: sql<number>`count(*)` })
			.from(messages)
			.where(this.#deltaCondition(conversationId, cursor));
		return Number(row?.value ?? 0);
	}

	/**
	 * Settled messages after the watermark, oldest first. The very first pass (no watermark)
	 * takes the newest `limit` messages instead of crawling an imported backlog.
	 */
	async #settledDelta(
		conversationId: string,
		cursor: ConsolidationCursor,
		limit: number,
		through?: { readonly id: string; readonly occurredAt: string },
	): Promise<ConsolidationMessage[]> {
		const condition = this.#deltaCondition(conversationId, cursor, through);
		const first = cursor.watermarkMessageId === null;
		const rows = await this.#db()
			.select({
				contentText: messages.contentText,
				direction: messages.direction,
				id: messages.id,
				occurredAt: messages.occurredAt,
				senderDisplayName: messages.senderDisplayName,
				senderExternalId: messages.senderExternalId,
				senderUserId: messages.senderUserId,
			})
			.from(messages)
			.where(condition)
			.orderBy(
				first ? desc(messages.occurredAt) : asc(messages.occurredAt),
				first ? desc(messages.id) : asc(messages.id),
			)
			.limit(Math.max(1, limit));
		const ordered = first ? rows.toReversed() : rows;
		return ordered.map((row) => ({
			direction: row.direction,
			id: row.id,
			occurredAt: row.occurredAt,
			senderDisplayName: row.senderDisplayName,
			senderExternalId: row.senderExternalId,
			senderUserId: row.senderUserId,
			text: row.contentText ?? "",
		}));
	}

	/**
	 * Merge-not-append storage: one warm-state `summary` row per chat/session anchor, updated in
	 * place. Legacy `warm:<conversationId>` sibling rows are expired with a `supersededBy` link.
	 */
	async #writeWarmState(
		session: WarmStateSession,
		state: WarmStatePayload,
		context: {
			readonly delta: readonly ConsolidationMessage[];
			readonly model: string;
			readonly through: ConsolidationMessage;
		},
	): Promise<MemoryRow> {
		const database = this.#db();
		const now = nowIso(this.#now());
		const dedupeKey = await this.#warmKeyForSession(session);
		const evidence = {
			[WARM_STATE_EVIDENCE_KEY]: state,
			compactedThroughAt: context.through.occurredAt,
			compactedThroughMessageId: context.through.id,
			messageCount: context.delta.length,
			model: context.model,
			promptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
			rangeHash: hashText(context.delta.map((row) => `${row.id}:${row.occurredAt}`).join("|")),
			startMessageId: context.delta[0]?.id,
		};
		const summary =
			state.summary.length > 0
				? snippet(state.summary, 1_000)
				: `Warm session state through ${context.through.occurredAt}.`;
		const content = renderWarmStateLines(state).join("\n") || summary;
		const [existing] = await database
			.select()
			.from(memories)
			.where(eq(memories.dedupeKey, dedupeKey))
			.limit(1);
		let memory: MemoryRow;
		if (existing !== undefined) {
			const [row] = await database
				.update(memories)
				.set({
					content,
					conversationId: session.id,
					embeddingJson: null,
					embeddingModel: null,
					evidenceJson: JSON.stringify(evidence),
					extractionModel: context.model,
					extractionPromptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
					revokedAt: null,
					sourceConversationId: session.id,
					status: "active",
					summary,
					updatedAt: now,
				})
				.where(eq(memories.id, existing.id))
				.returning();
			memory = row ?? existing;
			void this.scheduleEmbeddingBackfill();
		} else {
			const created = await this.create({
				confidence: 0.82,
				content,
				conversationId: session.id,
				createdBy: "task",
				dedupeKey,
				evidence,
				extractionModel: context.model,
				extractionPromptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
				importance: 0.65,
				kind: "summary",
				scope: "conversation",
				sourceConversationId: session.id,
				sourceMessageId: context.through.id,
				status: "active",
				summary,
				visibility: "private",
			});
			memory = created.memory;
		}
		// `warm:<id>` was the per-session key before canonical chat anchoring. Revoke every legacy
		// sibling, not just the current session, so the whole chat converges on one active state.
		const sessionIds = await this.chatSessionIds(session.id);
		const legacyKeys = sessionIds.map((id) => `warm:${id}`);
		const legacy = await database
			.select()
			.from(memories)
			.where(
				and(
					inArray(memories.conversationId, sessionIds),
					eq(memories.kind, "summary"),
					inArray(memories.dedupeKey, legacyKeys),
					ne(memories.id, memory.id),
					inArray(memories.status, ["active", "pending"]),
				),
			);
		await this.#supersedeWarmRows(legacy, memory.id, now);
		await this.#recordAudit("memory.consolidate", memory, "ok");
		return memory;
	}

	/** Re-key active warm summaries across one chat's sessions onto the canonical chat anchor. */
	async reconcileWarmStates(): Promise<{ readonly rekeyed: number; readonly revoked: number }> {
		const database = this.#db();
		const now = nowIso(this.#now());
		const rows = await database
			.select()
			.from(memories)
			.where(
				and(
					eq(memories.kind, "summary"),
					eq(memories.status, "active"),
					isNull(memories.revokedAt),
					like(memories.dedupeKey, "warm:%"),
				),
			)
			.orderBy(desc(memories.updatedAt), desc(memories.id));
		if (rows.length === 0) return { rekeyed: 0, revoked: 0 };
		const conversationIds = [
			...new Set(
				rows
					.map((row) => row.conversationId)
					.filter((id): id is string => id !== null && id.length > 0),
			),
		];
		if (conversationIds.length === 0) return { rekeyed: 0, revoked: 0 };
		const [sessionRows, appliedRows] = await Promise.all([
			database
				.select({
					chatObjectId: conversations.chatObjectId,
					id: conversations.id,
					kind: conversations.kind,
				})
				.from(conversations)
				.where(inArray(conversations.id, conversationIds)),
			database
				.select({ conversationId: chatSnapshots.conversationId })
				.from(chatSnapshots)
				.where(
					and(
						inArray(chatSnapshots.conversationId, conversationIds),
						eq(chatSnapshots.status, "applied"),
					),
				),
		]);
		const sessionById = new Map(sessionRows.map((row) => [row.id, row] as const));
		const isolated = new Set(appliedRows.map((row) => row.conversationId));
		const groups = new Map<string, MemoryRow[]>();
		for (const row of rows) {
			if (row.conversationId === null) continue;
			const session = sessionById.get(row.conversationId);
			if (
				session === undefined ||
				session.kind === "workspace" ||
				session.chatObjectId === null ||
				isolated.has(session.id)
			) {
				continue;
			}
			const group = groups.get(session.chatObjectId) ?? [];
			group.push(row);
			groups.set(session.chatObjectId, group);
		}
		let rekeyed = 0;
		let revoked = 0;
		for (const [chatObjectId, group] of groups) {
			const chosen = group[0];
			if (chosen === undefined) continue;
			const canonicalKey = warmDedupeKey({
				chatObjectId,
				id: chosen.conversationId ?? "",
				kind: "private",
			});
			if (chosen.dedupeKey !== canonicalKey) {
				const collision = await database
					.select()
					.from(memories)
					.where(and(eq(memories.dedupeKey, canonicalKey), ne(memories.id, chosen.id)))
					.limit(1);
				for (const row of collision) {
					await database
						.update(memories)
						.set({
							dedupeKey: null,
							evidenceJson: JSON.stringify({
								...parseEvidence(row.evidenceJson),
								supersededBy: chosen.id,
							}),
							status: row.status === "active" ? "expired" : row.status,
							updatedAt: now,
						})
						.where(eq(memories.id, row.id));
					if (row.status === "active") revoked += 1;
				}
				await database
					.update(memories)
					.set({ dedupeKey: canonicalKey })
					.where(eq(memories.id, chosen.id));
				rekeyed += 1;
			}
			const rest = group.slice(1);
			if (rest.length > 0) {
				await this.#supersedeWarmRows(rest, chosen.id, now);
				revoked += rest.length;
			}
		}
		if (rekeyed > 0 || revoked > 0) {
			this.#logger.info("canonical warm-state reconciliation completed", {
				rekeyed,
				revoked,
			});
		}
		return { rekeyed, revoked };
	}

	/** Expire legacy/colliding warm rows and link them to the canonical row. */
	async #supersedeWarmRows(
		rows: readonly MemoryRow[],
		supersededBy: string,
		now: string,
	): Promise<void> {
		if (rows.length === 0) return;
		for (const row of rows) {
			await this.#db()
				.update(memories)
				.set({
					evidenceJson: JSON.stringify({
						...parseEvidence(row.evidenceJson),
						supersededBy,
						supersededAt: now,
					}),
					revokedAt: null,
					status: "expired",
					updatedAt: now,
				})
				.where(eq(memories.id, row.id));
		}
	}

	/** Person-card resolver backed by `users`, `user_aliases`, and `identities` anchors. */
	#personCardResolver(index: ReadonlyMap<string, string>): CanonicalPersonKeyResolver {
		return (key, card) => {
			if (isNamePseudoKey(key)) return undefined;
			return index.get(memoryPersonKey(key)) ?? index.get(memoryPersonKey(card.name));
		};
	}

	/** Values that may identify a person card or candidate subject in one consolidation pass. */
	#identityValues(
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

	/**
	 * Build the canonical `users.id` index for a pass. Current-batch speakers win over aliases
	 * and identities, so a freshly renamed sender is never attributed to a stale user row.
	 */
	async #buildIdentityIndex(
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
			if (value === null || value === undefined || userId === null || userId === undefined) {
				return;
			}
			const key = memoryPersonKey(value);
			if (key.length > 0 && !index.has(key)) index.set(key, userId);
		};
		if (uniqueValues.length > 0) {
			const lowered = uniqueValues.map((value) => value.toLowerCase());
			const [userRows, aliasRows, identityRows] = await Promise.all([
				this.#db().select({ id: users.id }).from(users).where(inArray(users.id, uniqueValues)),
				this.#db()
					.select({ alias: userAliases.alias, userId: userAliases.userId })
					.from(userAliases)
					.where(
						or(
							inArray(userAliases.alias, uniqueValues),
							inArray(sql<string>`lower(${userAliases.alias})`, lowered),
						),
					),
				this.#db()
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

	/** Bounded existing-memory rows the model can name as UPDATE/RESOLVE/DELETE targets. */
	async #promptMemoryRefs(
		conversationId: string,
		delta: readonly ConsolidationMessage[],
		now: string,
	): Promise<{
		readonly existing: readonly ConsolidationPromptMemory[];
		readonly openTodos: readonly ConsolidationPromptMemory[];
	}> {
		const sessionIds = await this.chatSessionIds(conversationId);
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
		const [rows, todoRows] = await Promise.all([
			this.#db()
				.select()
				.from(memories)
				.where(base)
				.orderBy(desc(memories.importance), desc(memories.updatedAt))
				.limit(EMBED_PROMPT_MEMORY_LIMIT),
			this.#db()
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

	/** Resolve one consolidation candidate to an existing memory, validating allowed scope. */
	async #resolveCandidateTarget(
		candidate: ConsolidatedMemoryInput,
	): Promise<MemoryRow | undefined> {
		const database = this.#db();
		const targetId = candidate.targetMemoryId;
		const targetKey = candidate.targetKey;
		if (targetId === undefined && targetKey === undefined) return undefined;
		const conditions: SQL[] = [];
		if (targetId !== undefined) conditions.push(eq(memories.id, targetId));
		if (targetKey !== undefined) {
			conditions.push(eq(memories.id, targetKey), eq(memories.dedupeKey, targetKey));
		}
		const [row] = await database
			.select()
			.from(memories)
			.where(or(...conditions))
			.limit(1);
		return row;
	}

	/** A target may only be mutated when it is in scope for this chat and policy. */
	async #canApplyTarget(
		session: WarmStateSession,
		policy: ConversationPolicy,
		target: MemoryRow,
	): Promise<boolean> {
		if (target.status !== "active" && target.status !== "pending") return false;
		if (target.revokedAt !== null) return false;
		const sharedWritesBlocked =
			session.kind === "group" && policy.sharedMemoryWriteEnabled === false;
		if (target.scope === "project" || target.scope === "ephemeral") {
			return false;
		}
		if (target.scope === "global" || target.scope === "persona") return !sharedWritesBlocked;
		if (target.scope === "user") return !sharedWritesBlocked;
		return this.ownsConversationMemory(session.id, target);
	}

	/** Best active memory in the same scope/subject whose text is a near duplicate. */
	async #findNearDuplicate(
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
		const rows = await this.#db()
			.select()
			.from(memories)
			.where(combine(conditions))
			.orderBy(desc(memories.updatedAt))
			.limit(100);
		let best: { memory: MemoryRow; overlap: number } | undefined;
		for (const row of rows) {
			if (!(await this.ownsConversationMemory(session.id, row))) continue;
			const overlap = textOverlap(input.text, `${row.summary}\n${row.content}`);
			if (overlap < 0.8) continue;
			if (best === undefined || overlap > best.overlap) best = { memory: row, overlap };
		}
		return best;
	}

	/** Rewrite a target row in place, preserving its id and canonical scope. */
	async #applyCandidateUpdate(
		target: MemoryRow,
		candidate: ConsolidatedMemoryInput,
		subjectUserId: string | undefined,
		now: string,
	): Promise<MemoryRow> {
		const database = this.#db();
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
		const [row] = await database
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
		if (textChanged) void this.scheduleEmbeddingBackfill();
		await this.#recordAudit("memory.update", memory, "ok");
		return memory;
	}

	/** Soft-close an active todo. Completed and cancelled todos both keep their tombstone. */
	async #resolveTodoRow(
		target: MemoryRow,
		resolution: "cancelled" | "completed",
		resolvedBy: string,
		now: string,
	): Promise<MemoryRow> {
		const [row] = await this.#db()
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
		await this.#recordAudit("memory.resolve", memory, "ok");
		return memory;
	}

	/** Explicit forget is a soft tombstone; automatic memory writes never hard-delete. */
	async #tombstoneMemory(target: MemoryRow, deletedBy: string, now: string): Promise<MemoryRow> {
		const [row] = await this.#db()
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
		await this.#recordAudit("memory.delete", memory, "ok");
		return memory;
	}

	/** Hold a conflict that cannot be safely resolved without review. */
	async #writePendingReview(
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
		const result = await this.create({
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
		await this.#recordAudit("memory.extract.pending", result.memory, "ok");
		return true;
	}

	/** Merge-not-append durable writes with Mem0-style ADD/UPDATE/RESOLVE/DELETE resolution. */
	async #writeConsolidatedMemories(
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
		const now = nowIso(this.#now());
		let written = 0;
		for (const candidate of candidates) {
			if (written >= policy.memoryMaxWritesPerActivity) break;
			if (isMetaPersonaNoise(candidate.summary, candidate.content)) continue;
			const expiresAt =
				candidate.expiresAt === undefined ? undefined : parseDate(candidate.expiresAt);
			// Resolve through `user_aliases`, current batch speakers, and `identities`; an unresolved
			// subject becomes an unscoped fact instead of a split `name:<nickname>` card.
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
			const target = await this.#resolveCandidateTarget(candidate);
			const operation = candidate.operation;
			const lowConfidence = candidate.confidence < policy.memoryMinConfidence;
			if (lowConfidence) {
				const explicitTarget =
					target !== undefined ||
					candidate.targetKey !== undefined ||
					candidate.targetMemoryId !== undefined;
				if (operation === "ADD" && !explicitTarget) {
					// A low-confidence addition with no existing near duplicate is ordinary noise; only
					// an ambiguous overlap needs a human to decide between the two versions.
					const near = await this.#findNearDuplicate(session, {
						conversationId,
						kind: candidate.kind,
						scope,
						subjectUserId,
						text: `${candidate.summary}\n${candidate.content ?? ""}`,
					});
					if (near === undefined) continue;
				}
				const pending = await this.#writePendingReview(session, candidate, subjectUserId, {
					delta: context.delta,
					model: context.model,
					reviewReason: "low_confidence_conflict",
				});
				if (pending) written += 1;
				continue;
			}
			if (operation === "DELETE") {
				if (target === undefined || !(await this.#canApplyTarget(session, policy, target))) {
					await this.#recordAudit(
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
				await this.#tombstoneMemory(target, "consolidation", now);
				written += 1;
				continue;
			}
			if (operation === "RESOLVE") {
				if (
					target === undefined ||
					target.kind !== "todo" ||
					!(await this.#canApplyTarget(session, policy, target))
				) {
					const pending = await this.#writePendingReview(session, candidate, subjectUserId, {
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
				await this.#resolveTodoRow(target, resolution, "consolidation", now);
				written += 1;
				continue;
			}
			if (operation === "UPDATE") {
				if (target === undefined || !(await this.#canApplyTarget(session, policy, target))) {
					const pending = await this.#writePendingReview(session, candidate, subjectUserId, {
						delta: context.delta,
						model: context.model,
						reviewReason: "update_target_not_found",
					});
					if (pending) written += 1;
					continue;
				}
				await this.#applyCandidateUpdate(target, candidate, subjectUserId, now);
				written += 1;
				continue;
			}
			// ADD: exact merges are handled by `create`, near duplicates update in place, and a
			// contradictory replacement revokes the older row with `supersededBy`.
			let duplicate = target;
			if (duplicate === undefined) {
				const near = await this.#findNearDuplicate(session, {
					conversationId,
					kind: candidate.kind,
					scope,
					subjectUserId,
					text: `${candidate.summary}\n${candidate.content ?? ""}`,
				});
				duplicate = near?.memory;
			}
			if (duplicate !== undefined && (await this.#canApplyTarget(session, policy, duplicate))) {
				const targetPolarity = polarity(`${duplicate.summary}\n${duplicate.content}`);
				const candidatePolarity = polarity(`${candidate.summary}\n${candidate.content ?? ""}`);
				if (targetPolarity === candidatePolarity) {
					await this.#applyCandidateUpdate(duplicate, candidate, subjectUserId, now);
					written += 1;
					continue;
				}
			}
			if (duplicate !== undefined && !(await this.#canApplyTarget(session, policy, duplicate))) {
				duplicate = undefined;
			}
			const status: MemoryStatus = reviewRequired ? "pending" : "active";
			const result = await this.create({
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
			if (result.memory.status === "revoked" || result.memory.status === "rejected") {
				continue;
			}
			written += 1;
			await this.#recordAudit(
				status === "pending" ? "memory.extract.pending" : "memory.extract",
				result.memory,
				"ok",
			);
		}
		return written;
	}

	/**
	 * A commitment marked done/cancelled by `mergeWarmState` closes its matching active todo.
	 * Matching uses the canonical owner when available, otherwise the commitment text.
	 */
	async #closeResolvedCommitmentTodos(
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
		const sessionIds = await this.chatSessionIds(session.id);
		const todos = await this.#db()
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
				// Owner identity alone must not close unrelated todos; it only lowers the text bar.
				if (overlap < (ownerMatch ? 0.3 : 0.5)) continue;
				await this.#resolveTodoRow(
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

	/**
	 * Extract memories for one conversation. Structured LLM output is preferred; a deterministic
	 * heuristic keeps offline/test behavior useful. Every failure is isolated from replies.
	 */
	async extractForConversation(
		conversationId: string,
	): Promise<{ candidates: number; written: number }> {
		const startedAt = performance.now();
		const database = this.#db();
		const session = await this.#session(conversationId);
		if (session === undefined || this.#policyService === undefined) {
			return { candidates: 0, written: 0 };
		}
		if (session.kind === "workspace") return { candidates: 0, written: 0 };
		const policy = await this.#policyService.effectivePolicy(session.id);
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
			this.#complete !== undefined &&
			(policy.memoryExtractModel !== undefined || this.#llmEnabled());
		if (useLlm) {
			try {
				const llm = await this.#llmExtract(policy, chronological);
				if (llm !== undefined) {
					candidates = llm;
					extractor = "llm";
					extractionModel = policy.memoryExtractModel ?? "default";
				}
			} catch (error) {
				this.#logger.warn("memory llm extraction failed; using heuristic fallback", {
					error: errorMessage(error),
				});
			}
		}
		if (candidates === undefined) {
			const heuristic = heuristicCandidates(chronological, this.#now(), this.#timeZone);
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
			const result = await this.create({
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
			if (result.memory.status === "revoked" || result.memory.status === "rejected") {
				continue;
			}
			written += 1;
			await this.#recordAudit(
				status === "pending" ? "memory.extract.pending" : "memory.extract",
				result.memory,
				"ok",
			);
		}
		this.#logger.debug("memory extraction completed", {
			candidates: candidates.length,
			conversationId: session.id,
			durationMs: Math.round(performance.now() - startedAt),
			extractor,
			messageCount: chronological.length,
			written,
		});
		return { candidates: candidates.length, written };
	}

	async #llmExtract(
		policy: ConversationPolicy,
		rows: readonly MessageRow[],
	): Promise<ExtractionCandidate[] | undefined> {
		if (this.#complete === undefined) return undefined;
		const transcript = rows
			.filter((row) => row.contentText !== null)
			.map((row) => `${row.direction}: ${snippet(row.contentText ?? "", 500)}`)
			.join("\n");
		const prompt = [
			(await this.#extractionPrompt?.()) ?? DEFAULT_PROMPTS["memory-extraction"],
			"Keep only durable information supported by the conversation. Omit speculation, transient banter, and claims inferred solely from assistant replies. Memory stays in this conversation.",
			"Return ONLY a JSON array. Each item has: kind (fact|summary|setting|person|preference|style|glossary|todo|event|relationship|observation), summary (short), content, confidence (0..1), importance (0..1), optional expiresAt ISO date.",
			`Prompt version: ${policy.memoryExtractionPromptVersion}.`,
			"Conversation:",
			transcript,
		].join("\n");
		const text = await this.#complete(prompt, policy.memoryExtractModel);
		if (text === undefined) return undefined;
		return parseLlmCandidates(text);
	}

	async #createTask(input: {
		readonly conversationId?: string;
		readonly dedupeKey?: string;
		readonly intervalMs?: number;
		readonly kind: string;
		readonly maxAttempts?: number;
		readonly nextRunAtMs?: number;
		readonly payload: unknown;
	}): Promise<void> {
		if (this.#tasks === undefined) return;
		await this.#tasks.create(
			MEMORY_PLUGIN_ID,
			{
				...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
				kind: input.kind,
				payload: input.payload,
				...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
				...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
				...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
				...(input.nextRunAtMs === undefined ? {} : { nextRunAtMs: input.nextRunAtMs }),
			},
			MEMORY_TASK_PERMISSIONS,
		);
	}

	async #resolveSessionInput(input: {
		readonly conversationId?: string;
		readonly durableConversationId?: string;
	}): Promise<{ chatObjectId: string | null; id: string; kind: string } | undefined> {
		if (input.conversationId !== undefined) return this.#session(input.conversationId);
		if (input.durableConversationId === undefined) return undefined;
		const [row] = await this.#db()
			.select({
				chatObjectId: conversations.chatObjectId,
				id: conversations.id,
				kind: conversations.kind,
			})
			.from(conversations)
			.where(eq(conversations.durableConversationId, input.durableConversationId))
			.orderBy(desc(conversations.updatedAt))
			.limit(1);
		return row;
	}

	async #session(
		conversationId: string,
	): Promise<{ chatObjectId: string | null; id: string; kind: string } | undefined> {
		const [row] = await this.#db()
			.select({
				chatObjectId: conversations.chatObjectId,
				id: conversations.id,
				kind: conversations.kind,
			})
			.from(conversations)
			.where(eq(conversations.id, conversationId))
			.limit(1);
		return row;
	}

	async #setStatus(id: string, status: MemoryStatus): Promise<MemoryRow> {
		const now = nowIso(this.#now());
		const [row] = await this.#db()
			.update(memories)
			.set({
				revokedAt: status === "revoked" ? now : null,
				status,
				updatedAt: now,
			})
			.where(eq(memories.id, id))
			.returning();
		if (row === undefined) throw new Error("Memory status update did not return a row");
		await this.#recordAudit(`memory.${status}`, row, "ok");
		return row;
	}

	async #supersedeConflicts(input: {
		readonly conversationId: string | null;
		readonly excludeId: string;
		readonly kind: string;
		readonly projectId: string | null;
		readonly scope: string;
		readonly subjectUserId: string | null;
		readonly supersedes: readonly string[] | undefined;
		readonly supersededBy: string;
		readonly text: string;
	}): Promise<string[]> {
		const database = this.#db();
		const now = nowIso(this.#now());
		const targets = new Map<string, MemoryRow>();
		if (input.supersedes !== undefined && input.supersedes.length > 0) {
			const rows = await database
				.select()
				.from(memories)
				.where(
					or(
						inArray(memories.id, [...input.supersedes]),
						inArray(memories.dedupeKey, [...input.supersedes]),
					),
				);
			for (const row of rows) if (row.id !== input.excludeId) targets.set(row.id, row);
		}
		if (
			!["fact", "preference", "setting", "person", "relationship", "style"].includes(input.kind)
		) {
			return this.#applySupersede([...targets.values()], input.supersededBy, now);
		}
		const candidates = await database
			.select()
			.from(memories)
			.where(
				and(
					eq(memories.status, "active"),
					eq(memories.scope, input.scope as MemoryScope),
					eq(memories.kind, input.kind),
					isNull(memories.revokedAt),
				),
			)
			.limit(200);
		const textPolarity = polarity(input.text);
		for (const candidate of candidates) {
			if (candidate.id === input.excludeId) continue;
			if (
				candidate.conversationId !== input.conversationId ||
				candidate.subjectUserId !== input.subjectUserId ||
				candidate.projectId !== input.projectId
			) {
				continue;
			}
			const overlap = textOverlap(input.text, `${candidate.summary}\n${candidate.content}`);
			// A polarity flip that shares even one distinctive term is a contradictory update;
			// the stricter duplicate threshold would leave the stale fact active beside its negation.
			if (overlap >= 0.3 && polarity(candidate.content) !== textPolarity) {
				targets.set(candidate.id, candidate);
			}
		}
		return this.#applySupersede([...targets.values()], input.supersededBy, now);
	}

	async #applySupersede(
		targets: readonly MemoryRow[],
		supersededBy: string,
		now: string,
	): Promise<string[]> {
		if (targets.length === 0) return [];
		const database = this.#db();
		for (const target of targets) {
			const evidence = mergeEvidence(target.evidenceJson, { supersededBy }, now);
			await database
				.update(memories)
				.set({
					evidenceJson: evidence,
					revokedAt: now,
					status: "revoked",
					updatedAt: now,
				})
				.where(eq(memories.id, target.id));
		}
		return targets.map((target) => target.id);
	}

	/**
	 * Semantic signal without a query embedding: the centroid of the stored embeddings of the
	 * strongest lexical hits stands in for the query (pseudo-relevance feedback), and every other
	 * embedded candidate is scored by cosine similarity to it. Rows without a stored embedding,
	 * or a pool without any embedded lexical hit, score 0 and fall back to lexical ranking.
	 */
	#localVectorScores(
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
			const vector = this.#cachedEmbedding(memory, modelId);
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
		// The candidate pool is already capped by `CANDIDATE_LIMIT`; only rows of one model are
		// parsed, so vector scoring stays bounded even on a large memory store.
		for (const [id, vector] of vectors) scores.set(id, Math.max(0, cosine(centroid, vector)));
		return scores;
	}

	/**
	 * Background embedding backfill: embeds active memories that have no embedding for the
	 * current model. Runs from the `memory.embed` task, never on the prompt-render path.
	 */
	async embedPending(limit = EMBED_BATCH_SIZE): Promise<MemoryEmbedPendingResult> {
		if (this.#embed === undefined) {
			const pending = await this.#countNullEmbeddings();
			return {
				embedded: 0,
				lastError: "embedding provider is not configured",
				pending,
				status: "unavailable",
			};
		}
		const database = this.#db();
		const currentModel = await this.#embeddingModelId?.().catch(() => undefined);
		const batchSize = Math.max(1, limit);
		// Rows with no vector, and rows embedded by a previously configured model, are both
		// backfilled. A provider failure leaves every row untouched for the next scheduled run.
		const rows = await database
			.select()
			.from(memories)
			.where(
				and(
					eq(memories.status, "active"),
					isNull(memories.revokedAt),
					this.#pendingEmbeddingCondition(currentModel),
				),
			)
			.orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt))
			.limit(batchSize);
		if (rows.length === 0) {
			this.#embeddingFailures = 0;
			return { embedded: 0, pending: 0, status: "ok" };
		}
		let result: MemoryEmbeddingResult | undefined;
		try {
			result = await this.#embed(rows.map((row) => row.summary));
		} catch (error) {
			const reason = errorMessage(error);
			this.#recordEmbeddingError(reason);
			const pending = await this.#countPendingEmbeddings(currentModel);
			this.#logger.debug("memory embedding backfill unavailable", { error: reason });
			return { embedded: 0, lastError: reason, pending, status: "error" };
		}
		if (result === undefined) {
			const reason = "embedding provider returned no result";
			this.#recordEmbeddingError(reason);
			const pending = await this.#countPendingEmbeddings(currentModel);
			return { embedded: 0, lastError: reason, pending, status: "unavailable" };
		}
		if (result.status !== "ok") {
			this.#recordEmbeddingError(result.reason);
			const pending = await this.#countPendingEmbeddings(currentModel);
			return { embedded: 0, lastError: result.reason, pending, status: result.status };
		}
		if (result.vectors.length !== rows.length) {
			const reason = `embedding provider returned ${result.vectors.length} vectors for ${rows.length} texts`;
			this.#recordEmbeddingError(reason);
			const pending = await this.#countPendingEmbeddings(currentModel);
			return { embedded: 0, lastError: reason, pending, status: "error" };
		}
		const invalidVector = result.vectors.find(
			(vector) => vector.length === 0 || !vector.every((value) => Number.isFinite(value)),
		);
		if (invalidVector !== undefined) {
			const reason = "embedding provider returned an empty or non-finite vector";
			this.#recordEmbeddingError(reason);
			const pending = await this.#countPendingEmbeddings(currentModel);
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
		this.#embeddingFailures = 0;
		this.#lastEmbeddingSuccessAt = nowIso(this.#now());
		const pending = await this.#countPendingEmbeddings(currentModel);
		if (pending > 0) void this.scheduleEmbeddingBackfill();
		return {
			embedded,
			modelId,
			pending,
			status: "ok",
		};
	}

	#pendingEmbeddingCondition(currentModel: string | undefined): SQL {
		return currentModel === undefined
			? isNull(memories.embeddingJson)
			: (or(isNull(memories.embeddingJson), ne(memories.embeddingModel, currentModel)) ??
					sql`1 = 1`);
	}

	async #countPendingEmbeddings(currentModel: string | undefined): Promise<number> {
		const [row] = await this.#db()
			.select({ value: sql<number>`count(*)` })
			.from(memories)
			.where(
				and(
					eq(memories.status, "active"),
					isNull(memories.revokedAt),
					this.#pendingEmbeddingCondition(currentModel),
				),
			);
		return Number(row?.value ?? 0);
	}

	/** Admin status: active rows with no vector at all, plus the last provider failure. */
	async embeddingStatus(): Promise<MemoryEmbeddingStatus> {
		const currentModel = await this.#embeddingModelId?.().catch(() => undefined);
		return {
			...(currentModel === undefined ? {} : { embeddingModelId: currentModel }),
			lastError: this.#lastEmbeddingError,
			lastErrorAt: this.#lastEmbeddingErrorAt,
			lastSuccessAt: this.#lastEmbeddingSuccessAt,
			pendingRows: await this.#countPendingEmbeddings(currentModel),
		};
	}

	async #countNullEmbeddings(): Promise<number> {
		const [row] = await this.#db()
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

	#recordEmbeddingError(reason: string): void {
		this.#embeddingFailures += 1;
		this.#lastEmbeddingError = reason;
		this.#lastEmbeddingErrorAt = nowIso(this.#now());
	}

	/** Re-run backfill immediately, e.g. after the embedding model/provider changes. */
	async triggerEmbeddingBackfill(): Promise<MemoryEmbedPendingResult> {
		this.#embeddingFailures = 0;
		await this.scheduleEmbeddingBackfill(0);
		return this.embedPending();
	}

	/** Coalesced, delayed `memory.embed` task; safe to call on every memory write. */
	async scheduleEmbeddingBackfill(delayMs = EMBED_BACKFILL_DELAY_MS): Promise<void> {
		if (this.#embed === undefined) return;
		try {
			if (delayMs === 0 && this.#tasks !== undefined) {
				const [pending] = await this.#tasks.list(
					MEMORY_PLUGIN_ID,
					{ kind: "memory.embed", limit: 1, status: "pending" },
					MEMORY_TASK_PERMISSIONS,
				);
				if (pending !== undefined) {
					await this.#tasks.update(
						MEMORY_PLUGIN_ID,
						pending.id,
						{ nextRunAtMs: this.#now().getTime() },
						MEMORY_TASK_PERMISSIONS,
					);
				}
			}
			await this.#createTask({
				dedupeKey: "embed-backfill",
				kind: "memory.embed",
				nextRunAtMs: this.#now().getTime() + Math.max(0, delayMs),
				payload: {},
			});
		} catch (error) {
			this.#logger.debug("memory embedding scheduling failed", { error: errorMessage(error) });
		}
	}

	#cachedEmbedding(memory: MemoryRow, modelId: string): readonly number[] | undefined {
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

	async #recordAudit(
		action: string,
		memory: Pick<MemoryRow, "id" | "kind" | "scope" | "status">,
		result: "ok" | "denied" | "failed",
		reason?: string,
	): Promise<void> {
		try {
			await this.#audit?.({
				action,
				actorKind: "system",
				payload: {
					kind: memory.kind,
					memoryId: memory.id,
					scope: memory.scope,
					status: memory.status,
				},
				result,
				...(reason === undefined ? {} : { reason }),
				targetId: memory.id,
				targetKind: "memory",
			});
		} catch {
			// Auditing failure must never break a memory write or a chat turn.
		}
	}
}
