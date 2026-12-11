import { createHash } from "node:crypto";
import { and, sql, type SQL } from "drizzle-orm";
import { isRecord } from "../../records.ts";
import { isValidTimeZone, localParts, zonedTimeToUtc } from "../schedule-time.ts";
import type { ConsolidationPromptMemory } from "./consolidation-state.ts";
import { HYGIENE_BATCH_LIMIT, MAX_QUERY_TOKENS, type MemoryRow } from "./types.ts";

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
const QUESTION_STEMS =
	/(?:when|where|who|what|which|how|why|time|date|几点|什么时候|哪天|哪里|谁|什么|怎么|为什么|多少)/gu;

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

export function nowIso(date: Date): string {
	return date.toISOString();
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function hygieneBatchLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(HYGIENE_BATCH_LIMIT, Math.floor(limit ?? HYGIENE_BATCH_LIMIT)));
}

export function combine(conditions: readonly (SQL | undefined)[]): SQL {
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

/** Partition query tokens into FTS5 trigram-indexable (>= 3 Unicode codepoints) and short tokens. */
export function partitionTrigramTokens(tokens: readonly string[]): {
	readonly ftsMatchQuery: string | undefined;
	readonly shortTokens: readonly string[];
	readonly trigramTokens: readonly string[];
} {
	const trigramTokens: string[] = [];
	const shortTokens: string[] = [];
	for (const token of tokens) {
		if (Array.from(token).length >= 3) {
			trigramTokens.push(token);
		} else if (token.length > 0) {
			shortTokens.push(token);
		}
	}
	const ftsMatchQuery =
		trigramTokens.length === 0
			? undefined
			: trigramTokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
	return { ftsMatchQuery, shortTokens, trigramTokens };
}

export function polarity(text: string): "negative" | "positive" {
	return /\b(?:not|never|no|dislike|dislikes|hate|hates|don't|doesn't|dont|讨厌|不喜欢|别)\b/iu.test(
		text,
	)
		? "negative"
		: "positive";
}

export function textOverlap(left: string, right: string): number {
	const leftTokens = new Set(extractMemoryTokens(left, 32));
	const rightTokens = new Set(extractMemoryTokens(right, 32));
	if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
	let shared = 0;
	for (const token of leftTokens) if (rightTokens.has(token)) shared += 1;
	return shared / Math.max(leftTokens.size, rightTokens.size);
}

function shortBigrams(text: string): Set<string> {
	const stripped = text.replace(/[^\p{L}\p{N}\p{Script=Han}]+/gu, "");
	if (stripped.length < 2) return new Set(stripped.length === 1 ? [stripped] : []);
	return new Set(
		Array.from({ length: stripped.length - 1 }, (_, index) => stripped.slice(index, index + 2)),
	);
}

export function questionOverlap(left: string, right: string): number {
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

export function parseEvidence(value: string | null): Record<string, unknown> {
	if (value === null || value.trim().length === 0) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function mergeEvidence(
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

export function snippet(text: string, limit = 160): string {
	return text.replace(/\s+/gu, " ").trim().slice(0, limit);
}

export function consolidationPromptMemory(row: MemoryRow): ConsolidationPromptMemory {
	return {
		dedupeKey: row.dedupeKey,
		id: row.id,
		kind: row.kind,
		scope: row.scope,
		subjectUserId: row.subjectUserId,
		summary: row.summary,
	};
}

export function memoryPersonKey(value: string): string {
	return value.trim().toLowerCase().normalize("NFKC");
}

export function cosine(left: readonly number[], right: readonly number[]): number {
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

export function recencyScore(updatedAt: string, now: Date): number {
	const timestamp = Date.parse(updatedAt);
	if (!Number.isFinite(timestamp)) return 0;
	const ageDays = Math.max(0, (now.getTime() - timestamp) / 86_400_000);
	return 1 / (1 + ageDays / 30);
}

export function lexicalScore(
	memory: Pick<MemoryRow, "content" | "summary">,
	tokens: readonly string[],
): number {
	if (tokens.length === 0) return 0;
	const haystack = `${memory.summary}\n${memory.content}`.toLowerCase();
	let hits = 0;
	for (const token of tokens) if (haystack.includes(token)) hits += 1;
	if (hits === 0) return 0;
	return Math.min(1, 0.55 + 0.45 * (hits / Math.max(1, Math.min(tokens.length, 6))));
}

export function pinnedValue(value: boolean | undefined): number {
	return value === true ? 1 : 0;
}

export function hashText(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

export function parseDate(value: string): string | undefined {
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
