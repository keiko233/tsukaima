#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";

export type DriftRuleId =
	| "F-DR-01"
	| "F-DR-02"
	| "F-DR-03"
	| "F-DR-04"
	| "F-DR-05"
	| "F-DR-06"
	| "F-DR-07"
	| "F-DR-08"
	| "F-DR-09";

export type DriftCounts = Partial<Record<DriftRuleId, number>>;
export type DriftBaseline = Record<string, DriftCounts>;

export type DriftViolationReason =
	| "exceeds-baseline"
	| "missing-baseline-file"
	| "new-violation"
	| "stale-baseline-count"
	| "stale-baseline-rule";

export interface DriftViolation {
	readonly path: string;
	readonly rule: DriftRuleId;
	readonly actual: number;
	readonly baseline: number;
	readonly reason: DriftViolationReason;
}

export interface DriftScanOptions {
	readonly root?: string;
	readonly files?: readonly string[];
	readonly baseline?: DriftBaseline;
}

export interface DriftScanResult {
	readonly filesScanned: number;
	readonly counts: DriftBaseline;
	readonly violations: readonly DriftViolation[];
}

export const BASELINE_RELATIVE_PATH = "tools/ops/ui-drift-baseline.json";

const OLD_TOKEN_NAMES = [
	"foreground",
	"card-foreground",
	"popover-foreground",
	"secondary-foreground",
	"accent-foreground",
	"destructive-foreground",
	"paper",
	"popover",
	"secondary",
	"muted",
	"line",
	"border-strong",
	"faint",
	"accent",
	"violet",
	"sage",
	"neon",
	"amber",
	"terra",
	"danger",
	"log",
	"chart-messages",
	"chart-tools",
	"chart-persona",
	"chart-policy",
	"chart-memories",
	"chart-turn",
	"chart-other",
	"chart-buffer",
	"chart-deferred",
	"chart-free",
] as const;

const TOKEN_NAMES = [
	"background",
	"sidebar",
	"rail",
	"card",
	"sunk",
	"hover",
	"ink",
	"ink-soft",
	"muted-foreground",
	"border",
	"line2",
	"input",
	"accent-ink",
	"ring",
	"accent-soft",
	"accent-line",
	"success",
	"success-soft",
	"warning",
	"warning-soft",
	"destructive",
	"destructive-soft",
	"primary",
	"primary-foreground",
	"scrim",
	"chart-1",
	"chart-2",
	"chart-3",
	"chart-4",
	"chart-5",
] as const;

const COLOR_PREFIX =
	"(?:bg|text|border(?:-[trblxyse])?|ring|fill|stroke|outline|from|via|to|divide|accent|caret|decoration|placeholder|shadow)";

const PALETTE_COLOR =
	"(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d{2,3}";

