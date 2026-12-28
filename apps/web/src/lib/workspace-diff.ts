export type DiffLineKind = "context" | "add" | "del" | "hunk" | "meta";

export interface ParsedDiffLine {
	readonly id: string;
	readonly kind: DiffLineKind;
	readonly text: string;
	readonly oldLine: number | null;
	readonly newLine: number | null;
}

export interface ParsedDiffStats {
	readonly additions: number;
	readonly deletions: number;
}

export interface ParsedUnifiedDiff {
	readonly lines: ParsedDiffLine[];
	readonly stats: ParsedDiffStats;
	readonly filePath: string | null;
}

export interface SplitDiffRow {
	readonly id: string;
	readonly kind: "pair" | "hunk" | "meta";
	readonly left: ParsedDiffLine | null;
	readonly right: ParsedDiffLine | null;
	readonly headerText?: string;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/u;
const DIFF_GIT_HEADER_RE = /^diff --git a\/(.+?) b\/(.+)$/u;

export function looksLikeUnifiedDiff(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0) return false;
	if (/^diff --git /mu.test(trimmed)) return true;
	if (/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/mu.test(trimmed)) return true;
	return /^---\s+\S+/mu.test(trimmed) && /^\+\+\+\s+\S+/mu.test(trimmed);
}

export function parseUnifiedDiff(diff: string): ParsedUnifiedDiff {
	const rawLines = diff.split(/\r?\n/u);
	// Drop a single trailing empty line produced by a trailing newline.
	if (rawLines.length > 0 && rawLines.at(-1) === "") rawLines.pop();

	const lines: ParsedDiffLine[] = [];
	let additions = 0;
	let deletions = 0;
	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	let filePath: string | null = null;

	for (let index = 0; index < rawLines.length; index += 1) {
		const raw = rawLines[index] ?? "";
		const gitMatch = DIFF_GIT_HEADER_RE.exec(raw);
		if (gitMatch) {
			filePath = gitMatch[2] ?? filePath;
			inHunk = false;
			lines.push({ id: `m-${index}`, kind: "meta", text: raw, oldLine: null, newLine: null });
			continue;
		}
		const hunkMatch = HUNK_HEADER_RE.exec(raw);
		if (hunkMatch) {
			oldLine = Number.parseInt(hunkMatch[1] ?? "1", 10);
			newLine = Number.parseInt(hunkMatch[2] ?? "1", 10);
			inHunk = true;
			lines.push({ id: `h-${index}`, kind: "hunk", text: raw, oldLine: null, newLine: null });
			continue;
		}
		if (!inHunk) {
			if (raw.startsWith("+++ b/")) {
				filePath = raw.slice(6).trim() || filePath;
			}
			lines.push({ id: `m-${index}`, kind: "meta", text: raw, oldLine: null, newLine: null });
			continue;
		}
		if (raw.startsWith("+") && !raw.startsWith("+++")) {
			additions += 1;
			lines.push({
				id: `a-${index}`,
				kind: "add",
				text: raw.slice(1),
				oldLine: null,
				newLine,
			});
			newLine += 1;
			continue;
		}
		if (raw.startsWith("-") && !raw.startsWith("---")) {
			deletions += 1;
			lines.push({
				id: `d-${index}`,
				kind: "del",
				text: raw.slice(1),
				oldLine,
				newLine: null,
			});
			oldLine += 1;
			continue;
		}
		if (raw.startsWith("\\")) {
			lines.push({ id: `m-${index}`, kind: "meta", text: raw, oldLine: null, newLine: null });
			continue;
		}
		const content = raw.startsWith(" ") ? raw.slice(1) : raw;
		lines.push({
			id: `c-${index}`,
			kind: "context",
			text: content,
			oldLine,
			newLine,
		});
		oldLine += 1;
		newLine += 1;
	}

	return {
		lines,
		stats: { additions, deletions },
		filePath,
	};
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
	const rows: SplitDiffRow[] = [];
	let index = 0;

	while (index < lines.length) {
		const line = lines[index]!;
		if (line.kind === "meta" || line.kind === "hunk") {
			rows.push({
				id: line.id,
				kind: line.kind,
				left: null,
				right: null,
				headerText: line.text,
			});
			index += 1;
			continue;
		}
		if (line.kind === "context") {
			rows.push({ id: line.id, kind: "pair", left: line, right: line });
			index += 1;
			continue;
		}

		// Pair contiguous deletion and addition blocks side-by-side.
		const dels: ParsedDiffLine[] = [];
		while (index < lines.length && lines[index]?.kind === "del") {
			dels.push(lines[index]!);
			index += 1;
		}
		const adds: ParsedDiffLine[] = [];
		while (index < lines.length && lines[index]?.kind === "add") {
			adds.push(lines[index]!);
			index += 1;
		}
		const pairCount = Math.max(dels.length, adds.length);
		for (let offset = 0; offset < pairCount; offset += 1) {
			const left = dels[offset] ?? null;
			const right = adds[offset] ?? null;
			rows.push({
				id: `${left?.id ?? "empty"}-${right?.id ?? "empty"}`,
				kind: "pair",
				left,
				right,
			});
		}
	}

	return rows;
}

export function splitFilePath(path: string): { readonly dir: string; readonly name: string } {
	const slash = path.lastIndexOf("/");
	if (slash < 0) return { dir: "", name: path };
	return { dir: path.slice(0, slash), name: path.slice(slash + 1) };
}

export function fileLanguageFromPath(path: string): string {
	const dot = path.lastIndexOf(".");
	if (dot < 0 || dot === path.length - 1) return "text";
	return path.slice(dot + 1).toLowerCase();
}

export function hashContentChecksum(content: string): string {
	// Fast non-cryptographic FNV-1a 32-bit digest for browser-only "mark as read" invalidation.
	let hash = 0x811c9dc5;
	for (let i = 0; i < content.length; i += 1) {
		hash ^= content.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return `${content.length}:${(hash >>> 0).toString(16)}`;
}
