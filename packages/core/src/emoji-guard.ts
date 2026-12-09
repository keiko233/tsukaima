import type {
	MessagePart,
	OutboundEmojiPolicy,
	OutboundEmojiSanitizeResult,
} from "@tsukaima/contracts";

/**
 * Bare legal/typographic characters that carry `Extended_Pictographic` in Unicode but are NOT
 * emoji unless explicitly followed by Variation Selector-16 (`\uFE0F`).
 */
const BARE_LEGAL_TYPOGRAPHIC = new Set(["\u00A9", "\u00AE", "\u2122"]);

/**
 * Matches one complete Unicode emoji sequence:
 * 1. Tag sequences (e.g. subdivision flags)
 * 2. Keycap sequences (`0`–`9`, `#`, `*` + optional `\uFE0F` + `\u20E3`)
 * 3. Regional indicator flag pairs (e.g. two regional indicators)
 * 4. Pictographic / emoji-presentation characters with optional skin-tone modifiers, `\uFE0F`,
 *    and ZWJ (`\u200D`) continuations
 * 5. Orphan variation selector-16 (`\uFE0F`) or combining enclosing keycap (`\u20E3`)
 */
const UNICODE_EMOJI_SEQUENCE_RE =
	/\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|[0-9#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|\p{Extended_Pictographic})(?:\p{Emoji_Modifier}|\uFE0F)*(?:\u200D(?:\p{Emoji_Presentation}|\p{Extended_Pictographic})(?:\p{Emoji_Modifier}|\uFE0F)*)*|[\uFE0F\u20E3]/gu;

export interface OutboundEmojiGuardOptions {
	readonly policy?: OutboundEmojiPolicy | undefined;
}

export interface OutboundEmojiPartsResult {
	readonly becameEmpty: boolean;
	readonly hadEmoji: boolean;
	readonly parts: MessagePart[];
	readonly policy: OutboundEmojiPolicy;
	readonly removed: string[];
	readonly removedCount: number;
}

/**
 * Resolve the effective outbound Unicode emoji policy for a conversation surface.
 * Ordinary IM chats (`private` and `group`) default strictly to `"forbid"`.
 */
export function resolveOutboundEmojiPolicy(
	chatKind: string,
	configuredPolicy?: OutboundEmojiPolicy,
): OutboundEmojiPolicy {
	if (configuredPolicy !== undefined) return configuredPolicy;
	if (chatKind === "private" || chatKind === "group" || chatKind === "webui") {
		return "forbid";
	}
	return "forbid";
}

function isRemovableEmojiMatch(match: string): boolean {
	if (BARE_LEGAL_TYPOGRAPHIC.has(match)) return false;
	return true;
}

/** Return all removable Unicode emoji sequences found in `text`, in order of appearance. */
export function extractUnicodeEmojis(text: string): string[] {
	const matches: string[] = [];
	for (const found of text.matchAll(UNICODE_EMOJI_SEQUENCE_RE)) {
		const token = found[0];
		if (isRemovableEmojiMatch(token)) matches.push(token);
	}
	return matches;
}

/** True when `text` contains at least one forbidden Unicode emoji sequence. */
export function containsUnicodeEmoji(text: string): boolean {
	return extractUnicodeEmojis(text).length > 0;
}

/**
 * Clean up horizontal whitespace gaps left behind after stripping inline emoji without disturbing
 * intentional line breaks or paragraph spacing.
 */
function tidyLineSpacing(text: string): string {
	return text
		.split("\n")
		.map((line) => line.replace(/[ \t]{2,}/gu, " ").trim())
		.join("\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
}

/**
 * Deterministically enforce the outbound Unicode emoji policy on a single text payload.
 * When `policy` is `"forbid"` (the default), every Unicode emoji sequence is removed and the
 * surrounding spacing is tidied cleanly. When `policy` is `"allow"`, `text` is returned verbatim.
 */
export function sanitizeOutboundEmojiText(
	text: string,
	options: OutboundEmojiGuardOptions = {},
): OutboundEmojiSanitizeResult {
	const policy: OutboundEmojiPolicy = options.policy ?? "forbid";
	if (policy === "allow") {
		return {
			becameEmpty: text.trim().length === 0,
			hadEmoji: false,
			policy,
			removed: [],
			removedCount: 0,
			text,
		};
	}

	const removed: string[] = [];
	const stripped = text.replace(UNICODE_EMOJI_SEQUENCE_RE, (token) => {
		if (!isRemovableEmojiMatch(token)) return token;
		removed.push(token);
		return "";
	});

	if (removed.length === 0) {
		return {
			becameEmpty: text.trim().length === 0,
			hadEmoji: false,
			policy,
			removed: [],
			removedCount: 0,
			text,
		};
	}

	const cleaned = tidyLineSpacing(stripped);
	return {
		becameEmpty: cleaned.length === 0,
		hadEmoji: true,
		policy,
		removed,
		removedCount: removed.length,
		text: cleaned,
	};
}

/**
 * Enforce the outbound Unicode emoji guardrail across an ordered list of `MessagePart`s.
 * Non-text parts (images, stickers, audio, video, files) pass through unchanged; text parts are
 * sanitized and omitted if they become empty after stripping emoji.
 */
export function sanitizeOutboundEmojiParts(
	parts: readonly MessagePart[],
	options: OutboundEmojiGuardOptions = {},
): OutboundEmojiPartsResult {
	const policy: OutboundEmojiPolicy = options.policy ?? "forbid";
	const removed: string[] = [];
	const nextParts: MessagePart[] = [];
	for (const part of parts) {
		if (part.type !== "text") {
			nextParts.push(part);
			continue;
		}
		const result = sanitizeOutboundEmojiText(part.text, { policy });
		if (result.removed.length > 0) removed.push(...result.removed);
		if (result.text.length > 0) {
			nextParts.push({ text: result.text, type: "text" });
		}
	}
	return {
		becameEmpty: nextParts.length === 0,
		hadEmoji: removed.length > 0,
		parts: nextParts,
		policy,
		removed,
		removedCount: removed.length,
	};
}