const F_DR_01_PALETTE_RE = new RegExp(`\\b${COLOR_PREFIX}-${PALETTE_COLOR}\\b`, "g");
const F_DR_01_BW_RE = /\b(?:bg|text|border)-(?:white|black)\b/g;
const F_DR_02_HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;
const F_DR_02_FN_RE = /\b(?:rgb|rgba|hsl|hsla|oklch)\(/g;
const F_DR_03_RE =
	/text-\[\d|leading-\[|\btext-(?:3xl|4xl|5xl|6xl|7xl|8xl|9xl)\b|\bfont-(?:thin|extralight|light|bold|extrabold|black)\b/g;
const F_DR_03_2XL_RE = /\btext-2xl\b/g;
const F_DR_04_OLD_RE = new RegExp(
	`(?<![-\\w])${COLOR_PREFIX}-(?:${OLD_TOKEN_NAMES.join("|")})(?![-\\w])`,
	"g",
);
const F_DR_04_OPACITY_RE = new RegExp(
	`\\b(?:bg|text|border(?:-[trblxyse])?)-(?:${TOKEN_NAMES.join("|")})\\/\\d+\\b`,
	"g",
);
const F_DR_04_GLASS_RE = /\bglass(?:-strong|-thin)?\b/g;
const F_DR_05_RE = /<(?:button|input|textarea|select|dialog)\b|<motion\.(?:button|input)\b/g;
const F_DR_06_RE = /role="(?:dialog|alertdialog|menu|listbox|tablist|switch|radiogroup|tooltip)"/g;
const F_DR_07_RE = /rounded-\[|\brounded-(?:3xl|4xl)\b|shadow-\[|\bshadow-(?:sm|md|lg|xl|2xl)\b/g;
const F_DR_07_BARE_ROUNDED_RE = /(?<![-\w])rounded(?![-\w])/g;
const F_DR_08_RE = /\bwindow\.(?:alert|confirm|prompt)\(/g;
const F_DR_09_RE = /backdrop-blur|bg-gradient-|bg-linear-|animate-(?:marquee|shimmer|bounce|ping)/g;

const ALLOW_RE = /ui-drift-allow\s+(F-DR-0[1-9]):\s+\S/;
const STRING_LITERAL_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

function normalizePath(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function isDriftScopedFile(path: string): boolean {
	const normalized = normalizePath(path);
	if (!(normalized.endsWith(".ts") || normalized.endsWith(".tsx"))) return false;
	if (normalized.endsWith(".d.ts") || normalized.endsWith(".gen.ts")) return false;
	if (normalized.includes("/paraglide/")) return false;
	if (normalized.includes(".test.") || normalized.includes(".spec.")) return false;
	return (
		normalized.startsWith("apps/web/src/") ||
		normalized.startsWith("packages/ui/src/") ||
		normalized.startsWith("packages/sdk/src/ui/") ||
		/^plugins\/[^/]+\/src\/ui[^/]*\.tsx?$/.test(normalized)
	);
}

function isTwoXlExempt(path: string): boolean {
	return (
		path === "apps/web/src/routes/login.tsx" ||
		path.startsWith("apps/web/src/routes/(tasks)/tasks/$scheduleId") ||
		path === "apps/web/src/routes/(tasks)/_modules/schedule-detail-page.tsx"
	);
}

function isPackagesUi(path: string): boolean {
	return path.startsWith("packages/ui/");
}

function countMatches(text: string, regex: RegExp): number {
	regex.lastIndex = 0;
	let count = 0;
	while (regex.exec(text) !== null) {
		count += 1;
	}
	return count;
}

function stripLineComment(line: string): string {
	const trimmed = line.trimStart();
	if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return "";
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		const prev = line[i - 1];
		if (prev === "\\") continue;
		if (ch === "'" && !inDouble && !inTemplate) inSingle = !inSingle;
		else if (ch === '"' && !inSingle && !inTemplate) inDouble = !inDouble;
		else if (ch === "`" && !inSingle && !inDouble) inTemplate = !inTemplate;
		else if (!inSingle && !inDouble && !inTemplate && ch === "/" && line[i + 1] === "/") {
			return line.slice(0, i);
		}
	}
	return line;
}

function extractStringLiterals(code: string): string[] {
	const results: string[] = [];
	STRING_LITERAL_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = STRING_LITERAL_RE.exec(code)) !== null) {
		results.push(match[0]);
	}
	return results;
}

function isHiddenFileInput(lines: readonly string[], lineIndex: number, matchEnd: number): boolean {
	const windowText = [
		lines[lineIndex]?.slice(Math.max(0, matchEnd - 12)) ?? "",
		...lines.slice(lineIndex + 1, Math.min(lines.length, lineIndex + 8)),
	].join(" ");
	const tagClose = windowText.indexOf(">");
	const tagText = tagClose >= 0 ? windowText.slice(0, tagClose + 1) : windowText;
	return /type="file"/.test(tagText) && /(?:sr-only|hidden)/.test(tagText);
}

function getAllowedRule(lines: readonly string[], lineIndex: number): DriftRuleId | null {
	if (lineIndex <= 0) return null;
	const match = ALLOW_RE.exec(lines[lineIndex - 1] ?? "");
	return match ? (match[1] as DriftRuleId) : null;
}

function addCount(counts: DriftCounts, rule: DriftRuleId, delta: number): void {
	if (delta <= 0) return;
	counts[rule] = (counts[rule] ?? 0) + delta;
}

export function scanFileDrift(path: string, content: string): DriftCounts {
	const normalized = normalizePath(path);
	const lines = content.split(/\r?\n/u);
	const counts: DriftCounts = {};
	const exemptUi = isPackagesUi(normalized);
	const exemptTwoXl = isTwoXlExempt(normalized);

	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = lines[i] ?? "";
		const code = stripLineComment(rawLine);
		if (code.length === 0) continue;

		const allowed = getAllowedRule(lines, i);
		const literals = extractStringLiterals(code);

		if (allowed !== "F-DR-01") {
			addCount(
				counts,
				"F-DR-01",
				countMatches(code, F_DR_01_PALETTE_RE) + countMatches(code, F_DR_01_BW_RE),
			);
		}

		if (allowed !== "F-DR-02" && literals.length > 0) {
			let hexCount = 0;
			for (const literal of literals) {
				hexCount += countMatches(literal, F_DR_02_HEX_RE) + countMatches(literal, F_DR_02_FN_RE);
			}
			addCount(counts, "F-DR-02", hexCount);
		}

		if (allowed !== "F-DR-03") {
			let typeCount = countMatches(code, F_DR_03_RE);
			if (!exemptTwoXl) typeCount += countMatches(code, F_DR_03_2XL_RE);
			addCount(counts, "F-DR-03", typeCount);
		}

		if (allowed !== "F-DR-04") {
			let tokenCount = countMatches(code, F_DR_04_OLD_RE) + countMatches(code, F_DR_04_OPACITY_RE);
			for (const literal of literals) {
				tokenCount += countMatches(literal, F_DR_04_GLASS_RE);
			}
			addCount(counts, "F-DR-04", tokenCount);
		}

		if (!exemptUi && allowed !== "F-DR-05") {
			F_DR_05_RE.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = F_DR_05_RE.exec(code)) !== null) {
				if (match[0] === "<input" && isHiddenFileInput(lines, i, match.index + match[0].length)) {
					continue;
				}
				addCount(counts, "F-DR-05", 1);
			}
		}

		if (!exemptUi && allowed !== "F-DR-06") {
			addCount(counts, "F-DR-06", countMatches(code, F_DR_06_RE));
		}

		if (allowed !== "F-DR-07") {
			let shapeCount = countMatches(code, F_DR_07_RE);
			for (const literal of literals) {
				shapeCount += countMatches(literal, F_DR_07_BARE_ROUNDED_RE);
			}
			addCount(counts, "F-DR-07", shapeCount);
		}

		if (allowed !== "F-DR-08") {
			addCount(counts, "F-DR-08", countMatches(code, F_DR_08_RE));
		}

		if (allowed !== "F-DR-09") {
			addCount(counts, "F-DR-09", countMatches(code, F_DR_09_RE));
		}
	}

	return counts;
}

function trackedSourceFiles(root: string): string[] {
	const result = spawnSync("git", ["ls-files", "-z", "*.ts", "*.tsx"], {
		cwd: root,
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(`git ls-files failed: ${result.stderr || "unknown error"}`);
	}
	return result.stdout.split("\0").filter((entry) => entry.length > 0);
}

export async function loadBaseline(root: string): Promise<DriftBaseline> {
	try {
		const raw = await fs.readFile(join(root, BASELINE_RELATIVE_PATH), "utf8");
		return JSON.parse(raw) as DriftBaseline;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

export function formatBaseline(baseline: DriftBaseline): string {
	const sortedPaths = Object.keys(baseline).toSorted();
	const lines = sortedPaths.flatMap((path) => {
		const rules = baseline[path];
		if (!rules) return [];
		const sortedRules = (Object.keys(rules) as DriftRuleId[])
			.filter((rule) => (rules[rule] ?? 0) > 0)
			.toSorted();
		if (sortedRules.length === 0) return [];
		const pairs = sortedRules.map((rule) => `"${rule}": ${rules[rule]}`);
		return [`\t${JSON.stringify(path)}: {${pairs.join(", ")}}`];
	});
	if (lines.length === 0) return "{}\n";
	return `{\n${lines.join(",\n")}\n}\n`;
}

export async function scanUiDrift(options: DriftScanOptions = {}): Promise<DriftScanResult> {
	const root = options.root ?? process.cwd();
	const baseline = options.baseline ?? (await loadBaseline(root));
	const candidates = (options.files ? [...options.files] : trackedSourceFiles(root))
		.map(normalizePath)
		.filter(isDriftScopedFile)
		.toSorted();

	const counts: DriftBaseline = {};
	const violations: DriftViolation[] = [];
	const seen = new Set<string>();
	let filesScanned = 0;

	for (const relativePath of candidates) {
		let content: string;
		try {
			content = await fs.readFile(join(root, relativePath), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		seen.add(relativePath);
		filesScanned += 1;

		const fileCounts = scanFileDrift(relativePath, content);
		if (Object.keys(fileCounts).length > 0) {
			counts[relativePath] = fileCounts;
		}

		const baselineCounts = baseline[relativePath] ?? {};
		const allRules = new Set<DriftRuleId>([
			...(Object.keys(fileCounts) as DriftRuleId[]),
			...(Object.keys(baselineCounts) as DriftRuleId[]),
		]);

		for (const rule of [...allRules].toSorted()) {
			const actual = fileCounts[rule] ?? 0;
			const limit = baselineCounts[rule] ?? 0;
			if (limit === 0 && actual > 0) {
				violations.push({ path: relativePath, rule, actual, baseline: 0, reason: "new-violation" });
			} else if (actual > limit) {
				violations.push({
					path: relativePath,
					rule,
					actual,
					baseline: limit,
					reason: "exceeds-baseline",
				});
			} else if (actual === 0 && limit > 0) {
				violations.push({
					path: relativePath,
					rule,
					actual: 0,
					baseline: limit,
					reason: "stale-baseline-rule",
				});
			} else if (actual < limit) {
				violations.push({
					path: relativePath,
					rule,
					actual,
					baseline: limit,
					reason: "stale-baseline-count",
				});
			}
		}
	}

	if (options.files === undefined) {
		for (const [baselinePath, baselineRules] of Object.entries(baseline)) {
			if (seen.has(baselinePath)) continue;
			for (const [rule, limit] of Object.entries(baselineRules) as [DriftRuleId, number][]) {
				if (limit > 0) {
					violations.push({
						path: baselinePath,
						rule,
						actual: 0,
						baseline: limit,
						reason: "missing-baseline-file",
					});
				}
			}
		}
	}

	return { filesScanned, counts, violations };
}

export function computeMonotonicUpdate(
	baseline: DriftBaseline,
	actual: DriftBaseline,
): { readonly next: DriftBaseline; readonly increases: readonly DriftViolation[] } {
	const next: DriftBaseline = {};
	const increases: DriftViolation[] = [];
	const allPaths = new Set([...Object.keys(baseline), ...Object.keys(actual)]);

	for (const path of [...allPaths].toSorted()) {
		const prevRules = baseline[path] ?? {};
		const curRules = actual[path] ?? {};
		const allRules = new Set<DriftRuleId>([
			...(Object.keys(prevRules) as DriftRuleId[]),
			...(Object.keys(curRules) as DriftRuleId[]),
		]);
		const updated: DriftCounts = {};
		for (const rule of [...allRules].toSorted()) {
			const prevVal = prevRules[rule] ?? 0;
			const curVal = curRules[rule] ?? 0;
			if (curVal > prevVal) {
				increases.push({
					path,
					rule,
					actual: curVal,
					baseline: prevVal,
					reason: prevVal === 0 ? "new-violation" : "exceeds-baseline",
				});
			} else if (curVal > 0) {
				updated[rule] = curVal;
			}
		}
		if (Object.keys(updated).length > 0) {
			next[path] = updated;
		}
	}

	return { next, increases };
}

function formatViolation(violation: DriftViolation): string {
	switch (violation.reason) {
		case "new-violation":
			return `${violation.path} [${violation.rule}]: ${violation.actual} new violation(s)`;
		case "exceeds-baseline":
			return `${violation.path} [${violation.rule}]: ${violation.actual} exceeds baseline ${violation.baseline}`;
		case "stale-baseline-rule":
			return `${violation.path} [${violation.rule}]: 0 violations remain (baseline ${violation.baseline}); run --update`;
		case "stale-baseline-count":
			return `${violation.path} [${violation.rule}]: dropped to ${violation.actual} (baseline ${violation.baseline}); run --update`;
		case "missing-baseline-file":
			return `${violation.path} [${violation.rule}]: file no longer exists; run --update`;
	}
}

if (import.meta.main) {
	const args = new Set(process.argv.slice(2));
	const updateMode = args.has("--update");
	const root = process.cwd();
	const baseline = await loadBaseline(root);
	const result = await scanUiDrift({ root, baseline });

	if (updateMode) {
		const { next, increases } = computeMonotonicUpdate(baseline, result.counts);
		if (increases.length > 0) {
			for (const violation of increases) {
				console.error(`UI drift update refused: ${formatViolation(violation)}`);
			}
			process.exit(1);
		}
		await fs.writeFile(join(root, BASELINE_RELATIVE_PATH), formatBaseline(next), "utf8");
		console.log(`UI drift baseline updated: ${Object.keys(next).length} files recorded.`);
		process.exit(0);
	}

	if (result.violations.length > 0) {
		for (const violation of result.violations) {
			console.error(`UI drift violation: ${formatViolation(violation)}`);
		}
		process.exit(1);
	}

	console.log(
		`UI drift check passed: ${result.filesScanned} files scanned (${Object.keys(baseline).length} baselined files)`,
	);
}
