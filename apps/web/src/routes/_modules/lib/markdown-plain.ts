const FENCE_RE = /^```[^\n]*\n([\s\S]*?)^```\s*$/gmu;
const TILDE_FENCE_RE = /^~~~[^\n]*\n([\s\S]*?)^~~~\s*$/gmu;
const REF_DEF_RE = /^\s*\[[^\]]+\]:\s+\S+.*$/gmu;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/gmu;
const HR_RE = /^\s*(?:[-*_]\s*){3,}$/gmu;
const HEADING_RE = /^\s{0,3}#{1,6}\s+/gmu;
const BLOCKQUOTE_RE = /^\s*>\s?/gmu;
const LIST_MARKER_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gmu;

/**
 * Reduces Markdown text to clean single-line plain text for list rows, banner titles,
 * and clamped lesson previews (P-TK-22).
 */
export function markdownToPlainText(input: string): string {
	let text = input.replace(/\r\n?/gu, "\n");

	// Unwrap fenced code blocks while preserving their contents.
	text = text.replace(FENCE_RE, "$1");
	text = text.replace(TILDE_FENCE_RE, "$1");

	// Remove link reference definitions, table separator lines, and horizontal rules.
	text = text.replace(REF_DEF_RE, "");
	text = text.replace(TABLE_SEP_RE, "");
	text = text.replace(HR_RE, "");

	// Strip block-level prefixes and convert table pipes to spaces.
	text = text
		.split("\n")
		.map((line) => {
			let out = line.replace(BLOCKQUOTE_RE, "");
			out = out.replace(HEADING_RE, "");
			out = out.replace(LIST_MARKER_RE, "");
			if (out.includes("|")) {
				out = out
					.replace(/^\s*\|\s*/u, "")
					.replace(/\s*\|\s*$/u, "")
					.replace(/\s*\|\s*/gu, " ");
			}
			return out;
		})
		.join(" ");

	// Images and links keep their readable label.
	text = text.replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1");
	text = text.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
	text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1");

	// Inline code keeps its content without backticks.
	text = text.replace(/`+([^`]+)`+/gu, "$1");

	// Emphasis and strikethrough (guard underscores inside identifiers like foo_bar).
	text = text.replace(/\*\*\*([^*]+)\*\*\*/gu, "$1");
	text = text.replace(/\*\*([^*]+)\*\*/gu, "$1");
	text = text.replace(/\*([^*\n]+)\*/gu, "$1");
	text = text.replace(/(?<![\p{L}\p{N}_])___([^_]+)___(?![\p{L}\p{N}_])/gu, "$1");
	text = text.replace(/(?<![\p{L}\p{N}_])__([^_]+)__(?![\p{L}\p{N}_])/gu, "$1");
	text = text.replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, "$1");
	text = text.replace(/~~([^~]+)~~/gu, "$1");

	return text.replace(/\s+/gu, " ").trim();
}
