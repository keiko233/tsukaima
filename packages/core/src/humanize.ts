import type { OutboundEmojiPolicy } from "@tsukaima/contracts";
import { sanitizeOutboundEmojiText } from "./emoji-guard.ts";
import type { ConversationPacingPolicy } from "@tsukaima/contracts";
import { boundedReplyDelayMs, splitOnNewlines } from "./output-pacing.ts";

/** Prompt injected into a bounded single-retry rewrite when severe repetition is detected. */
export const REPETITION_REWRITE_PROMPT =
	"Your previous draft repeated overused catchphrases or verbal ticks. Rewrite it once naturally in character without those phrases and without explaining the rewrite.";

/** Prompt for a bounded single-retry rewrite when the reply shape is stuck in a template. */
export const RHYTHM_REWRITE_PROMPT =
	"Your previous draft fell into a rigid line template (the same short opening, closing, or line count as recent replies). Rewrite it once naturally in character and vary the shape to fit the moment. Keep every fact and content point; never delete content lines just to change the number of lines, and do not explain the rewrite.";

export interface OverusedPhrase {
	readonly count: number;
	readonly phrase: string;
}

export interface OverusedPhraseReport {
	readonly avoidListText?: string;
	readonly phrases: readonly OverusedPhrase[];
	/** True when at least one phrase is severely overused (threshold + 2 or multiple phrases). */
	readonly severe: boolean;
}

export interface DetectOverusedPhrasesOptions {
	/** Maximum phrases included in the dynamic avoid-list. Defaults to 6. */
	readonly maxPhrases?: number;
	/** Minimum reply appearances to flag a phrase. Defaults to 3. */
	readonly threshold?: number;
}

