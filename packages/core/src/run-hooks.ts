import type { AssistantMessage, EntryRecord } from "./model-types.ts";
import {
	durableDocumentKinds,
	type ConversationGenerationPolicy,
	type ConversationPolicy,
} from "@tsukaima/contracts";
import { LENGTH_CONTINUATION_PROMPT } from "./context.ts";
import { sanitizeOutboundMetaLeaks } from "./humanize.ts";
import { extractLurkMarker } from "./trigger.ts";

export { LENGTH_CONTINUATION_PROMPT };

/**
 * One mid-turn message the model wrote before calling tools, or the delivered prefix of an
 * answer that stopped on its output limit. Delivery is at-most-once per `narrationId`.
 */
export interface ConversationNarration {
	readonly conversationId: string;
	/**
	 * Stable dedupe key, unique per generation task and tool round. The dispatcher stores it as
	 * the outbound row's durable entry id, so a crash replay can never send the same narration
	 * twice.
	 */
	readonly narrationId: string;
	readonly kind: "tool-preamble" | "length-prefix" | "stream-line";
	readonly text: string;
	/** Tools called by the same assistant message (`tool-preamble` only). */
	readonly toolNames: readonly string[];
	/** `pi.live.run.first` of the run, so the dispatcher can group narrations per turn. */
	readonly runFirstEntryId?: number;
}

/** Who a run is answering; only `chat` runs narrate or continue automatically. */
export type ChatRunKind = "chat" | "background";

/** Result of the bounded rewrite pre-check for repetition or rigid reply templates. */
export interface RepetitionRewriteCheck {
	readonly matched: readonly string[];
	readonly reason?: "repetition" | "rhythm";
	readonly rewrite: boolean;
}

/**
 * Optional bounded single-retry check when `policy.humanization.repetitionRewriteEnabled` or
 * `policy.humanization.rhythmVarietyEnabled` detects severe repetition or a rigid template.
 * Returning `{ rewrite: true }` triggers at most one rewrite continuation per run.
 */
export type CheckRepetitionRewriteFn = (
	conversationId: string,
	replyText: string,
) => Promise<RepetitionRewriteCheck | undefined>;

/** Concatenated, trimmed text blocks of one assistant message. */
export function assistantMessageText(message: AssistantMessage): string {
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("\n")
		.trim();
}

/** Tool names one assistant message calls, in call order. */
export function assistantToolNames(message: AssistantMessage): string[] {
	return message.content
		.filter((block) => block.type === "toolCall")
		.map((block) => (block.type === "toolCall" ? block.name : ""));
}

/**
 * Whether the run whose entries are given (newest first, already bounded to the run) answers a
 * background/proactive turn. Background turns stamp `backgroundKind` on their input entry.
 */
export function runKindFromEntries(entriesDescending: readonly EntryRecord[]): ChatRunKind {
	for (const entry of entriesDescending) {
		if (entry.kind !== durableDocumentKinds.activityWindow) continue;
		const data = entry.data;
		if (typeof data !== "object" || data === null || Array.isArray(data)) continue;
		if (typeof (data as { backgroundKind?: unknown }).backgroundKind === "string") {
			return "background";
		}
	}
	return "chat";
}

/** Meaningful characters: whitespace, punctuation, and symbols such as emoji do not count. */
const NARRATION_IGNORABLE = /[\s\p{P}\p{S}]/gu;

/** A preamble needs at least two meaningful characters, so "…" or a lone emoji is silent. */
export function isSubstantiveNarration(text: string): boolean {
	return [...text.replace(NARRATION_IGNORABLE, "")].length >= 2;
}

/**
 * True for tools that only read background state: built-in memory/todos or plugin tools whose
 * declared `ToolPolicy.silentBackground` is `true` (supplied via `isPluginSilent`). A round
 * that calls nothing else has nothing to announce, so it never narrates a preamble.
 * Names arrive model-visible (`.` or `_` separated, optionally legacy hash-suffixed).
 */
export function isSilentBackgroundTool(
	name: string,
	isPluginSilent?: (toolName: string) => boolean,
): boolean {
	const trimmed = name.trim().replace(/_[0-9a-f]{8}$/u, "");
	if (trimmed.length === 0) return false;
	const normalized = trimmed.toLocaleLowerCase();
	if (
		normalized.startsWith("memory_") ||
		normalized.startsWith("memory.") ||
		normalized.startsWith("mem_")
	) {
		return true;
	}
	if (normalized.startsWith("todo_") || normalized.startsWith("todo.")) return true;
	return isPluginSilent?.(name) === true;
}

/**
 * Pure narration gate: decides whether one terminal provider message should be narrated.
 * Kept separate from the hook so the acceptance tests can cover every branch directly.
 */
export function narrationCandidate(input: {
	readonly message: AssistantMessage;
	readonly policy: ConversationPolicy;
	readonly runKind: ChatRunKind;
	readonly isDirectSendTool?: (toolName: string) => boolean;
	readonly isSilentBackgroundTool?: (toolName: string) => boolean;
	readonly directSendEarlier?: boolean;
}):
	| { readonly narrate: true; readonly text: string; readonly toolNames: string[] }
	| { readonly narrate: false; readonly reason: string } {
	if (!input.policy.pacing.narrationEnabled) return { narrate: false, reason: "disabled" };
	if (input.message.stopReason !== "toolUse") return { narrate: false, reason: "not-tool-use" };
	if (input.runKind !== "chat") return { narrate: false, reason: "background-run" };
	const toolNames = assistantToolNames(input.message);
	// A round that only reads background memory, stickers, or todos is not worth a preamble:
	// the model is looking something up, not doing slow visible work.
	if (
		toolNames.length > 0 &&
		toolNames.every((name) => isSilentBackgroundTool(name, input.isSilentBackgroundTool))
	) {
		return { narrate: false, reason: "silent-tools" };
	}
	if (toolNames.some((name) => input.isDirectSendTool?.(name) === true)) {
		return { narrate: false, reason: "direct-send-tool" };
	}
	if (input.directSendEarlier === true) return { narrate: false, reason: "direct-send-earlier" };
	const raw = sanitizeOutboundMetaLeaks(assistantMessageText(input.message)).text;
	const lurk = extractLurkMarker(raw);
	if (lurk.lurk) return { narrate: false, reason: "lurk" };
	if (lurk.text.length === 0) return { narrate: false, reason: "empty" };
	if (!isSubstantiveNarration(lurk.text)) return { narrate: false, reason: "trivial" };
	return { narrate: true, text: lurk.text, toolNames };
}

/** Sampling overrides from the conversation policy, as OpenAI chat-completions fields. */
export function samplingOverrides(
	generation: ConversationGenerationPolicy,
): Record<string, unknown> | undefined {
	const fields: Record<string, unknown> = {};
	if (generation.temperature !== undefined) fields.temperature = generation.temperature;
	if (generation.topP !== undefined) fields.top_p = generation.topP;
	if (generation.stop !== undefined && generation.stop.length > 0) fields.stop = generation.stop;
	return Object.keys(fields).length === 0 ? undefined : fields;
}
