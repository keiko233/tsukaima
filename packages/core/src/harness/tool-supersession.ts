import type { ModelMessage } from "@tanstack/ai";

export const DEFAULT_SUPERSESSION_GRACE_ROUNDS = 2;
export const DEFAULT_SUPERSESSION_MIN_BATCH_CHARS = 1_600;
export const DEFAULT_PREFIX_CACHE_TTL_MS = 300_000;
export const MAX_CANONICAL_JSON_DEPTH = 24;
export const MAX_CANONICAL_JSON_NODES = 2_048;

export type ToolOperationKind = "read" | "write" | "exec" | "query";

export interface ToolTargetSignature {
	readonly canonicalArgs: string;
	readonly opKind: ToolOperationKind;
	readonly targetKey: string;
	readonly toolFamily: string;
	readonly toolName: string;
}

export interface ToolSupersessionEntry {
	readonly isFailed: boolean;
	readonly messageIndex: number;
	readonly payloadChars: number;
	readonly signature: ToolTargetSignature;
	readonly supersededByIndex: number | null;
	readonly supersededBySeq: number | null;
	readonly toolCallId: string;
	readonly toolRoundsAfter: number;
	readonly withinGraceWindow: boolean;
}

export interface ToolSupersessionAnalysis {
	readonly activeErrorIndices: ReadonlySet<number>;
	readonly byMessageIndex: ReadonlyMap<number, ToolSupersessionEntry>;
	readonly eligibleSupersededIndices: ReadonlySet<number>;
	readonly entries: readonly ToolSupersessionEntry[];
	readonly graceSupersededIndices: ReadonlySet<number>;
	readonly totalToolRounds: number;
}

export interface SupersessionBatchCommitInput {
	readonly cacheTtlMs?: number | undefined;
	readonly currentEstimatedTokens?: number | undefined;
	readonly idleElapsedMs?: number | undefined;
	readonly maturedSupersededChars: number;
	readonly minBatchChars?: number | undefined;
	readonly triggerTokens?: number | undefined;
}

export interface SupersessionBatchCommitDecision {
	readonly commit: boolean;
	readonly reason:
		| "cold_cache_ttl"
		| "high_water_chars"
		| "token_pressure"
		| "defer_keep_prefix_cache";
}

const ARCHIVED_TOOL_STUB_RE =
	/^\[Archived tool output \([\w.:/-]+, \d+ chars, sha256:[0-9a-f]{12}(?:, superseded by seq:\d+)?\) -> episode:[\w.:/-]+\. Call episode_read or episode_search if exact raw lines are needed\.\]$/u;

const TARGET_ARG_KEYS = [
	"path",
	"file",
	"filePath",
	"filepath",
	"uri",
	"url",
	"nodePath",
	"episodeId",
	"command",
	"cmd",
	"query",
] as const;

const FAILURE_STATUS_VALUES = new Set(["failed", "error", "errored", "timeout", "timed_out"]);

const LINE_ERROR_PATTERNS: readonly RegExp[] = [
	/^\s*\[ERROR\]/im,
	/^\s*\[FATAL\]/im,
	/^\s*(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|Error):\s+\S/m,
	/Traceback \(most recent call last\):/m,
	/^\s+at\s+\S+\s+\([^)]+:\d+:\d+\)/m,
	/^\s*File\s+"[^"]+",\s+line\s+\d+,\s+in\s+/m,
	/\bexited with (?:status|code)\s+[1-9]\d*\b/i,
	/\bCommand failed with exit code\s+[1-9]\d*\b/i,
];

/**
 * Full-string verification of a genuine microcompacted tool-output pointer stub so untrusted tool
 * payloads starting with `[Archived tool output (` cannot spoof stub status and bypass error checks.
 */
export function isArchivedToolOutputStub(text: string): boolean {
	return ARCHIVED_TOOL_STUB_RE.test(text.trim());
}

function serializeToolContent(content: ModelMessage["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const chunks: string[] = [];
	for (const part of content) {
		if (part.type === "text") {
			chunks.push(part.content);
		} else {
			chunks.push(JSON.stringify(part));
		}
	}
	return chunks.join("\n");
}

function normalizeForCanonicalJson(
	value: unknown,
	seen: WeakSet<object>,
	depth: number,
	budget: { remaining: number },
): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value !== "object") return value;
	if (budget.remaining <= 0) return "[Truncated]";
	budget.remaining -= 1;
	if (depth >= MAX_CANONICAL_JSON_DEPTH) return "[MaxDepth]";
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	if (Array.isArray(value)) {
		return value.map((item) => normalizeForCanonicalJson(item, seen, depth + 1, budget));
	}
	const record = value as Record<string, unknown>;
	const sorted = Object.create(null) as Record<string, unknown>;
	for (const key of Object.keys(record).toSorted()) {
		const entry = record[key];
		if (entry !== undefined) {
			sorted[key] = normalizeForCanonicalJson(entry, seen, depth + 1, budget);
		}
	}
	return sorted;
}