/** Punctuation/whitespace used to split clauses and normalize phrase candidates. */
const CLAUSE_SPLIT = /[\r\n。！？!?…~～,，、;；:：()（）[\]【】「」『』"“”'‘’]+/u;
const EDGE_TRIM = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const CJK_CHAR = /\p{Script=Han}/u;
const CJK_RUN = /\p{Script=Han}{3,}/gu;
/** Fenced code blocks are quoted material: never learn catchphrases or sanitize inside them. */
const FENCED_CODE = /```[\s\S]*?```|~~~[\s\S]*?~~~/gu;

/**
 * Extract normalized opener, closer, and short clause candidates from one assistant reply.
 * Each reply contributes each unique candidate at most once so frequency counts distinct replies.
 */
export function extractPhraseCandidates(replyText: string): string[] {
	const cleaned = replyText.replace(FENCED_CODE, "\n").trim();
	if (cleaned.length === 0) return [];
	const candidates = new Set<string>();
	const add = (raw: string) => {
		const value = raw.replace(EDGE_TRIM, "").replace(/\s+/gu, " ").trim().toLowerCase();
		if (value.length < 2 || value.length > 24) return;
		candidates.add(value);
	};

	const clauses = cleaned
		.split(CLAUSE_SPLIT)
		.map((part) => part.replace(EDGE_TRIM, "").trim())
		.filter((part) => part.length >= 2);

	for (const clause of clauses) {
		// Short standalone clauses (e.g. "哈哈", "确实", "没关系", "honestly") are strong tick signals.
		if (clause.length <= 12) add(clause);
		if (CJK_CHAR.test(clause)) {
			// Capture leading 2..4 CJK char openers (e.g. "怎么说呢", "我觉得").
			const prefix = /^[\p{Script=Han}]{2,4}/u.exec(clause);
			if (prefix !== null) add(prefix[0]);
			// CJK has no word boundaries, so a catchphrase can sit anywhere in the clause. Short
			// 3..4 char n-grams catch those while the frequency threshold filters ordinary words.
			clause.replace(CJK_RUN, (run) => {
				const maxLength = Math.min(4, run.length);
				for (let length = 3; length <= maxLength; length += 1) {
					for (let start = 0; start + length <= run.length; start += 1) {
						add(run.slice(start, start + length));
					}
				}
				return run;
			});
		} else {
			// Capture leading 1..3 space-separated English words.
			const words = clause.split(/\s+/u).filter((word) => word.length > 0);
			if (words.length >= 2) add(words.slice(0, 2).join(" "));
			if (words.length >= 3) add(words.slice(0, 3).join(" "));
		}
	}

	return [...candidates];
}

/**
 * Detect overused catchphrases and verbal ticks across recent bot replies for one conversation.
 *
 * Candidates come from distinct replies, so one long reply cannot flag itself. CJK clauses
 * contribute 3..4 char n-grams and English clauses contribute leading word groups; ranked
 * candidates then drop shorter substrings already covered by a longer phrase with the same
 * or higher count.
 */
export function detectOverusedPhrases(
	recentBotReplies: readonly string[],
	options: DetectOverusedPhrasesOptions = {},
): OverusedPhraseReport {
	const threshold = Math.max(2, options.threshold ?? 3);
	const maxPhrases = Math.max(1, options.maxPhrases ?? 6);
	if (recentBotReplies.length < threshold) {
		return { phrases: [], severe: false };
	}

	const counts = new Map<string, number>();
	for (const reply of recentBotReplies) {
		for (const candidate of extractPhraseCandidates(reply)) {
			counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
		}
	}

	const ranked = [...counts.entries()]
		.filter(([, count]) => count >= threshold)
		.toSorted((left, right) => right[1] - left[1] || right[0].length - left[0].length)
		.map(([phrase, count]) => ({ count, phrase }));

	// Deduplicate substrings when a longer phrase already covers the same or higher count.
	const phrases: OverusedPhrase[] = [];
	for (const item of ranked) {
		const subsumed = phrases.some(
			(kept) => kept.phrase.includes(item.phrase) && kept.count >= item.count,
		);
		if (subsumed) continue;
		phrases.push(item);
		if (phrases.length >= maxPhrases) break;
	}

	if (phrases.length === 0) return { phrases: [], severe: false };
	const severe = phrases.length >= 2 || phrases.some((entry) => entry.count >= threshold + 2);
	const avoidListText = formatAvoidListNudge(phrases);
	return {
		...(avoidListText === undefined ? {} : { avoidListText }),
		phrases,
		severe,
	};
}

/** Render a compact dynamic avoid-list for ephemeral turn context. */
export function formatAvoidListNudge(phrases: readonly OverusedPhrase[]): string | undefined {
	if (phrases.length === 0) return undefined;
	const list = phrases.map((entry) => `"${entry.phrase}"`).join(", ");
	return `Style note: you have used these phrases repeatedly in recent replies — avoid them this turn and phrase naturally: ${list}.`;
}

/** Check whether a newly generated reply still hits the overused avoid-list. */
export function needsRepetitionRewrite(
	replyText: string,
	overused: readonly OverusedPhrase[],
): { readonly matched: readonly string[]; readonly rewrite: boolean } {
	if (overused.length === 0 || replyText.trim().length === 0) {
		return { matched: [], rewrite: false };
	}
	const lower = replyText.toLowerCase();
	const matched = overused
		.map((entry) => entry.phrase)
		.filter((phrase) => lower.includes(phrase.toLowerCase()));
	return { matched, rewrite: matched.length > 0 };
}

export interface RhythmReport {
	readonly nudgeText?: string;
	readonly pattern: readonly number[];
	readonly rigid: boolean;
	/** Structural signal behind a rigid verdict; present only when `rigid` is true. */
	readonly shape?: "fixed-lines" | "repeated-opener" | "repeated-closer";
}

export interface DetectRigidRhythmOptions {
	/** Replies inspected for a trailing template run; at most the latest 3 are required. Defaults to 4. */
	readonly window?: number;
}

/** Count chat bubbles a reply produces when split on newlines (preserving fenced code blocks). */
export function countReplyBubbles(text: string): number {
	return splitOnNewlines(text).length;
}

/** Extract a short structural opener or closer signature from one reply. */
function rhythmSignature(text: string, edge: "opener" | "closer"): string | undefined {
	const units = splitOnNewlines(text);
	const unit = edge === "opener" ? units[0] : units.at(-1);
	if (unit === undefined || unit.includes("\n")) return undefined;
	const value = unit.replace(EDGE_TRIM, "").replace(/\s+/gu, " ").trim();
	if (value.length < 2) return undefined;
	if (CJK_CHAR.test(value)) {
		const match =
			edge === "opener"
				? /^[\p{Script=Han}]{2,4}/u.exec(value)
				: /[\p{Script=Han}]{2,4}$/u.exec(value);
		return match?.[0]?.toLocaleLowerCase();
	}
	const words = value
		.toLocaleLowerCase()
		.split(/\s+/u)
		.filter((word) => word.length > 0);
	if (words.length >= 2) {
		return (edge === "opener" ? words.slice(0, 2) : words.slice(-2)).join(" ");
	}
	const only = words[0];
	return only !== undefined && only.length >= 4 ? only : undefined;
}

function trailingEqualRun<T>(values: readonly (T | undefined)[]):
	| {
			readonly length: number;
			readonly value: T;
	  }
	| undefined {
	const last = values.at(-1);
	if (last === undefined) return undefined;
	let length = 1;
	for (let index = values.length - 2; index >= 0; index -= 1) {
		if (values[index] !== last) break;
		length += 1;
	}
	return { length, value: last };
}

/**
 * Track recent reply bubble counts and emit a light variety nudge when consecutive replies fall
 * into a mechanically identical pattern (e.g. `[2, 2, 2]`), or when the latest replies reuse the
 * same opener/closer. The check looks at the trailing run so one varied reply already clears it.
 */
export function detectRigidRhythm(
	recentBotReplies: readonly string[],
	options: DetectRigidRhythmOptions = {},
): RhythmReport {
	const window = Math.max(2, options.window ?? 4);
	const slice = recentBotReplies.slice(-window);
	const counts = slice.map(countReplyBubbles);
	const pattern = counts.filter((count) => count > 0);
	const minimumRun = Math.min(window, 3);
	if (pattern.length < minimumRun) {
		return { pattern, rigid: false };
	}

	const lineRun = trailingEqualRun(counts);
	if (lineRun !== undefined && lineRun.value > 1 && lineRun.length >= minimumRun) {
		return {
			nudgeText: `Rhythm note: your last ${lineRun.length} replies all used ${lineRun.value} messages; vary the line count naturally between a single line, multiple lines, or a short reaction instead of keeping a fixed format.`,
			pattern,
			rigid: true,
			shape: "fixed-lines",
		};
	}

	const openerRun = trailingEqualRun(slice.map((reply) => rhythmSignature(reply, "opener")));
	const closerRun = trailingEqualRun(slice.map((reply) => rhythmSignature(reply, "closer")));
	const repeatedEdge =
		openerRun !== undefined && openerRun.length >= minimumRun
			? ({ edge: "opener", run: openerRun } as const)
			: closerRun !== undefined && closerRun.length >= minimumRun
				? ({ edge: "closer", run: closerRun } as const)
				: undefined;
	if (repeatedEdge === undefined) {
		return { pattern, rigid: false };
	}
	const edgeText = repeatedEdge.edge === "opener" ? "start" : "end";
	return {
		nudgeText: `Rhythm note: your last ${repeatedEdge.run.length} replies all ${edgeText} the same way; vary your ${repeatedEdge.edge} and overall format naturally instead of following a template.`,
		pattern,
		rigid: true,
		shape: repeatedEdge.edge === "opener" ? "repeated-opener" : "repeated-closer",
	};
}

export interface MetaLeakSanitizeResult {
	readonly modified: boolean;
	readonly stripped: readonly string[];
	readonly text: string;
}

interface MetaLeakRule {
	readonly name: string;
	readonly pattern: RegExp;
}

/** Internal ephemeral-context section names rendered as tags by `renderTurnContextBlock`. */
const EPHEMERAL_SECTION_NAMES =
	"clock|observation|memories|cross-session|consistency|style-avoid|rhythm-nudge|participation|prompt-hooks|cue|stickers|onebot-admin";

/**
 * Outbound meta-leak patterns stripped before channel delivery.
 *
 * Deliberately excludes bare prose mentions of `TSUKAIMA_LURK` (which Batch 2 tests verify are
 * preserved when discussed in prose; standalone `TSUKAIMA_LURK` is handled earlier by
 * `extractLurkMarker`). Fenced code blocks are preserved verbatim by the scanner below so a
 * template example or provider-tag snippet the model intentionally quotes stays intact.
 */
const META_LEAK_RULES: readonly MetaLeakRule[] = [
	{
		name: "turn-context-block",
		pattern: /<turn-context\b[^>]*>[\s\S]*?<\/turn-context>/giu,
	},
	{
		name: "turn-context-tag",
		pattern: /<\/?turn-context\b[^>]*>/giu,
	},
	{
		name: "system-reminder-block",
		pattern: /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu,
	},
	{
		name: "tool-error-block",
		pattern: /<error\b[^>]*>[\s\S]*?(?:<\/error\s*>|$)/giu,
	},
	{
		name: "thinking-block",
		pattern:
			/<(think|thought|thinking)(?::[^>\s]+)?\b[^>]*>[\s\S]*?(?:<\/\1(?::[^>\s]+)?\s*>|$)/giu,
	},
	{
		name: "thinking-unopened-prefix",
		pattern: /^[\s\S]*?<\/(?:think|thought|thinking)(?::[^>\s]+)?\s*>/iu,
	},
	{
		name: "thinking-tag",
		pattern: /<\/?(?:think|thought|thinking)(?::[^>\s]+)?\b[^>]*>/giu,
	},
	{
		name: "internal-template-token",
		pattern:
			/\{\{\s*(?:system|persona|user|assistant|turn_context|context|memory|memories|clock|prompt_hooks)\s*\}\}/giu,
	},
	{
		name: "proactive-control-token",
		pattern: /(?:^|\s)(?:__SKIP__|__LURK__|\[\[schedule-later(?:\s+[^\]]+)?\]\])(?=$|\s)/gu,
	},
	{
		name: "ephemeral-section-block",
		pattern: new RegExp(
			`<(${EPHEMERAL_SECTION_NAMES})\\b[^>]*>[\\s\\S]*?</(?:${EPHEMERAL_SECTION_NAMES})>`,
			"giu",
		),
	},
	{
		name: "ephemeral-section-tag",
		pattern: new RegExp(`</?(?:${EPHEMERAL_SECTION_NAMES})\\b[^>]*>`, "giu"),
	},
	{
		name: "provider-chat-template-token",
		pattern:
			/<\|(?:im_start|im_end|assistant|system|user|endoftext)\|>(?:\s*(?:assistant|system|user))?/giu,
	},
	{
		name: "internal-double-brace-placeholder",
		pattern: /\{\{\s*[^{}\n]{1,64}\s*\}\}/gu,
	},
	{
		name: "conversation-trigger-preamble",
		pattern: /^Conversation trigger:[^\n]*(?:\n|$)/gmu,
	},
	{
		name: "style-or-rhythm-note-echo",
		pattern: /^(?:Style|Rhythm) note:[^\n]*(?:\n|$)/gmu,
	},
	{
		name: "harness-instruction-echo",
		pattern: /^Never explain these markers\. Never send them to the chat\.\s*(?:\n|$)/gmu,
	},
	{
		name: "self-check-draft-leak",
		pattern:
			/^(?:标点[:：]\s*(?:用空格|不[打用加]?句号|不用标点|不加标点)[^\n]*|(?:标点|排版|格式|语气|人设|字数)(?:自检|检查|规范|要点|草稿)[:：][^\n]*)(?:\n|$)/gmu,
	},
	{
		name: "chat-transcript-line-leak",
		pattern:
			/^\[\d{2}:\d{2}\]\s+(?:[^\n()]{1,64}\([A-Za-z0-9_-]{3,}\)(?:\s+\[(?:reply(?:\s+to\s+[^\]]*)?|msg:[^\]]+)\])*|[^\n[\]]{1,64}\s+\[msg:[^\]]+\]|(?:you|Tsukaima)(?:\s+\[(?:reply(?:\s+to\s+[^\]]*)?|msg:[^\]]+)\])*)\s*[:：][^\n]*(?:\n|$)/gmu,
	},
];

