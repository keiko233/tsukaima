import type { MessagePart } from "@tsukaima/contracts";
import type { ChannelHistoryItem } from "@tsukaima/sdk";

export type ReplyAsQuoteMode = "auto" | "always" | "never";

export function normalizeReplyAsQuoteMode(
	value: ReplyAsQuoteMode | boolean | undefined,
): ReplyAsQuoteMode {
	if (value === true) return "always";
	if (value === false) return "never";
	return value ?? "auto";
}

export type ChatKind = "private" | "group" | "webui" | "workspace" | "goal" | "task" | "plugin";

export const DEFAULT_SPLIT_MAX_CHARS = 2_000;
export const DEFAULT_PENDING_GRACE_MS = 15_000;
export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
export const DEFAULT_RECONCILE_LOOKBACK_MS = 300_000;
export const isExternalChat = (kind: ChatKind): kind is "private" | "group" =>
	kind === "private" || kind === "group";

/**
 * Split text parts without dropping media parts. A long text part is sliced into chunks that
 * fit `maxChars`; non-text parts stay in order and are never dropped.
 */
export function splitMessageParts(
	parts: readonly MessagePart[],
	maxChars = DEFAULT_SPLIT_MAX_CHARS,
): MessagePart[][] {
	const limit = Math.max(1, Math.floor(maxChars));
	const chunks: MessagePart[][] = [];
	let current: MessagePart[] = [];
	let used = 0;
	const flush = () => {
		if (current.length > 0) chunks.push(current);
		current = [];
		used = 0;
	};
	for (const part of parts) {
		if (part.type !== "text") {
			current.push(part);
			continue;
		}
		let remaining = part.text;
		if (remaining.length === 0) continue;
		while (remaining.length > 0) {
			const room = limit - used;
			if (room <= 0) {
				flush();
				continue;
			}
			const slice = remaining.slice(0, room);
			current.push({ text: slice, type: "text" });
			used += slice.length;
			remaining = remaining.slice(slice.length);
			if (remaining.length > 0) flush();
			else if (used >= limit) flush();
		}
	}
	flush();
	return chunks.length === 0 ? [[]] : chunks;
}

/** Characters that carry no content: whitespace, punctuation, and symbols such as emoji. */
const NARRATION_IGNORABLE = /[\s\p{P}\p{S}]/gu;

export function stripNarrationIgnorable(text: string): string {
	return text.replace(NARRATION_IGNORABLE, "");
}

/**
 * Drop a narration prefix a final answer repeats before its new text.
 *
 * A final answer may repeat the preamble it already narrated (or the cut prefix delivered for a
 * length continuation) and then continue. Sending that repeated prefix twice reads as a stutter,
 * so strip the longest matching already-shown prefix and send only the remainder. When nothing
 * substantive remains, the whole answer was already shown and must be suppressed.
 */
export function stripOneNarratedCandidate(trimmed: string, candidate: string): string | undefined {
	if (trimmed === candidate) return "";
	if (!trimmed.startsWith(candidate)) return undefined;
	const next = trimmed.charAt(candidate.length);
	const boundary = next === "" || /\s/u.test(next);
	const terminal = /[.!?。！？…~～\n]$/u.test(candidate);
	if (!boundary) return undefined;
	if (!terminal && next !== "\n") return undefined;
	return trimmed
		.slice(candidate.length)
		.replace(/^[ \t]*\n?[ \t]*/u, "")
		.trim();
}

export function stripNarratedPrefix(
	shown: readonly string[] | undefined,
	text: string,
): { readonly duplicate: boolean; readonly text: string } {
	const trimmed = text.trim();
	if (shown === undefined || shown.length === 0) return { duplicate: false, text: trimmed };
	const candidates = shown.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
	if (candidates.length === 0) return { duplicate: false, text: trimmed };

	// First try longest single/joined match (preserves exact existing behavior).
	const withJoined = [...candidates];
	const joined = candidates.join("\n");
	if (joined.length > 0) withJoined.push(joined);
	let bestSingleRemainder: string | undefined;
	for (const candidate of withJoined) {
		const remainder = stripOneNarratedCandidate(trimmed, candidate);
		if (remainder === undefined) continue;
		if (bestSingleRemainder === undefined || remainder.length < bestSingleRemainder.length) {
			bestSingleRemainder = remainder;
		}
	}

	// Also strip ordered narrated/streamed chunks one by one across blank-line gaps (`\n\n`).
	let sequential = trimmed;
	let matchedSequential = false;
	for (const candidate of candidates) {
		const remainder = stripOneNarratedCandidate(sequential, candidate);
		if (remainder === undefined) continue;
		sequential = remainder;
		matchedSequential = true;
		if (sequential.length === 0) break;
	}

	let finalRemainder: string | undefined;
	if (bestSingleRemainder !== undefined && matchedSequential) {
		finalRemainder =
			sequential.length <= bestSingleRemainder.length ? sequential : bestSingleRemainder;
	} else if (matchedSequential) {
		finalRemainder = sequential;
	} else {
		finalRemainder = bestSingleRemainder;
	}

	if (finalRemainder === undefined) return { duplicate: false, text: trimmed };
	const substantive = finalRemainder.replace(NARRATION_IGNORABLE, "").length;
	return { duplicate: substantive === 0, text: substantive === 0 ? "" : finalRemainder };
}

export class OutputCancelledError extends Error {
	constructor() {
		super("Output cancelled");
		this.name = "OutputCancelledError";
	}
}

export function findReconciled(
	history: readonly ChannelHistoryItem[],
	platformMessageId: string | null,
	contentText: string | null,
): ChannelHistoryItem | undefined {
	if (platformMessageId !== null && platformMessageId.length > 0) {
		const exact = history.find((item) => item.platformMessageId === platformMessageId);
		if (exact !== undefined) return exact;
	}
	const expected = contentText?.trim();
	if (expected === undefined || expected.length === 0) return undefined;
	return history.find((item) => {
		const actual = item.text?.trim();
		if (actual === undefined || actual.length === 0) return false;
		return actual === expected || actual.includes(expected) || expected.includes(actual);
	});
}

export interface ReplyDeliveryOutcome {
	readonly deliveryStatus: "sent" | "failed" | "uncertain" | "skipped" | "suppressed";
	readonly reason?: string;
	readonly text?: string;
}

export interface ReconcilePendingResult {
	readonly confirmed: number;
	readonly skipped: number;
	readonly uncertain: number;
}

export interface RecoverAnswersResult {
	readonly conversations: number;
	readonly recovered: number;
	readonly skipped: number;
}

export type ResolveAnswerFn = (
	durableConversationId: string,
	submissionRequestId: string,
) => Promise<
	| { readonly status: "missing" }
	| { readonly status: "pending" }
	| { readonly status: "unanswered"; readonly reason: string }
	| {
			readonly status: "answered";
			readonly entryId: string;
			readonly text: string;
			readonly truncated?: boolean;
	  }
>;