function parseRawArgs(rawArgs: unknown): unknown {
	if (typeof rawArgs !== "string") return rawArgs;
	const trimmed = rawArgs.trim();
	if (trimmed.length === 0) return {};
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return JSON.parse(trimmed);
		} catch {
			return trimmed;
		}
	}
	return trimmed;
}

const CANONICAL_ARGS_CACHE_MAX = 512;
const CANONICAL_ARGS_CACHE_MAX_CHARS = 16_384;
const canonicalArgsCache = new Map<string, string>();

/**
 * Deterministic recursive object-key sort with null-prototype maps, depth/node caps, and a bounded
 * 512-entry string LRU so repeated supersession/compaction passes reuse canonical JSON in O(1).
 */
export function canonicalizeToolArgsJson(rawArgs: unknown): string {
	if (typeof rawArgs === "string" && rawArgs.length <= CANONICAL_ARGS_CACHE_MAX_CHARS) {
		const hit = canonicalArgsCache.get(rawArgs);
		if (hit !== undefined) {
			canonicalArgsCache.delete(rawArgs);
			canonicalArgsCache.set(rawArgs, hit);
			return hit;
		}
	}
	const parsed = parseRawArgs(rawArgs);
	const result =
		typeof parsed === "string"
			? JSON.stringify(parsed)
			: (JSON.stringify(
					normalizeForCanonicalJson(parsed ?? {}, new WeakSet<object>(), 0, {
						remaining: MAX_CANONICAL_JSON_NODES,
					}),
				) ?? "{}");
	if (typeof rawArgs === "string" && rawArgs.length <= CANONICAL_ARGS_CACHE_MAX_CHARS) {
		if (canonicalArgsCache.size >= CANONICAL_ARGS_CACHE_MAX) {
			const oldest = canonicalArgsCache.keys().next().value;
			if (oldest !== undefined) canonicalArgsCache.delete(oldest);
		}
		canonicalArgsCache.set(rawArgs, result);
	}
	return result;
}

function hasJsonFailureFlag(parsed: Record<string, unknown>): boolean {
	if (parsed.ok === false || parsed.success === false) return true;
	if (parsed.is_error === true || parsed.isError === true) return true;
	if (typeof parsed.exitCode === "number" && parsed.exitCode !== 0) return true;
	if (typeof parsed.exit_code === "number" && parsed.exit_code !== 0) return true;
	if (typeof parsed.status === "string" && FAILURE_STATUS_VALUES.has(parsed.status.toLowerCase())) {
		return true;
	}
	const err = parsed.error;
	if (err !== undefined && err !== null && err !== false) {
		if (typeof err === "string") return err.trim().length > 0;
		return true;
	}
	return false;
}

/**
 * Detects unresolved error outputs while avoiding false positives on normal prose
 * that merely mentions the word "error".
 */
export function isFailedToolPayload(serializedPayload: string): boolean {
	const trimmed = serializedPayload.trim();
	if (trimmed.length === 0 || isArchivedToolOutputStub(trimmed)) {
		return false;
	}
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
				if (hasJsonFailureFlag(parsed as Record<string, unknown>)) return true;
			}
		} catch {
			// Fall through to line-anchored error patterns.
		}
	}
	return LINE_ERROR_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function classifyOperationKind(toolName: string): ToolOperationKind {
	const lower = toolName.toLowerCase();
	if (
		/(?:^|[_.-])(exec|run|bash|shell|cmd|command|spawn)(?:$|[_.-])/.test(lower) ||
		lower === "exec"
	) {
		return "exec";
	}
	if (
		/(?:^|[_.-])(write|patch|edit|create|update|delete|remove|put|post|save|append|replace|set)(?:$|[_.-])/.test(
			lower,
		)
	) {
		return "write";
	}
	if (
		/(?:^|[_.-])(read|get|fetch|open|list|tree|cat|view|stat|inspect|load)(?:$|[_.-])/.test(lower)
	) {
		return "read";
	}
	return "query";
}