function sanitizeSegment(text: string): { changed: boolean; names: string[]; text: string } {
	let current = text;
	const names: string[] = [];
	for (const rule of META_LEAK_RULES) {
		const next = current.replace(rule.pattern, (match) => {
			// Preserve a single separating space when a token sat between two words.
			return /^\s.*\s$/u.test(match) ? " " : "";
		});
		if (next !== current) {
			names.push(rule.name);
			current = next;
		}
	}
	if (names.length === 0) return { changed: false, names, text };
	const normalized = current
		.replace(/[ \t]{2,}/gu, " ")
		.replace(/[ \t]+\n/gu, "\n")
		.replace(/\n[ \t]+/gu, "\n")
		.replace(/\n{3,}/gu, "\n\n");
	return { changed: true, names, text: normalized };
}

/**
 * Opening thinking tag outside fenced code blocks. Used by the top-level scanner so a fenced
 * code block embedded inside `<think>...</think>` is stripped with the thinking block rather than
 * splitting the tag pair and leaking its contents.
 */
const THINKING_OPEN_TAG = /<(think|thought|thinking)(?::[^>\s]+)?\b[^>]*>/iu;

/**
 * Strip leaked internal template tags, placeholder tokens, and harness instruction echoes from
 * outbound assistant text before channel delivery.
 *
 * Fenced code blocks are kept byte-for-byte: a model quoting a template example, an XML snippet,
 * or a provider tag inside code is showing the user code, not leaking its own prompt. Only prose
 * outside fences is scanned, and the surrounding whitespace is normalized without touching the
 * fence content. Thinking blocks whose opening tag appears outside a fence are stripped in full
 * even when they contain fenced code blocks or are left unclosed at end-of-message.
 */
