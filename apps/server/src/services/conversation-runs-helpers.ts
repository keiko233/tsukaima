import {
	type RunRound,
	type RunSegmentStatus,
	type RunSegmentSummary,
	type RunSegmentTriggerKind,
	type RunStep,
	runRoundSchema,
} from "@tsukaima/contracts";
import type { conversationRunSegments } from "@tsukaima/db";

export type SegmentRow = typeof conversationRunSegments.$inferSelect;

export interface SegmentHeaderRow {
	readonly durationMs: number | null;
	readonly endedAt: string | null;
	readonly failureDetail: string | null;
	readonly finalMessageId: string | null;
	readonly id: string;
	readonly roundCount: number;
	readonly runId: string;
	readonly segmentIndex: number;
	readonly seq: number;
	readonly startedAt: string;
	readonly status: string;
	readonly triggerKind: RunSegmentTriggerKind;
	readonly triggerMessageId: string | null;
}

const SEGMENT_STATUSES: ReadonlySet<string> = new Set([
	"running",
	"steered",
	"completed",
	"interrupted",
	"failed",
	"suppressed",
]);

export function parseRounds(json: string): RunRound[] {
	try {
		const parsed = runRoundSchema.array().safeParse(JSON.parse(json));
		return parsed.success ? parsed.data : [];
	} catch {
		return [];
	}
}

export function statusOf(value: string): RunSegmentStatus {
	return SEGMENT_STATUSES.has(value) ? (value as RunSegmentStatus) : "running";
}

export function durationMs(startedAt: string, endedAt: string): number {
	const start = Date.parse(startedAt);
	const end = Date.parse(endedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
	return Math.max(0, Math.round(end - start));
}

export function toSegmentSummary(segment: SegmentRow): RunSegmentSummary {
	const rounds = parseRounds(segment.roundsJson);
	return {
		durationMs: segment.durationMs,
		endedAt: segment.endedAt,
		failureDetail: segment.failureDetail,
		finalMessageId: segment.finalMessageId,
		id: segment.id,
		roundCount: rounds.length,
		rounds,
		roundsLoaded: true,
		runId: segment.runId,
		segmentIndex: segment.segmentIndex,
		seq: segment.seq,
		startedAt: segment.startedAt,
		status: statusOf(segment.status),
		triggerKind: segment.triggerKind,
		triggerMessageId: segment.triggerMessageId,
	};
}

export function toSegmentHeaderSummary(row: SegmentHeaderRow): RunSegmentSummary {
	const roundCount = Math.max(0, Number(row.roundCount) || 0);
	return {
		durationMs: row.durationMs,
		endedAt: row.endedAt,
		failureDetail: row.failureDetail,
		finalMessageId: row.finalMessageId,
		id: row.id,
		roundCount,
		rounds: [],
		roundsLoaded: roundCount === 0,
		runId: row.runId,
		segmentIndex: row.segmentIndex,
		seq: row.seq,
		startedAt: row.startedAt,
		status: statusOf(row.status),
		triggerKind: row.triggerKind,
		triggerMessageId: row.triggerMessageId,
	};
}

/**
 * Persist one structured round as the same step chain the transcript already renders.
 *
 * Segments are the durable source of truth after a run ends, so a reader that only knows the
 * step protocol must still be able to expand an answer without reading provider entries.
 */
export function roundsToRunSteps(rounds: readonly RunRound[]): RunStep[] {
	const steps: RunStep[] = [];
	let call = 0;
	let elapsedMs = 0;
	for (const round of rounds) {
		call += 1;
		const startedAtMs = elapsedMs;
		const endMs =
			round.durationMs === undefined ? undefined : startedAtMs + Math.max(0, round.durationMs);
		steps.push({
			attempt: 1,
			call,
			...(endMs === undefined ? {} : { endedAtMs: endMs }),
			...(round.failure === undefined ? {} : { error: round.failure }),
			kind: "model",
			...(round.model === undefined
				? {}
				: { modelId: round.model.modelId, providerId: round.model.providerId }),
			startedAtMs,
			status: round.stopReason === "error" ? "failed" : "done",
		});
		if (round.thinking !== undefined && round.thinking.trim().length > 0) {
			steps.push({ kind: "thinking", text: round.thinking });
		}
		if (round.intermediateText !== undefined && round.intermediateText.trim().length > 0) {
			steps.push({ kind: "text", text: round.intermediateText });
		}
		for (const tool of round.toolCalls) {
			steps.push({
				argumentsText: tool.argumentsText,
				isError: tool.isError,
				kind: "tool",
				output: tool.output,
				toolName: tool.toolName,
			});
		}
		if (round.failure !== undefined && round.stopReason === "error") {
			steps.push({ detail: round.failure, kind: "failure" });
		}
		elapsedMs = endMs ?? elapsedMs;
	}
	return steps;
}
