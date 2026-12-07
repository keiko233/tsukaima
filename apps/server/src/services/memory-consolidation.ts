import { createHash } from "node:crypto";
import { clamp, uniq } from "es-toolkit";
import {
	consolidationMemoryCandidateSchema,
	emptyWarmState,
	memoryConsolidationOutputSchema,
	warmStatePayloadSchema,
	WARM_STATE_SCHEMA_VERSION,
	type ConsolidationMemoryOperation,
	type MemoryConsolidationOutput,
	type MemoryConsolidationPolicy,
	type WarmStateCommitment,
	type WarmStatePayload,
	type WarmStatePersonCard,
} from "@tsukaima/contracts";
import { isValidTimeZone, localParts } from "./schedule-time.ts";

/**
 * Pure helpers of the background semantic memory consolidation pipeline. `MemoryService` owns
 * the I/O (watermark, model call, writes); everything here is deterministic so it can be tested
 * without a database or model.
 */

export const MEMORY_CONSOLIDATION_PROMPT_VERSION = "memory-consolidate-v3";
/** Evidence key that carries the structured {@link WarmStatePayload} on a `summary` memory. */
export const WARM_STATE_EVIDENCE_KEY = "state";

/** Join key that resolves a person-card key/name/alias to its canonical `users.id`. */
export type CanonicalPersonKeyResolver = (
	key: string,
	card: Pick<WarmStatePersonCard, "name">,
) => string | undefined;

/** Bounded existing-memory row rendered into the consolidation prompt for conflict targets. */
export interface ConsolidationPromptMemory {
	readonly dedupeKey: string | null;
	readonly id: string;
	readonly kind: string;
	readonly scope: string;
	readonly subjectUserId: string | null;
	readonly summary: string;
}

const padTwoDigits = (value: number) => String(value).padStart(2, "0");

/** A model-only person key such as `name:Alice` is never a canonical identity anchor. */
export function isNamePseudoKey(key: string): boolean {
	return key.trim().toLowerCase().startsWith("name:");
}

/** Localize one ISO instant for prompt display without changing the stored UTC timestamp. */
export function formatZonedTimestamp(iso: string, timeZone?: string): string {
	const timestamp = Date.parse(iso);
	if (!Number.isFinite(timestamp)) return iso;
	if (timeZone === undefined || !isValidTimeZone(timeZone))
		return new Date(timestamp).toISOString();
	const parts = localParts(timestamp, timeZone);
	return `${String(parts.year).padStart(4, "0")}-${padTwoDigits(parts.month)}-${padTwoDigits(parts.day)} ${padTwoDigits(parts.hour)}:${padTwoDigits(parts.minute)} (${timeZone})`;
}

const META_PERSONA_OR_BANTER_NOISE_PATTERNS: readonly RegExp[] = [
	// Meta output/formatting rules directed at how every bot reply or sticker must behave.
	/(?:每条|每次|每一条).{0,10}(?:消息|回复|发言).{0,10}(?:带|配|发|加|附).{0,6}(?:表情包|表情|贴纸|颜文字)|(?:every|each)\s+(?:message|reply)\s+(?:must|should|will)\s+(?:include|have|send)\s+(?:a\s+)?sticker/iu,
	/(?:回复|说话)时?.{0,6}(?:不打句号|不用句号|用空格代替句号|每次必须分段)/u,
	// Generic AI-assistant persona leakage from ungrounded consolidation prompts.
	/(?:AI\s*助手|\bthe assistant\b|助手(?:的人设|身份|性格|角色设定|自称|被设定为)|^(?:助手|assistant)\s*(?:建议|提醒|同意|决定|承诺|需要|必须|是|叫))/iu,
];

/**
 * Guard against consolidating assistant-persona leaks or meta-formatting promises into long-term
 * memory rows or warm-state commitments.
 */
export function isMetaPersonaNoise(summary: string, content?: string): boolean {
	for (const text of [summary, content]) {
		if (text === undefined || text.trim().length === 0) continue;
		if (META_PERSONA_OR_BANTER_NOISE_PATTERNS.some((pattern) => pattern.test(text))) {
			return true;
		}
	}
	return false;
}