export function sanitizeOutboundMetaLeaks(text: string): MetaLeakSanitizeResult {
	if (text.length === 0) return { modified: false, stripped: [], text };
	const stripped = new Set<string>();
	let changed = false;
	let cursor = 0;
	const parts: string[] = [];

	const pushProse = (prose: string) => {
		if (prose.length === 0) return;
		const result = sanitizeSegment(prose);
		parts.push(result.text);
		if (result.changed) {
			changed = true;
			for (const name of result.names) stripped.add(name);
		}
	};

	while (cursor < text.length) {
		const slice = text.slice(cursor);
		const fenceMatch = new RegExp(FENCED_CODE.source, "u").exec(slice);
		const thinkMatch = THINKING_OPEN_TAG.exec(slice);
		const fenceIndex = fenceMatch?.index ?? Number.POSITIVE_INFINITY;
		const thinkIndex = thinkMatch?.index ?? Number.POSITIVE_INFINITY;

		if (fenceIndex === Number.POSITIVE_INFINITY && thinkIndex === Number.POSITIVE_INFINITY) {
			pushProse(slice);
			break;
		}

		if (thinkIndex < fenceIndex && thinkMatch !== null) {
			pushProse(slice.slice(0, thinkIndex));
			const tagName = thinkMatch[1] ?? "think";
			const afterOpen = cursor + thinkIndex + thinkMatch[0].length;
			const closePattern = new RegExp(`<\\/${tagName}(?::[^>\\s]+)?\\s*>`, "iu");
			const closeMatch = closePattern.exec(text.slice(afterOpen));
			changed = true;
			stripped.add("thinking-block");
			cursor =
				closeMatch === null ? text.length : afterOpen + closeMatch.index + closeMatch[0].length;
			continue;
		}

		if (fenceMatch !== null) {
			pushProse(slice.slice(0, fenceIndex));
			parts.push(fenceMatch[0]);
			cursor += fenceIndex + fenceMatch[0].length;
		}
	}

	if (!changed) return { modified: false, stripped: [], text };
	return {
		modified: true,
		stripped: [...stripped],
		text: parts
			.join("")
			.replace(/\n{3,}/gu, "\n\n")
			.trim(),
	};
}

