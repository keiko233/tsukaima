import type { MemoryVfsHeadingEntry } from "@tsukaima/contracts";

const HEADING_PATTERN = /^(#{1,4})\s+(.+?)\s*#*\s*$/u;
const FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})/u;

export function slugifyHeading(title: string): string {
	const slug = title
		.trim()
		.toLowerCase()
		.normalize("NFKC")
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 160);
	return slug.length > 0 ? slug : "section";
}

export function normalizeNewlines(markdown: string): string {
	return markdown.replace(/\r\n?/gu, "\n");
}

export function parseMarkdownHeadings(markdown: string): MemoryVfsHeadingEntry[] {
	const lines = normalizeNewlines(markdown).split("\n");
	const rawEntries: {
		level: number;
		slug: string;
		startLine: number;
		title: string;
	}[] = [];
	let activeFence: string | undefined;
	const slugCounts = new Map<string, number>();

	for (const [index, line] of lines.entries()) {
		const fenceMatch = FENCE_PATTERN.exec(line);
		if (fenceMatch?.[2] !== undefined) {
			const marker = fenceMatch[2][0] ?? "`";
			if (activeFence === undefined) {
				activeFence = marker;
			} else if (activeFence === marker) {
				activeFence = undefined;
			}
			continue;
		}
		if (activeFence !== undefined) continue;
		const match = HEADING_PATTERN.exec(line);
		if (match?.[1] === undefined || match[2] === undefined) continue;
		const level = match[1].length;
		const title = match[2].trim().slice(0, 200);
		if (title.length === 0) continue;
		const baseSlug = slugifyHeading(title);
		const seen = slugCounts.get(baseSlug) ?? 0;
		slugCounts.set(baseSlug, seen + 1);
		const slug = seen === 0 ? baseSlug : `${baseSlug}-${seen + 1}`;
		rawEntries.push({
			level,
			slug,
			startLine: index + 1,
			title,
		});
	}

	const totalLines = Math.max(1, lines.length);
	return rawEntries.map((entry, idx) => {
		let endLine = totalLines;
		for (let nextIdx = idx + 1; nextIdx < rawEntries.length; nextIdx += 1) {
			const next = rawEntries[nextIdx];
			if (next !== undefined && next.level <= entry.level) {
				endLine = Math.max(entry.startLine, next.startLine - 1);
				break;
			}
		}
		return {
			endLine,
			level: entry.level,
			slug: entry.slug,
			startLine: entry.startLine,
			title: entry.title,
		};
	});
}

export function readCachedOrParseHeadings(
	markdownBody: string,
	headingsJson: string,
): MemoryVfsHeadingEntry[] {
	if (headingsJson !== "[]" && headingsJson.trim().length > 2) {
		try {
			const parsed = JSON.parse(headingsJson) as unknown;
			if (Array.isArray(parsed) && parsed.length > 0) {
				return parsed as MemoryVfsHeadingEntry[];
			}
		} catch {
			// Fall back to fresh parse below.
		}
	}
	return parseMarkdownHeadings(markdownBody);
}