function classifyToolFamily(toolName: string): string {
	const lower = toolName.toLowerCase();
	if (lower.startsWith("mem_")) return "mem";
	if (lower.startsWith("episode_")) return "episode";
	if (lower.startsWith("web_")) return "web";
	if (lower.startsWith("git_")) return "git";
	if (/(?:^|[_.-])(file|fs|read|write|patch|edit|view|list|cat|stat)(?:$|[_.-])/.test(lower)) {
		return "fs";
	}
	const sep = lower.search(/[_.-]/);
	return sep > 0 ? lower.slice(0, sep) : lower;
}

function extractTargetKey(parsedArgs: unknown, canonicalArgs: string): string {
	if (parsedArgs !== null && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
		const record = parsedArgs as Record<string, unknown>;
		for (const key of TARGET_ARG_KEYS) {
			if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
			const val = record[key];
			if (typeof val === "string" && val.trim().length > 0) {
				return `${key}:${val.trim()}`;
			}
		}
	}
	return `args:${canonicalArgs}`;
}

export function extractToolTargetSignature(
	toolName: string,
	rawArgs: unknown,
): ToolTargetSignature {
	const parsedArgs = parseRawArgs(rawArgs);
	const canonicalArgs = canonicalizeToolArgsJson(parsedArgs);
	return {
		canonicalArgs,
		opKind: classifyOperationKind(toolName),
		targetKey: extractTargetKey(parsedArgs, canonicalArgs),
		toolFamily: classifyToolFamily(toolName),
		toolName,
	};
}

function canSupersede(earlier: ToolSupersessionEntry, later: ToolSupersessionEntry): boolean {
	if (later.isFailed) return false;
	const a = earlier.signature;
	const b = later.signature;

	// Active-Error Protection Invariant: failed outputs may ONLY be superseded by a passing
	// invocation of the same tool targeting the same key or canonical args.
	if (earlier.isFailed) {
		if (a.toolName !== b.toolName) return false;
		if (a.opKind === "exec" || a.opKind === "query") {
			return a.canonicalArgs === b.canonicalArgs;
		}
		return a.targetKey === b.targetKey || a.canonicalArgs === b.canonicalArgs;
	}

	if (a.opKind === "read") {
		return (
			(b.opKind === "read" || b.opKind === "write") &&
			a.toolFamily === b.toolFamily &&
			a.targetKey === b.targetKey
		);
	}
	if (a.opKind === "write") {
		return b.opKind === "write" && a.toolFamily === b.toolFamily && a.targetKey === b.targetKey;
	}
	return a.toolName === b.toolName && a.canonicalArgs === b.canonicalArgs;
}

/**
 * Analyzes tool-call/result pairs in a transcript to determine which earlier tool outputs
 * have been superseded by later operations, enforcing active-error protection and a
 * configurable grace window (in subsequent tool-bearing assistant rounds).
 */