export interface ShapedReplyDelayInput {
	readonly delayCurveEnabled: boolean;
	readonly nowMs: number;
	readonly pacing: ConversationPacingPolicy;
	readonly random?: () => number;
	readonly textLength: number;
	readonly timeZone?: string;
}

function localHourOf(nowMs: number, timeZone?: string): number {
	if (timeZone !== undefined) {
		try {
			const formatted = new Intl.DateTimeFormat("en-US", {
				hour: "numeric",
				hour12: false,
				timeZone,
			}).format(new Date(nowMs));
			const parsed = Number.parseInt(formatted, 10);
			if (Number.isFinite(parsed)) return parsed % 24;
		} catch {
			// Fall back to local process clock when timezone is invalid.
		}
	}
	return new Date(nowMs).getHours();
}

/**
 * Hour- and length-shaped human reply delay curve, strictly bounded by `pacing.replyDelayMaxMs`.
 *
 * - Disabled (`pacing.replyDelayEnabled === false` or `replyDelayMaxMs <= 0`) -> `0` so tests stay fast.
 * - Curve disabled (`delayCurveEnabled === false`) -> existing uniform `boundedReplyDelayMs`.
 * - Curve enabled -> combines a saturating length factor (short reply -> faster, long reply -> slower)
 *   with a time-of-day factor (late night slightly slower) and mild jitter, always clamped to
 *   `[0, pacing.replyDelayMaxMs]`.
 */