export function findHeadingSection(
	headings: readonly MemoryVfsHeadingEntry[],
	query: string,
): MemoryVfsHeadingEntry | undefined {
	const cleaned = query
		.trim()
		.replace(/^#+\s*/u, "")
		.trim();
	if (cleaned.length === 0) return undefined;
	const targetSlug = slugifyHeading(cleaned);
	const lowerTitle = cleaned.toLowerCase().normalize("NFKC");
	const exact = headings.find(
		(entry) =>
			entry.slug === targetSlug || entry.title.toLowerCase().normalize("NFKC") === lowerTitle,
	);
	if (exact !== undefined) return exact;
	const partial = headings.filter(
		(entry) =>
			entry.slug.includes(targetSlug) ||
			entry.title.toLowerCase().normalize("NFKC").includes(lowerTitle),
	);
	return partial.length === 1 ? partial[0] : undefined;
}

export function sliceMarkdownDocument(
	markdown: string,
	options: {
		readonly endLine?: number | undefined;
		readonly headings?: readonly MemoryVfsHeadingEntry[] | undefined;
		readonly maxLines?: number | undefined;
		readonly section?: string | undefined;
		readonly startLine?: number | undefined;
	} = {},
): {
	readonly endLine: number;
	readonly headings: readonly MemoryVfsHeadingEntry[];
	readonly matchedSection?: MemoryVfsHeadingEntry | undefined;
	readonly numberedText: string;
	readonly startLine: number;
	readonly totalLines: number;
	readonly truncated: boolean;
} {
	const normalized = normalizeNewlines(markdown);
	const lines = normalized.split("\n");
	const totalLines = lines.length;
	const headings = options.headings ?? parseMarkdownHeadings(normalized);
	let windowStart = 1;
	let windowEnd = totalLines;
	let matchedSection: MemoryVfsHeadingEntry | undefined;

	if (options.section !== undefined && options.section.trim().length > 0) {
		matchedSection = findHeadingSection(headings, options.section);
		if (matchedSection === undefined) {
			const available =
				headings.length === 0
					? "document has no Markdown headings"
					: `available sections: ${headings.map((h) => `#${h.slug} (${h.title})`).join(", ")}`;
			throw new Error(`Section '${options.section}' not found (${available}).`);
		}
		windowStart = matchedSection.startLine;
		windowEnd = matchedSection.endLine;
	}

	if (options.startLine !== undefined) {
		windowStart = Math.min(totalLines, Math.max(1, Math.floor(options.startLine)));
	}
	if (options.endLine !== undefined) {
		windowEnd = Math.min(totalLines, Math.max(windowStart, Math.floor(options.endLine)));
	}
	const maxLines = Math.min(400, Math.max(1, Math.floor(options.maxLines ?? 160)));
	const truncated = windowEnd - windowStart + 1 > maxLines;
	const effectiveEnd = truncated ? windowStart + maxLines - 1 : windowEnd;
	const slice = lines.slice(windowStart - 1, effectiveEnd);
	const numberedText = slice.map((line, idx) => `${windowStart + idx}: ${line}`).join("\n");

	return {
		endLine: effectiveEnd,
		headings,
		...(matchedSection === undefined ? {} : { matchedSection }),
		numberedText,
		startLine: windowStart,
		totalLines,
		truncated,
	};
}

export function applySectionReplacement(
	markdown: string,
	headingQuery: string,
	replacementContent: string,
): string {
	const normalized = normalizeNewlines(markdown);
	const lines = normalized.split("\n");
	const headings = parseMarkdownHeadings(normalized);
	const target = findHeadingSection(headings, headingQuery);
	const trimmedReplacement = normalizeNewlines(replacementContent).trim();

	if (target === undefined) {
		const cleanTitle =
			headingQuery
				.trim()
				.replace(/^#+\s*/u, "")
				.trim() || "Notes";
		const headingBlock = HEADING_PATTERN.test(trimmedReplacement)
			? trimmedReplacement
			: `## ${cleanTitle}\n\n${trimmedReplacement}`;
		return `${normalized.trimEnd()}\n\n${headingBlock}\n`;
	}

	const replacementHasHeading = HEADING_PATTERN.test(trimmedReplacement.split("\n")[0] ?? "");
	const replacementLines = replacementHasHeading
		? trimmedReplacement.split("\n")
		: [lines[target.startLine - 1] ?? `## ${target.title}`, "", ...trimmedReplacement.split("\n")];

	const before = lines.slice(0, target.startLine - 1);
	const after = lines.slice(target.endLine);
	const merged = [...before, ...replacementLines, ...(after.length > 0 ? ["", ...after] : [])]
		.join("\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trimEnd();
	return `${merged}\n`;
}

export function extractMarkdownMetadata(
	markdown: string,
	fallbackTitle: string,
	explicitTitle?: string,
	explicitSummary?: string,
): {
	readonly headings: readonly MemoryVfsHeadingEntry[];
	readonly lineCount: number;
	readonly summary: string;
	readonly title: string;
} {
	const normalized = normalizeNewlines(markdown);
	const lines = normalized.split("\n");
	const headings = parseMarkdownHeadings(normalized);
	const firstH1 = headings.find((entry) => entry.level === 1)?.title;
	const firstHeading = headings[0]?.title;
	const title = (explicitTitle?.trim() || firstH1 || firstHeading || fallbackTitle).slice(0, 200);

	if (explicitSummary !== undefined && explicitSummary.trim().length > 0) {
		return {
			headings,
			lineCount: lines.length,
			summary: explicitSummary.trim().slice(0, 400),
			title,
		};
	}

	const proseLines: string[] = [];
	let inFence = false;
	for (const rawLine of lines) {
		if (FENCE_PATTERN.test(rawLine)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const trimmed = rawLine.trim();
		if (trimmed.length === 0 || HEADING_PATTERN.test(trimmed)) continue;
		proseLines.push(trimmed.replace(/^[-*+]\s+/u, ""));
		if (proseLines.join(" ").length >= 240) break;
	}
	const summary = (proseLines.join(" ").replace(/\s+/gu, " ").trim() || title).slice(0, 400);
	return { headings, lineCount: lines.length, summary, title };
}
