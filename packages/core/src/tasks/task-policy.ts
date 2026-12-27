import { createHash, randomUUID } from "node:crypto";
import type { AgentTaskBlockingMode, AgentTaskStatus, AgentTaskSurface } from "@tsukaima/contracts";
import type {
	DeriveTaskIdempotencyKeyInput,
	SurfaceGraceBounds,
	SymbolicFutureHandleInput,
} from "./types.ts";

export const TERMINAL_TASK_STATUSES: ReadonlySet<AgentTaskStatus> = new Set<AgentTaskStatus>([
	"completed",
	"failed",
	"cancelled",
	"timed_out",
]);

export const ACTIVE_TASK_STATUSES: ReadonlySet<AgentTaskStatus> = new Set<AgentTaskStatus>([
	"queued",
	"running",
	"waiting_input",
]);

export const ALLOWED_TASK_TRANSITIONS: Readonly<
	Record<AgentTaskStatus, ReadonlySet<AgentTaskStatus>>
> = {
	queued: new Set<AgentTaskStatus>(["running", "cancelled", "timed_out", "failed"]),
	running: new Set<AgentTaskStatus>([
		"waiting_input",
		"completed",
		"failed",
		"cancelled",
		"timed_out",
		"uncertain",
	]),
	waiting_input: new Set<AgentTaskStatus>([
		"running",
		"cancelled",
		"timed_out",
		"failed",
		"uncertain",
	]),
	uncertain: new Set<AgentTaskStatus>(["completed", "failed", "cancelled"]),
	completed: new Set<AgentTaskStatus>(),
	failed: new Set<AgentTaskStatus>(),
	cancelled: new Set<AgentTaskStatus>(),
	timed_out: new Set<AgentTaskStatus>(),
};

export function isTerminalTaskStatus(status: AgentTaskStatus): boolean {
	return TERMINAL_TASK_STATUSES.has(status);
}

export function isActiveTaskStatus(status: AgentTaskStatus): boolean {
	return ACTIVE_TASK_STATUSES.has(status);
}

export function canTransitionTaskStatus(from: AgentTaskStatus, to: AgentTaskStatus): boolean {
	return ALLOWED_TASK_TRANSITIONS[from].has(to);
}

export const SURFACE_INLINE_GRACE_BOUNDS: Readonly<Record<AgentTaskSurface, SurfaceGraceBounds>> = {
	chat: { defaultMs: 5_000, maxMs: 15_000 },
	workspace: { defaultMs: 15_000, maxMs: 30_000 },
	goal: { defaultMs: 10_000, maxMs: 20_000 },
	maintenance: { defaultMs: 15_000, maxMs: 30_000 },
};

/**
 * Clamp `inlineGraceMs` to the owning surface's hard bound.
 * Always returns `0` when `blockingMode === "always_async"`.
 */
export function clampInlineGraceMs(
	surface: AgentTaskSurface,
	blockingMode: AgentTaskBlockingMode,
	requestedMs?: number,
): number {
	if (blockingMode === "always_async") return 0;
	const bounds = SURFACE_INLINE_GRACE_BOUNDS[surface];
	if (requestedMs === undefined || !Number.isFinite(requestedMs)) {
		return bounds.defaultMs;
	}
	return Math.min(bounds.maxMs, Math.max(200, Math.floor(requestedMs)));
}

/**
 * Derive an idempotency key for a task ledger entry.
 * Only deterministic when a non-empty `explicitKey` or `originToolCallId` is supplied;
 * otherwise mixes a fresh UUID nonce so distinct calls with missing tool-call IDs never collide.
 */
export function deriveTaskIdempotencyKey(input: DeriveTaskIdempotencyKeyInput): string {
	const explicit = input.explicitKey?.trim();
	if (explicit !== undefined && explicit.length > 0) {
		return createHash("sha256")
			.update(`${input.ownerSessionId}:explicit:${explicit}:${input.canonicalName}`)
			.digest("hex");
	}
	const callId = input.originToolCallId?.trim();
	if (callId !== undefined && callId.length > 0) {
		return createHash("sha256")
			.update(`${input.ownerSessionId}:${input.originRunId ?? ""}:${callId}:${input.canonicalName}`)
			.digest("hex");
	}
	return createHash("sha256")
		.update(
			`${input.ownerSessionId}:${input.originRunId ?? ""}:nonce:${randomUUID()}:${input.canonicalName}`,
		)
		.digest("hex");
}