export function shapedReplyDelayMs(input: ShapedReplyDelayInput): number {
	const { pacing, delayCurveEnabled } = input;
	if (!pacing.replyDelayEnabled || pacing.replyDelayMaxMs <= 0) return 0;
	const random = input.random ?? Math.random;
	if (!delayCurveEnabled) {
		return boundedReplyDelayMs(pacing, random);
	}
	const maxMs = pacing.replyDelayMaxMs;
	const length = Math.max(0, input.textLength);
	// Smoothly scales from ~0.25 of max for tiny replies up to ~0.92 for ~120+ char replies.
	const lengthFactor = 0.25 + 0.67 * Math.min(1, length / 120);
	const hour = localHourOf(input.nowMs, input.timeZone);
	const hourFactor = hour >= 0 && hour < 7 ? 1.25 : hour >= 7 && hour < 9 ? 1.1 : 1.0;
	const jitter = 0.85 + 0.3 * Math.max(0, Math.min(1, random()));
	return Math.max(0, Math.min(maxMs, Math.round(maxMs * lengthFactor * hourFactor * jitter)));
}

const META_REPORT_FILLER_PREFIX = String.raw`(?:(?:好的?|好了|嗯|行|ok|okay|done)[,，.。\s]+)?`;

const THIRD_PERSON_SEND_REPORT = new RegExp(
	`^${META_REPORT_FILLER_PREFIX}(?:(?:我)?(?:已|已经)(?:帮你|替你|为你)?(?:把[^，。！？\\n]{0,30})?(?:发|发送|转|转发|回|回复|传|送)(?:过去)?(?:给|到)(?:她|他|它|对方|群里|群|那[边里]|用户|主人|老板|管理员)|(?:i(?:'ve| have)\\s+)?(?:already\\s+)?(?:sent|forwarded|replied|delivered)(?:\\s+(?:it|that|this|the\\s+(?:message|reply|screenshot|image|file)))?\\s+to\\s+(?:her|him|them|the\\s+(?:user|group|chat|recipient)))`,
	"iu",
);

const STANDALONE_SEND_ACK = new RegExp(
	`^${META_REPORT_FILLER_PREFIX}(?:(?:消息|回复|内容|结果|截图|图片|文件)?(?:已|已经)?(?:成功)?(?:发送|发出|送达|发过去|发好|发完|传过去)(?:了|啦)?[。！!.]*|(?:(?:the\\s+)?(?:message|reply|response|screenshot|image|file)\\s+(?:has\\s+been\\s+|was\\s+)?)?(?:already\\s+)?sent[.!]*)$`,
	"iu",
);

/**
 * Detect internal post-tool-send status reports (e.g. "已发给她了，顺便附了张桌面截图作证据。" or
 * "消息已发送。") that the model occasionally emits as its final turn text after a channel send tool
 * already delivered to the current conversation.
 */
export function isPostSendMetaReport(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0) return false;
	return THIRD_PERSON_SEND_REPORT.test(trimmed) || STANDALONE_SEND_ACK.test(trimmed);
}

/** True when outbound parts contain no media and their combined text is a post-send meta-report. */
export function isPostSendMetaReportParts(
	parts: readonly { readonly type: string; readonly text?: string }[],
): boolean {
	if (parts.some((part) => part.type !== "text")) return false;
	const text = parts.map((part) => part.text ?? "").join("\n");
	return isPostSendMetaReport(text);
}

export interface OutboundTextSanitizeOptions {
	readonly emojiPolicy?: OutboundEmojiPolicy;
	readonly metaLeakSanitizeEnabled?: boolean;
}

export interface OutboundTextSanitizeResult {
	readonly becameEmpty: boolean;
	readonly hadEmoji: boolean;
	readonly metaModified: boolean;
	readonly removedEmojiCount: number;
	readonly stripped: readonly string[];
	readonly text: string;
}

/**
 * Single-edge outbound text sanitizer combining meta-leak removal and Unicode emoji
 * enforcement in one idempotent pass.
 */
export function sanitizeOutboundText(
	text: string,
	options: OutboundTextSanitizeOptions = {},
): OutboundTextSanitizeResult {
	const metaEnabled = options.metaLeakSanitizeEnabled ?? true;
	const meta = metaEnabled
		? sanitizeOutboundMetaLeaks(text)
		: { modified: false, stripped: [] as readonly string[], text };
	const emoji = sanitizeOutboundEmojiText(meta.text, {
		policy: options.emojiPolicy ?? "forbid",
	});
	return {
		becameEmpty: emoji.becameEmpty,
		hadEmoji: emoji.hadEmoji,
		metaModified: meta.modified,
		removedEmojiCount: emoji.removedCount,
		stripped: meta.stripped,
		text: emoji.text,
	};
}
