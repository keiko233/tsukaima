import { createHash } from "node:crypto";
import { clamp } from "es-toolkit";
import {
	consolidationMemoryCandidateSchema,
	memoryConsolidationOutputSchema,
	warmStatePayloadSchema,
	type ConsolidationMemoryOperation,
	type MemoryConsolidationOutput,
	type MemoryConsolidationPolicy,
	type WarmStatePayload,
} from "@tsukaima/contracts";
import { isValidTimeZone, localParts } from "../schedule-time.ts";
import { normalizeRelativeTemporalAnchors } from "./temporal-anchors.ts";

export const MEMORY_CONSOLIDATION_PROMPT_VERSION = "memory-consolidate-v3";
/** Evidence key that carries the structured {@link WarmStatePayload} on a `summary` memory. */
export const WARM_STATE_EVIDENCE_KEY = "state";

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

export type ParseConsolidationOutputResult =
	| { readonly data: MemoryConsolidationOutput; readonly ok: true }
	| { readonly error: string; readonly ok: false };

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
	/(?:每条|每次|每一条).{0,10}(?:消息|回复|发言).{0,10}(?:带|配|发|加|附).{0,6}(?:表情包|表情|贴纸|颜文字)|(?:every|each)\s+(?:message|reply)\s+(?:must|should|will)\s+(?:include|have|send)\s+(?:a\s+)?sticker/iu,
	/(?:回复|说话)时?.{0,6}(?:不打句号|不用句号|用空格代替句号|每次必须分段)/u,
	/(?:AI\s*助手|\bthe assistant\b|助手(?:的人设|身份|性格|角色设定|自称|被设定为)|^(?:助手|assistant)\s*(?:建议|提醒|同意|决定|承诺|需要|必须|是|叫))/iu,
];

/**
 * Guard against background auto-consolidation persisting leaked AI-assistant persona text or
 * joking meta-formatting banter into long-term memory rows or warm-state commitments.
 * Explicit user/admin standing style preferences are written intentionally via Memory VFS
 * (`/global/style/...`) and do not pass through this background banter filter.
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
	options: {
		readonly referenceDate?: Date | undefined;
		readonly timeZone?: string | undefined;
	} = {},
): MemoryConsolidationOutput {
	const anchor = options.referenceDate;
	const normalize = (value: string) =>
		anchor === undefined
			? value
			: normalizeRelativeTemporalAnchors(value, anchor, options.timeZone);
	return {
		memories: output.memories
			.filter((memory) => !isMetaPersonaNoise(memory.summary, memory.content))
			.map((memory) => ({
				...memory,
				...(memory.content === undefined ? {} : { content: normalize(memory.content) }),
				summary: normalize(memory.summary),
			})),
		state: {
			...output.state,
			commitments: output.state.commitments
				.filter((item) => !isMetaPersonaNoise(item.text))
				.map((item) => ({ ...item, text: normalize(item.text) })),
		},
	};
}

const PHATIC_PATTERNS: readonly RegExp[] = [
	/^(?:[哈呵嘿嘻嗯噢哦啊呃唉诶欸草]+|h+a+(?:h+a+)*|l+o+l+|x+d+|233+|w+|66+|\?+|？+|!+|！+|\.+|。+|…+)$/iu,
	/^(?:什么|啥|蛤|嗯嗯|好的?|行|ok(?:ay)?|k|收到|确实|是的?|对|真的?|笑死|绷|乐|草|what|huh|yes|no|yep|nope|sure|thanks?|thx|ty)[\s?？!！。.~～]*$/iu,
	/^(?:哈|呵|嘿|嘻|嗯|噢|哦|啊|呃|唉|诶|欸|草|啥|蛤|咦|喔|哇|呀|哎|喂)[\s?？!！。.~～]{0,3}$/u,
	/^(?:你猜|然后呢|真的假的|怎么说|为什么|怎么了|在吗|在么|有事吗|吃了吗|干嘛呢|睡了吗|就这|笑死|绷不住了|离谱|好家伙|绝了|牛|厉害|6{2,}|233+)[\s?？!！。.~～]*$/iu,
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

type CanonicalMemoryKind =
	| "fact"
	| "preference"
	| "person"
	| "relationship"
	| "event"
	| "todo"
	| "glossary"
	| "style";

const MEMORY_KIND_SYNONYMS: Record<string, CanonicalMemoryKind> = {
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

function normalizeMemoryKind(raw: unknown): CanonicalMemoryKind {
	if (typeof raw !== "string") return "fact";
	const normalized = raw.trim().toLowerCase();
	if (VALID_MEMORY_KINDS.has(normalized)) return normalized as CanonicalMemoryKind;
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
	if (parsed.success) return { data: parsed.data, ok: true };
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
