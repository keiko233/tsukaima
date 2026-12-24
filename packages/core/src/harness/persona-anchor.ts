export const DEFAULT_PERSONA_ANCHOR_INTERVAL_TURNS = 12;
export const DEFAULT_PERSONA_ANCHOR_MAX_SUMMARY_CHARS = 480;

export interface PersonaContractAnchorInput {
	readonly actionFirstToolsEnabled?: boolean | undefined;
	readonly maxSummaryChars?: number | undefined;
	readonly personaName?: string | undefined;
	readonly personaSummary?: string | undefined;
}

export interface ShouldInjectPersonaAnchorInput {
	readonly anchorIntervalTurns?: number | undefined;
	readonly compactedThisTurn: boolean;
	readonly turnsSinceLastAnchor: number;
}

const PERSONA_ANCHOR_BLOCK_RE =
	/\n*<persona-contract-anchor\b[^>]*>[\s\S]*?<\/persona-contract-anchor>\n*/giu;

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function normalizeAndTruncate(text: string, maxChars: number): string {
	const collapsed = text.replace(/\s+/gu, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	const budget = Math.max(1, maxChars - 3);
	return `${collapsed.slice(0, budget).trimEnd()}...`;
}

/**
 * Strips any `<persona-contract-anchor>...</persona-contract-anchor>` block so prior post-compaction
 * anchors never re-enter LLM summarization transcripts or accumulate across repeated compactions.
 */
export function stripPersonaContractAnchor(text: string): string {
	return text.replace(PERSONA_ANCHOR_BLOCK_RE, "\n").trim();
}

/**
 * Builds a deterministic, timestamp-free, XML-escaped `<persona-contract-anchor>` block
 * combining ContextEcho `A-Anchor` register re-anchoring with the CSC `Action-First`
 * tool-call contract.
 */
export function buildPersonaContractAnchor(input: PersonaContractAnchorInput): string | undefined {
	const maxSummaryChars = Math.max(
		32,
		Math.trunc(input.maxSummaryChars ?? DEFAULT_PERSONA_ANCHOR_MAX_SUMMARY_CHARS),
	);
	const rawName = input.personaName?.replace(/\s+/gu, " ").trim() ?? "";
	const rawSummary =
		input.personaSummary === undefined
			? ""
			: normalizeAndTruncate(input.personaSummary, maxSummaryChars);
	const actionFirst = input.actionFirstToolsEnabled ?? true;

	if (rawName.length === 0 && rawSummary.length === 0 && !actionFirst) {
		return undefined;
	}

	const attrs: string[] = [];
	if (rawName.length > 0) {
		attrs.push(`persona="${escapeXml(rawName)}"`);
	}
	attrs.push(`action-first="${actionFirst ? "true" : "false"}"`);

	const lines: string[] = [`<persona-contract-anchor ${attrs.join(" ")}>`];
	if (rawSummary.length > 0) {
		lines.push(`Register: ${escapeXml(rawSummary)}`);
	}
	if (actionFirst) {
		lines.push(
			"Contract (Action-First): emit required tool calls before in-character dialogue; consolidate single-target queries; match exact tool parameter keys; keep final output concise and grounded in tool results.",
		);
	}
	lines.push("</persona-contract-anchor>");
	return lines.join("\n");
}

/**
 * Returns true immediately after any Stage B/C compaction or once `turnsSinceLastAnchor`
 * reaches `anchorIntervalTurns` (default 12 turns).
 */
export function shouldInjectPersonaAnchor(input: ShouldInjectPersonaAnchorInput): boolean {
	if (input.compactedThisTurn) return true;
	const interval = Math.max(
		1,
		Math.trunc(input.anchorIntervalTurns ?? DEFAULT_PERSONA_ANCHOR_INTERVAL_TURNS),
	);
	return input.turnsSinceLastAnchor >= interval;
}