const SENSITIVE_KEY_PATTERN =
	/pass(word|wd)?|secret|token|api[-_]?key|auth(orization)?|cookie|credential|private[-_]?key|access[-_]?key|bearer|ssn/iu;

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu,
	/\bsk-[A-Za-z0-9_-]{16,}\b/gu,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
	/\bAKIA[0-9A-Z]{16}\b/gu,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
];

const DEFAULT_MAX_STRING_CHARS = 512;
const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_SUMMARY_MAX_BYTES = 4_096;

function scrubString(value: string, maxChars: number): string {
	let scrubbed = value;
	for (const pattern of SENSITIVE_VALUE_PATTERNS) {
		scrubbed = scrubbed.replace(pattern, "[REDACTED]");
	}
	if (scrubbed.length > maxChars) {
		return `${scrubbed.slice(0, maxChars)}…`;
	}
	return scrubbed;
}

/**
 * Recursively redact sensitive keys/tokens and bound depth, entry count, and string length
 * before writing task args, results, errors, or event metadata to SQLite.
 */
export function scrubSensitiveValue(
	value: unknown,
	options: {
		readonly maxDepth?: number;
		readonly maxEntries?: number;
		readonly maxStringChars?: number;
	} = {},
	depth = 0,
	seen = new WeakSet<object>(),
): unknown {
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxStringChars = options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS;

	if (value === null || value === undefined) return value;
	if (typeof value === "string") return scrubString(value, maxStringChars);
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "bigint") return value.toString();
	if (typeof value !== "object") return String(value);

	if (seen.has(value)) return "[Circular]";
	if (depth >= maxDepth) return "[Truncated]";
	seen.add(value);

	try {
		if (Array.isArray(value)) {
			const items = value
				.slice(0, maxEntries)
				.map((item) => scrubSensitiveValue(item, options, depth + 1, seen));
			if (value.length > maxEntries) {
				items.push(`[+${value.length - maxEntries} more]`);
			}
			return items;
		}
		if (value instanceof Uint8Array) {
			return `[Binary ${value.byteLength} bytes]`;
		}
		if (value instanceof Date) {
			return value.toISOString();
		}
		const output: Record<string, unknown> = {};
		const entries = Object.entries(value as Record<string, unknown>);
		let count = 0;
		for (const [key, entryValue] of entries) {
			if (count >= maxEntries) {
				output.truncatedKeys = entries.length - count;
				break;
			}
			output[key] = SENSITIVE_KEY_PATTERN.test(key)
				? "[REDACTED]"
				: scrubSensitiveValue(entryValue, options, depth + 1, seen);
			count += 1;
		}
		return output;
	} finally {
		seen.delete(value);
	}
}

export function buildRedactedArgsSummary(
	args: unknown,
	maxBytes = DEFAULT_SUMMARY_MAX_BYTES,
): Record<string, unknown> {
	const scrubbed = scrubSensitiveValue(args);
	const record =
		scrubbed !== null && typeof scrubbed === "object" && !Array.isArray(scrubbed)
			? (scrubbed as Record<string, unknown>)
			: scrubbed === undefined
				? {}
				: { value: scrubbed };
	const encoder = new TextEncoder();
	const serialized = JSON.stringify(record);
	if (encoder.encode(serialized).byteLength <= maxBytes) {
		return record;
	}
	return {
		keys: Object.keys(record).slice(0, 32),
		originalBytes: encoder.encode(serialized).byteLength,
		truncated: true,
	};
}

/**
 * Format the structured symbolic future handle returned to the model when a call detaches
 * or suspends waiting for input (AsyncFC arXiv:2605.15077).
 */
export function formatSymbolicFutureHandle(
	input: SymbolicFutureHandleInput,
): Record<string, unknown> {
	const base: Record<string, unknown> = {
		async: true,
		blockingMode: input.blockingMode,
		inlineGraceMs: input.inlineGraceMs,
		maxDurationMs: input.maxDurationMs,
		note:
			input.status === "waiting_input"
				? "Task is suspended waiting for user input or approval. Do not spin-poll; respond concisely or collect via task_input once authorized."
				: "Task is running asynchronously in the background. Do not spin-poll task_get; you will be notified automatically when it completes or needs input. Use task_wait only if you must block on it now.",
		sideEffect: input.sideEffect,
		status: input.status,
		taskId: input.taskId,
		toolName: input.toolName,
	};
	if (input.inputRequest !== undefined) {
		base.inputRequest = scrubSensitiveValue(input.inputRequest);
	}
	return base;
}