/** Drop obviously leaked assistant-persona or meta-formatting items from parsed consolidation JSON. */
export function sanitizeConsolidationOutput(
	output: MemoryConsolidationOutput,
): MemoryConsolidationOutput {
	return {
		memories: output.memories.filter(
			(memory) => !isMetaPersonaNoise(memory.summary, memory.content),
		),
		state: {
			...output.state,
			commitments: output.state.commitments.filter((item) => !isMetaPersonaNoise(item.text)),
		},
	};
}

/** Settled message as the consolidation pass sees it. */
export interface ConsolidationMessage {
	readonly id: string;
	readonly direction: string;
	readonly occurredAt: string;
	readonly senderDisplayName: string | null;
	readonly senderExternalId?: string | null;
	readonly senderUserId: string | null;
	readonly text: string;
}

const PHATIC_PATTERNS: readonly RegExp[] = [
	// Laughter and pure reactions.
	/^(?:[哈呵嘿嘻嗯噢哦啊呃唉诶欸草]+|h+a+(?:h+a+)*|l+o+l+|x+d+|233+|w+|66+|\?+|？+|!+|！+|\.+|。+|…+)$/iu,
	// Short confusion / acknowledgement interjections.
	/^(?:什么|啥|蛤|嗯嗯|好的?|行|ok(?:ay)?|k|收到|确实|是的?|对|真的?|笑死|绷|乐|草|what|huh|yes|no|yep|nope|sure|thanks?|thx|ty)[\s?？!！。.~～]*$/iu,
	// One or two-character reactions that carry no durable fact (but never a known content noun).
	/^(?:哈|呵|嘿|嘻|嗯|噢|哦|啊|呃|唉|诶|欸|草|啥|蛤|咦|喔|哇|呀|哎|喂)[\s?？!！。.~～]{0,3}$/u,
	// Casual jokes and back-and-forth questions with no commitment behind them.
	/^(?:你猜|然后呢|真的假的|怎么说|为什么|怎么了|在吗|在么|有事吗|吃了吗|干嘛呢|睡了吗|就这|笑死|绷不住了|离谱|好家伙|绝了|牛|厉害|6{2,}|233+)[\s?？!！。.~～]*$/iu,
	// Short small-talk questions (weather, meals, chit-chat) that carry no durable commitment.
	/^(?:今天|明天|现在)?(?:天气|吃饭|吃什么|喝什么|玩什么|干嘛|怎么样|咋样|怎么回事|为什么|怎么了|在干|在忙|睡了吗|醒了吗|吃了吗)[\p{Script=Han}]{0,4}[\s?？!！。.~～]*$/iu,
];

/**
 * Lines that should never become warm state or memories on their own: laughter, reactions,
 * bare interjections, emoji/sticker-only messages, and empty text.
 */
export function isPhaticMessage(text: string): boolean {
	const trimmed = text.replace(/\s+/gu, "").trim();
	if (trimmed.length === 0) return true;
	if (/^[\p{Extended_Pictographic}\p{Emoji_Component}\p{P}\p{S}]+$/u.test(trimmed)) return true;
	if (/^\[(?:sticker|image|face|表情|图片)[^\]]*\]$/iu.test(trimmed)) return true;
	// Short CJK reactions are covered by the curated patterns above rather than a blanket
	// length rule, so a one-word answer that names a real thing is not mistaken for filler.
	return PHATIC_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Stable identity of one consolidation batch: the first unconsolidated message. It stays the
 * same while the batch grows, so failures of "the same window" are counted together.
 */
export function consolidationBatchKey(delta: readonly ConsolidationMessage[]): string | undefined {
	const first = delta[0];
	if (first === undefined) return undefined;
	return createHash("sha256")
		.update(`${first.id}|${first.occurredAt}`, "utf8")
		.digest("hex")
		.slice(0, 24);
}

/**
 * When the debounced consolidation job should run: immediately once enough messages piled up,
 * otherwise after the idle window, but never later than `maxDelayMs` after the first pending
 * message.
 */