export function analyzeToolSupersession(
	messages: readonly ModelMessage[],
	options: { readonly graceToolRounds?: number | undefined } = {},
): ToolSupersessionAnalysis {
	const graceToolRounds = Math.max(
		0,
		Math.trunc(options.graceToolRounds ?? DEFAULT_SUPERSESSION_GRACE_ROUNDS),
	);

	const callMetaById = new Map<
		string,
		{ readonly rawArgs: unknown; readonly roundIndex: number; readonly toolName: string }
	>();
	let totalToolRounds = 0;

	for (const msg of messages) {
		if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
			const roundIndex = totalToolRounds;
			totalToolRounds += 1;
			for (const tc of msg.toolCalls) {
				if (tc?.id && tc.function?.name) {
					callMetaById.set(tc.id, {
						rawArgs: tc.function.arguments,
						roundIndex,
						toolName: tc.function.name,
					});
				}
			}
		}
	}

	const rawEntries: Array<{
		readonly isFailed: boolean;
		readonly messageIndex: number;
		readonly payloadChars: number;
		readonly roundIndex: number;
		readonly signature: ToolTargetSignature;
		readonly toolCallId: string;
	}> = [];

	for (const [idx, msg] of messages.entries()) {
		if (msg.role !== "tool") continue;
		const toolCallId = msg.toolCallId ?? `idx:${idx}`;
		const meta = callMetaById.get(toolCallId);
		const toolName = meta?.toolName ?? "tool_result";
		const rawArgs = meta?.rawArgs ?? {};
		const roundIndex = meta?.roundIndex ?? Math.max(0, totalToolRounds - 1);
		const serialized = serializeToolContent(msg.content);
		rawEntries.push({
			isFailed: isFailedToolPayload(serialized),
			messageIndex: idx,
			payloadChars: serialized.length,
			roundIndex,
			signature: extractToolTargetSignature(toolName, rawArgs),
			toolCallId,
		});
	}

	const entries: ToolSupersessionEntry[] = [];
	const byMessageIndex = new Map<number, ToolSupersessionEntry>();
	const activeErrorIndices = new Set<number>();
	const eligibleSupersededIndices = new Set<number>();
	const graceSupersededIndices = new Set<number>();

	for (let i = 0; i < rawEntries.length; i += 1) {
		const current = rawEntries[i]!;
		const toolRoundsAfter = Math.max(0, totalToolRounds - 1 - current.roundIndex);
		let supersededByIndex: number | null = null;

		const probe: ToolSupersessionEntry = {
			isFailed: current.isFailed,
			messageIndex: current.messageIndex,
			payloadChars: current.payloadChars,
			signature: current.signature,
			supersededByIndex: null,
			supersededBySeq: null,
			toolCallId: current.toolCallId,
			toolRoundsAfter,
			withinGraceWindow: false,
		};

		for (let j = i + 1; j < rawEntries.length; j += 1) {
			const later = rawEntries[j]!;
			const laterProbe: ToolSupersessionEntry = {
				isFailed: later.isFailed,
				messageIndex: later.messageIndex,
				payloadChars: later.payloadChars,
				signature: later.signature,
				supersededByIndex: null,
				supersededBySeq: null,
				toolCallId: later.toolCallId,
				toolRoundsAfter: 0,
				withinGraceWindow: false,
			};
			if (canSupersede(probe, laterProbe)) {
				supersededByIndex = later.messageIndex;
				break;
			}
		}

		const withinGraceWindow = supersededByIndex !== null && toolRoundsAfter < graceToolRounds;
		const finalized: ToolSupersessionEntry = {
			isFailed: current.isFailed,
			messageIndex: current.messageIndex,
			payloadChars: current.payloadChars,
			signature: current.signature,
			supersededByIndex,
			supersededBySeq: supersededByIndex === null ? null : supersededByIndex + 1,
			toolCallId: current.toolCallId,
			toolRoundsAfter,
			withinGraceWindow,
		};
		entries.push(finalized);
		byMessageIndex.set(finalized.messageIndex, finalized);
		if (finalized.isFailed && finalized.supersededByIndex === null) {
			activeErrorIndices.add(finalized.messageIndex);
		} else if (finalized.supersededByIndex !== null) {
			if (finalized.withinGraceWindow) {
				graceSupersededIndices.add(finalized.messageIndex);
			} else {
				eligibleSupersededIndices.add(finalized.messageIndex);
			}
		}
	}

	return {
		activeErrorIndices,
		byMessageIndex,
		eligibleSupersededIndices,
		entries,
		graceSupersededIndices,
		totalToolRounds,
	};
}

/**
 * KV-cache-aware batch commit gate so callers do not bust prefix KV-cache every turn
 * for tiny mid-prefix supersession edits.
 */
export function shouldCommitSupersessionBatch(
	input: SupersessionBatchCommitInput,
): SupersessionBatchCommitDecision {
	const maturedChars = Math.max(0, Math.trunc(input.maturedSupersededChars));
	if (maturedChars === 0) {
		return { commit: false, reason: "defer_keep_prefix_cache" };
	}
	if (
		input.currentEstimatedTokens !== undefined &&
		input.triggerTokens !== undefined &&
		input.triggerTokens > 0 &&
		input.currentEstimatedTokens >= input.triggerTokens
	) {
		return { commit: true, reason: "token_pressure" };
	}
	const cacheTtlMs = Math.max(0, Math.trunc(input.cacheTtlMs ?? DEFAULT_PREFIX_CACHE_TTL_MS));
	if (input.idleElapsedMs !== undefined && input.idleElapsedMs >= cacheTtlMs) {
		return { commit: true, reason: "cold_cache_ttl" };
	}
	const minBatchChars = Math.max(
		1,
		Math.trunc(input.minBatchChars ?? DEFAULT_SUPERSESSION_MIN_BATCH_CHARS),
	);
	if (maturedChars >= minBatchChars) {
		return { commit: true, reason: "high_water_chars" };
	}
	return { commit: false, reason: "defer_keep_prefix_cache" };
}