export function nextConsolidationRunAt(input: {
	readonly nowMs: number;
	readonly pendingMessages: number;
	readonly pendingSinceMs: number;
	readonly policy: Pick<MemoryConsolidationPolicy, "idleMs" | "maxDelayMs" | "minNewMessages">;
}): number {
	if (input.pendingMessages >= input.policy.minNewMessages) return input.nowMs;
	const idle = input.nowMs + input.policy.idleMs;
	const deadline = input.pendingSinceMs + input.policy.maxDelayMs;
	return Math.max(input.nowMs, Math.min(idle, deadline));
}

/**
 * Read the structured warm state from a `summary` memory's evidence. Pre-Batch-5 rows carry the
 * regex harvest (`topic`, `decisions`, `todos`, `openThreads`); that output is noisy by
 * construction, so it is ignored and the next pass rebuilds the state from scratch.
 */
export function parseWarmState(evidence: Record<string, unknown>): WarmStatePayload | undefined {
	const raw = evidence[WARM_STATE_EVIDENCE_KEY];
	if (raw === undefined) return undefined;
	const parsed = warmStatePayloadSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

export type ParseConsolidationOutputResult =
	| { readonly data: MemoryConsolidationOutput; readonly ok: true }
	| { readonly error: string; readonly ok: false };

const VALID_MEMORY_KINDS = new Set<string>([
	"fact",
	"preference",
	"person",
	"relationship",
	"event",
	"todo",
	"glossary",
	"style",
]);

const MEMORY_KIND_SYNONYMS: Record<
	string,
	"fact" | "preference" | "person" | "relationship" | "event" | "todo" | "glossary" | "style"
> = {
	action: "todo",
	convention: "style",
	definition: "glossary",
	detail: "fact",
	favorite: "preference",
	habit: "preference",
	identity: "person",
	info: "fact",
	information: "fact",
	interest: "preference",
	knowledge: "fact",
	note: "fact",
	observation: "fact",
	plan: "todo",
	profile: "person",
	reminder: "todo",
	rule: "style",
	setting: "fact",
	task: "todo",
	term: "glossary",
};

function normalizeMemoryKind(
	raw: unknown,
): "fact" | "preference" | "person" | "relationship" | "event" | "todo" | "glossary" | "style" {
	if (typeof raw !== "string") return "fact";
	const normalized = raw.trim().toLowerCase();
	if (VALID_MEMORY_KINDS.has(normalized)) {
		return normalized as
			| "fact"
			| "preference"
			| "person"
			| "relationship"
			| "event"
			| "todo"
			| "glossary"
			| "style";
	}
	return MEMORY_KIND_SYNONYMS[normalized] ?? "fact";
}

function normalizeMemoryOperation(raw: unknown): ConsolidationMemoryOperation {
	if (typeof raw !== "string") return "ADD";
	const normalized = raw.trim().toUpperCase();
	if (
		normalized === "UPDATE" ||
		normalized === "RESOLVE" ||
		normalized === "DELETE" ||
		normalized === "ADD"
	) {
		return normalized;
	}
	// Common model spellings for the same Mem0-style intent.
	if (normalized === "REMOVE" || normalized === "FORGET") return "DELETE";
	if (normalized === "REPLACE" || normalized === "EDIT") return "UPDATE";
	if (normalized === "COMPLETE" || normalized === "DONE" || normalized === "CLOSE") {
		return "RESOLVE";
	}
	return "ADD";
}

function normalizeCleanString(val: unknown, maxChars: number): string {
	if (typeof val === "string") return val.trim().slice(0, maxChars);
	return "";
}

function normalizeOptionalCleanString(val: unknown, maxChars: number): string | undefined {
	if (typeof val === "string") {
		const trimmed = val.trim();
		return trimmed.length > 0 ? trimmed.slice(0, maxChars) : undefined;
	}
	return undefined;
}

function normalizeCleanStringList(items: unknown, maxItems: number, maxChars: number): string[] {
	if (!Array.isArray(items)) return [];
	return items
		.map((item) => (typeof item === "string" ? item.trim() : ""))
		.filter((item) => item.length > 0)
		.map((item) => item.slice(0, maxChars))
		.slice(0, maxItems);
}

/** Extract and validate the JSON object a consolidation model returned with detailed error reporting. */
export function parseConsolidationOutputDetailed(text: string): ParseConsolidationOutputResult {
	const trimmed = text.trim();
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start === -1 || end <= start) {
		return { error: "no JSON object found in consolidation output", ok: false };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(trimmed.slice(start, end + 1));
	} catch (error) {
		return {
			error: `malformed JSON in consolidation output: ${error instanceof Error ? error.message : String(error)}`,
			ok: false,
		};
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { error: "consolidation output must be a JSON object", ok: false };
	}
	const rawRecord = raw as Record<string, unknown>;
	if (
		!("state" in rawRecord) ||
		typeof rawRecord.state !== "object" ||
		rawRecord.state === null ||
		Array.isArray(rawRecord.state)
	) {
		return { error: "consolidation output missing state object", ok: false };
	}
	const rawState = rawRecord.state as Record<string, unknown>;

	const rawPeople = Array.isArray(rawState.people) ? rawState.people : [];
	const normalizedPeople = rawPeople
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && !Array.isArray(item),
		)
		.map((item) => {
			const key = typeof item.key === "string" ? item.key.trim().slice(0, 200) : "";
			const name = typeof item.name === "string" ? item.name.trim().slice(0, 120) : "";
			if (key.length === 0 || name.length === 0 || isNamePseudoKey(key)) return undefined;
			const aliases = normalizeCleanStringList(item.aliases, 8, 120);
			const notes = normalizeCleanStringList(item.notes, 8, 240);
			const lastSeenAt = normalizeOptionalCleanString(item.lastSeenAt, 100);
			return {
				aliases,
				key,
				...(lastSeenAt === undefined ? {} : { lastSeenAt }),
				name,
				notes,
			};
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined)
		.slice(0, 100);

	const rawGlossary = Array.isArray(rawState.glossary) ? rawState.glossary : [];
	const normalizedGlossary = rawGlossary
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && !Array.isArray(item),
		)
		.map((item) => {
			const term = typeof item.term === "string" ? item.term.trim().slice(0, 80) : "";
			const meaning = typeof item.meaning === "string" ? item.meaning.trim().slice(0, 240) : "";
			if (term.length === 0 || meaning.length === 0) return undefined;
			return { meaning, term };
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined)
		.slice(0, 30);

	const rawCommitments = Array.isArray(rawState.commitments) ? rawState.commitments : [];
	const normalizedCommitments = rawCommitments
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && !Array.isArray(item),
		)
		.map((item) => {
			const key = typeof item.key === "string" ? item.key.trim().slice(0, 120) : "";
			const textValue = typeof item.text === "string" ? item.text.trim().slice(0, 240) : "";
			if (key.length === 0 || textValue.length === 0) return undefined;
			const owner = normalizeOptionalCleanString(item.owner, 200);
			const status = item.status === "done" || item.status === "cancelled" ? item.status : "open";
			const expiresAt = normalizeOptionalCleanString(item.expiresAt, 100);
			return {
				key,
				status,
				text: textValue,
				...(expiresAt === undefined ? {} : { expiresAt }),
				...(owner === undefined ? {} : { owner }),
			};
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined)
		.slice(0, 20);

	const rawAnswers = Array.isArray(rawState.answers) ? rawState.answers : [];
	const normalizedAnswers = rawAnswers
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && !Array.isArray(item),
		)
		.map((item) => {
			const key = typeof item.key === "string" ? item.key.trim().slice(0, 120) : "";
			const question = typeof item.question === "string" ? item.question.trim().slice(0, 240) : "";
			const answer = typeof item.answer === "string" ? item.answer.trim().slice(0, 400) : "";
			if (key.length === 0 || question.length === 0 || answer.length === 0) return undefined;
			const answeredAt = normalizeOptionalCleanString(item.answeredAt, 100);
			return {
				answer,
				key,
				question,
				...(answeredAt === undefined ? {} : { answeredAt }),
			};
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined)
		.slice(0, 30);

	const rawMemories = Array.isArray(rawRecord.memories) ? rawRecord.memories : [];
	const normalizedMemories = rawMemories
		.filter(
			(item): item is Record<string, unknown> =>
				typeof item === "object" && item !== null && !Array.isArray(item),
		)
		.map((item) => {
			const summary = typeof item.summary === "string" ? item.summary.trim().slice(0, 400) : "";
			if (summary.length === 0) return undefined;
			const kind = normalizeMemoryKind(item.kind);
			const content = normalizeOptionalCleanString(item.content, 1_000);
			const subject = normalizeOptionalCleanString(item.subject, 200);
			const expiresAt = normalizeOptionalCleanString(item.expiresAt, 100);
			const operation = normalizeMemoryOperation(item.operation);
			const targetMemoryId = normalizeOptionalCleanString(item.targetMemoryId, 200);
			const targetKey = normalizeOptionalCleanString(item.targetKey, 400);
			const confidence =
				typeof item.confidence === "number" && Number.isFinite(item.confidence)
					? clamp(item.confidence, 0, 1)
					: 0.6;
			const importance =
				typeof item.importance === "number" && Number.isFinite(item.importance)
					? clamp(item.importance, 0, 1)
					: 0.5;
			const candidate = {
				confidence,
				importance,
				kind,
				operation,
				summary,
				...(content === undefined ? {} : { content }),
				...(expiresAt === undefined ? {} : { expiresAt }),
				...(subject === undefined ? {} : { subject }),
				...(targetKey === undefined ? {} : { targetKey }),
				...(targetMemoryId === undefined ? {} : { targetMemoryId }),
			};
			const validated = consolidationMemoryCandidateSchema.safeParse(candidate);
			return validated.success ? validated.data : undefined;
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined)
		.slice(0, 20);

	const normalizedPayload = {
		memories: normalizedMemories,
		state: {
			answers: normalizedAnswers,
			atmosphere: normalizeCleanString(rawState.atmosphere, 400),
			commitments: normalizedCommitments,
			glossary: normalizedGlossary,
			people: normalizedPeople,
			summary: normalizeCleanString(rawState.summary, 8_000),
			topics: normalizeCleanStringList(rawState.topics, 6, 80),
		},
	};

	const parsed = memoryConsolidationOutputSchema.safeParse(normalizedPayload);
	if (parsed.success) {
		return { data: parsed.data, ok: true };
	}
	const reason = parsed.error.issues
		.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
		.join("; ");
	return { error: reason, ok: false };
}

/** Extract and validate the JSON object a consolidation model returned. */
export function parseConsolidationOutput(text: string): MemoryConsolidationOutput | undefined {
	const result = parseConsolidationOutputDetailed(text);
	return result.ok ? result.data : undefined;
}

function clip(text: string, max: number): string {
	const normalized = text.replace(/\s+/gu, " ").trim();
	return normalized.length <= max ? normalized : `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

function personKey(value: string): string {
	return value.trim().toLowerCase().normalize("NFKC");
}

/**
 * Merge-not-append: the model returns the complete merged state, and this function enforces
 * the invariants regardless of what the model did — keyed de-duplication, bounds, expiry of
 * commitments, and carrying forward person cards the model forgot to repeat.
 */
export function mergeWarmState(input: {
	readonly canonicalizePersonKey?: CanonicalPersonKeyResolver;
	readonly previous: WarmStatePayload | undefined;
	readonly next: MemoryConsolidationOutput["state"];
	readonly nowIso: string;
	readonly policy: Pick<MemoryConsolidationPolicy, "maxPersonCards" | "summaryMaxChars">;
}): WarmStatePayload {
	const previous = input.previous ?? emptyWarmState;
	const people = new Map<string, WarmStatePersonCard>();
	const canonicalCard = (card: WarmStatePersonCard): WarmStatePersonCard | undefined => {
		if (isNamePseudoKey(card.key)) return undefined;
		const canonical =
			input.canonicalizePersonKey === undefined
				? card.key.trim()
				: input.canonicalizePersonKey(card.key, card);
		if (canonical === undefined || canonical.length === 0) return undefined;
		return { ...card, key: canonical };
	};
	for (const card of previous.people) {
		const canonical = canonicalCard(card);
		if (canonical !== undefined) people.set(personKey(canonical.key), canonical);
	}
	for (const card of input.next.people) {
		const canonical = canonicalCard(card);
		if (canonical === undefined) continue;
		const key = personKey(canonical.key);
		const prior = people.get(key);
		people.set(key, {
			...canonical,
			aliases: uniq([...(prior?.aliases ?? []), ...canonical.aliases]).slice(0, 8),
			notes: canonical.notes.slice(0, 8),
			...(canonical.lastSeenAt === undefined && prior?.lastSeenAt !== undefined
				? { lastSeenAt: prior.lastSeenAt }
				: {}),
		});
	}
	const now = Date.parse(input.nowIso);
	const commitments = new Map<string, WarmStateCommitment>();
	for (const item of [...previous.commitments, ...input.next.commitments]) {
		const owner =
			item.owner === undefined || item.owner === "self" || input.canonicalizePersonKey === undefined
				? item.owner
				: input.canonicalizePersonKey(item.owner, { name: item.owner });
		commitments.set(item.key, { ...item, ...(owner === undefined ? {} : { owner }) });
	}
	const openCommitments = [...commitments.values()].filter((item) => {
		if (item.status !== "open") return false;
		if (item.expiresAt === undefined) return true;
		const expires = Date.parse(item.expiresAt);
		return !Number.isFinite(expires) || expires > now;
	});
	const answers = new Map(previous.answers.map((item) => [item.key, item]));
	for (const item of input.next.answers) answers.set(item.key, item);
	const glossary = new Map(previous.glossary.map((item) => [personKey(item.term), item]));
	for (const item of input.next.glossary) glossary.set(personKey(item.term), item);
	// Cards omitted by the model are carried forward: model omissions are usually an oversight,
	// not a deletion. The cap evicts the least recently seen cards deterministically instead.
	const orderedPeople = [...people.values()].toSorted((left, right) => {
		const leftAt = left.lastSeenAt === undefined ? 0 : Date.parse(left.lastSeenAt);
		const rightAt = right.lastSeenAt === undefined ? 0 : Date.parse(right.lastSeenAt);
		const delta = (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
		return delta === 0 ? left.key.localeCompare(right.key) : delta;
	});
	return {
		answers: [...answers.values()].slice(-30),
		atmosphere: clip(input.next.atmosphere || previous.atmosphere, 400),
		commitments: openCommitments.slice(-20),
		glossary: [...glossary.values()].slice(-30),
		people: orderedPeople.slice(0, input.policy.maxPersonCards),
		summary: clip(input.next.summary || previous.summary, input.policy.summaryMaxChars),
		topics: input.next.topics.slice(0, 6),
		version: WARM_STATE_SCHEMA_VERSION,
	};
}

/**
 * Deterministic fallback when no consolidation model is available. It deliberately does not
 * guess topics, decisions, or todos from keywords; it only refreshes who was present.
 */
export function deterministicWarmState(input: {
	readonly canonicalizePersonKey?: CanonicalPersonKeyResolver;
	readonly delta: readonly ConsolidationMessage[];
	readonly previous: WarmStatePayload | undefined;
	readonly policy: Pick<MemoryConsolidationPolicy, "maxPersonCards">;
}): WarmStatePayload {
	const previous = input.previous ?? emptyWarmState;
	const people = new Map<string, WarmStatePersonCard>();
	for (const card of previous.people) {
		if (isNamePseudoKey(card.key)) continue;
		const canonical =
			input.canonicalizePersonKey === undefined
				? card.key.trim()
				: input.canonicalizePersonKey(card.key, card);
		if (canonical === undefined || canonical.length === 0) continue;
		people.set(personKey(canonical), { ...card, key: canonical });
	}
	for (const message of input.delta) {
		if (message.direction !== "inbound") continue;
		const name = message.senderDisplayName?.trim();
		const key = message.senderUserId?.trim() || message.senderExternalId?.trim() || undefined;
		if (key === undefined || key.length === 0) continue;
		const displayName = name && name.length > 0 ? name : key;
		const canonical =
			input.canonicalizePersonKey === undefined
				? key.trim()
				: input.canonicalizePersonKey(key, { name: displayName });
		if (canonical === undefined || canonical.length === 0 || isNamePseudoKey(canonical)) continue;
		const prior = people.get(personKey(canonical));
		people.set(personKey(canonical), {
			aliases: uniq([
				...(prior?.aliases ?? []),
				...(prior?.name === displayName ? [] : [displayName]),
			])
				.filter((alias) => alias !== displayName)
				.slice(0, 8),
			key: canonical,
			lastSeenAt: message.occurredAt,
			name: displayName,
			notes: prior?.notes ?? [],
		});
	}
	return {
		...previous,
		people: [...people.values()].slice(-input.policy.maxPersonCards),
		version: WARM_STATE_SCHEMA_VERSION,
	};
}

/**
 * Model input for one consolidation pass. The editable instructions come first; the output
 * contract is appended by the host so prompt edits cannot break parsing.
 */
export function renderConsolidationPrompt(input: {
	readonly existingMemories?: readonly ConsolidationPromptMemory[] | undefined;
	readonly chatKind: string;
	readonly delta: readonly ConsolidationMessage[];
	readonly instructions: string;
	readonly nowIso: string;
	readonly openTodos?: readonly ConsolidationPromptMemory[] | undefined;
	readonly personaName?: string | undefined;
	readonly previous: WarmStatePayload | undefined;
	readonly policy: Pick<MemoryConsolidationPolicy, "maxPersonCards" | "summaryMaxChars">;
	readonly timeZone?: string | undefined;
}): string {
	const selfLabel = input.personaName?.trim() || "(assistant)";
	const transcript = input.delta
		.filter((message) => message.text.trim().length > 0)
		.map((message) => {
			const id = message.senderUserId?.trim() || message.senderExternalId?.trim() || null;
			const speaker =
				message.direction === "outbound"
					? selfLabel
					: `${message.senderDisplayName?.trim() || "Unknown"}${id === null ? "" : ` <${id}>`}`;
			return `[${formatZonedTimestamp(message.occurredAt, input.timeZone)}] ${speaker}: ${clip(message.text, 500)}`;
		})
		.join("\n");
	const renderMemoryRef = (memory: ConsolidationPromptMemory): string =>
		`- [id:${memory.id}] [${memory.scope}/${memory.kind}]${memory.dedupeKey === null ? "" : ` [key:${memory.dedupeKey}]`}${memory.subjectUserId === null ? "" : ` [subject:${memory.subjectUserId}]`} ${clip(memory.summary, 300)}`;
	const existingMemories = (input.existingMemories ?? []).map(renderMemoryRef).join("\n");
	const openTodos = (input.openTodos ?? []).map(renderMemoryRef).join("\n");
	// The schema version is host bookkeeping; `undefined` drops it from the serialized state.
	const previousState = { ...(input.previous ?? emptyWarmState), version: undefined };
	return [
		input.instructions.trim(),
		"",
		"Output contract:",
		'Return ONLY one JSON object: {"state": {...}, "memories": [...]}.',
		`- state is the COMPLETE merged state (not a diff) with: summary (<= ${input.policy.summaryMaxChars} chars), topics (<= 6 short strings), people (<= ${input.policy.maxPersonCards} cards: key, name, aliases, notes, lastSeenAt), atmosphere, glossary (term, meaning), commitments (key, text, owner, status open|done|cancelled, expiresAt ISO), answers (key, question, answer, answeredAt).`,
		"- glossary is the room's shared vocabulary: memes, slang, abbreviations, inside jokes, and recurring catchphrases. Keep every term from <previous-state> that is still in use, and add terms the new messages introduced, explained, or clearly reused. meaning must say what the term actually refers to and how it is used here, not just repeat the term. A term first seen inside a joke still belongs in glossary; what stays out is the joke's literal content.",
		"- Person card keys: use the unique canonical <id> shown after a speaker name (the users.id value, or a platform id the host can resolve to it). Never use a display name or nickname as a key; never use name:<display name>. If no <id> is present, do not create a person card. Never invent keys.",
		"- memories: durable facts worth remembering beyond this chat window: kind (fact|preference|person|relationship|event|todo|glossary|style), summary, optional content, optional subject (unique <id> of the person, NEVER a nickname or display name), confidence 0..1, importance 0..1, optional expiresAt.",
		'- Conflict resolution: set operation to ADD for a genuinely new memory, UPDATE (with targetMemoryId or targetKey from the lists below) to rewrite an existing memory in place when it is a duplicate or a newer version of the same fact/preference, RESOLVE (target a todo) when a todo was completed or cancelled (state "completed" or "cancelled" in content/summary), and DELETE when the user explicitly asks to forget/remove an existing memory.',
		"- For UPDATE/RESOLVE/DELETE, copy targetMemoryId or targetKey exactly from the existing lists below; never invent ids. If no target is listed, use ADD. Low-confidence ambiguous conflicts are held for review.",
		`- Never rewrite or record the bot's (${selfLabel}) own persona, identity, aliases, reply-style/punctuation/sticker-frequency promises, or playful fictional boasts as facts or open commitments. Brief teasing/banter is not a fact either, but the slang or meme it runs on is glossary.`,
		"- Use kind='glossary' memories for terms worth recalling outside this window (widely used internet slang, memes the room keeps referencing). Do not duplicate a term that state.glossary already carries.",
		"- Return an empty memories array when nothing durable was said.",
		"",
		`Chat kind: ${input.chatKind}. Current time: ${formatZonedTimestamp(input.nowIso, input.timeZone)}.`,
		"<previous-state>",
		JSON.stringify(previousState),
		"</previous-state>",
		"<existing-memories>",
		existingMemories,
		"</existing-memories>",
		"<open-todos>",
		openTodos,
		"</open-todos>",
		"<new-messages>",
		transcript,
		"</new-messages>",
	].join("\n");
}

/**
 * Compact, model-facing rendering of the warm state for the ephemeral turn context. Lines are
 * clipped and capped so one stale note or glossary list cannot eat the turn budget; person
 * cards of the current speakers come first, then the rest by most recent activity.
 */
export function renderWarmStateLines(
	state: WarmStatePayload,
	options: {
		readonly maxLineChars?: number;
		readonly preferredPersonKeys?: readonly string[];
	} = {},
): string[] {
	const maxLineChars = Math.max(40, options.maxLineChars ?? 600);
	const lines: string[] = [];
	const add = (line: string) => {
		lines.push(clip(line, maxLineChars));
	};
	if (state.summary.length > 0) add(`- So far: ${state.summary}`);
	if (state.topics.length > 0) add(`- Topics: ${state.topics.join(", ")}`);
	if (state.atmosphere.length > 0) add(`- Room: ${state.atmosphere}`);
	const preferred = new Set((options.preferredPersonKeys ?? []).map(personKey));
	const people = state.people.toSorted((left, right) => {
		const leftPreferred =
			preferred.has(personKey(left.key)) || preferred.has(personKey(left.name)) ? 1 : 0;
		const rightPreferred =
			preferred.has(personKey(right.key)) || preferred.has(personKey(right.name)) ? 1 : 0;
		if (leftPreferred !== rightPreferred) return rightPreferred - leftPreferred;
		const leftAt = left.lastSeenAt === undefined ? 0 : Date.parse(left.lastSeenAt);
		const rightAt = right.lastSeenAt === undefined ? 0 : Date.parse(right.lastSeenAt);
		const delta = (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
		return delta === 0 ? left.key.localeCompare(right.key) : delta;
	});
	for (const card of people) {
		if (card.notes.length === 0) continue;
		const idSuffix =
			card.key && card.key !== card.name && !card.key.startsWith("name:") ? ` (${card.key})` : "";
		add(`- ${card.name}${idSuffix}: ${card.notes.join("; ")}`);
	}
	const open = state.commitments.filter((item) => item.status === "open");
	if (open.length > 0) {
		add(`- Open commitments: ${open.map((item) => item.text).join("; ")}`);
	}
	if (state.glossary.length > 0) {
		add(`- Glossary: ${state.glossary.map((item) => `${item.term} = ${item.meaning}`).join("; ")}`);
	}
	return lines;
}
