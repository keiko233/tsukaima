import type { LiveRunSnapshot } from "@tsukaima/core";
import {
	computeRunStepCount,
	type RunRound,
	type RunSegmentStatus,
	type RunSegmentSummary,
	type RunSegmentTriggerKind,
	type RunStep,
	type RunToolCall,
	runRoundSchema,
} from "@tsukaima/contracts";
import type { conversationRunSegments } from "@tsukaima/db";
import {
	filterRoundsAfterCommittedSegments,
	type CommittedSegmentExclusion,
} from "./conversation-runs-reconcile.ts";

export type SegmentRow = typeof conversationRunSegments.$inferSelect;

export interface SegmentHeaderRow {
	readonly durationMs: number | null;
	readonly endedAt: string | null;
	readonly failureDetail: string | null;
	readonly finalMessageId: string | null;
	readonly id: string;
	readonly roundCount?: number;
	readonly roundsJson?: string | null;
	readonly runId: string;
	readonly segmentIndex: number;
	readonly seq: number;
	readonly startedAt: string;
	readonly status: string;
	readonly stepCount?: number;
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

function toolContentSignature(tool: RunToolCall): string {
	return `${tool.toolName}\0${tool.argumentsText}\0${tool.output}\0${tool.isError ? "1" : "0"}`;
}

function mergeToolOutcome(target: RunToolCall, incoming: RunToolCall): RunToolCall {
	return {
		...target,
		argumentsText:
			target.argumentsText.length >= incoming.argumentsText.length
				? target.argumentsText
				: incoming.argumentsText,
		isError: target.isError || incoming.isError,
		output: target.output.length >= incoming.output.length ? target.output : incoming.output,
		...(target.status === "done"
			? { status: "done" as const }
			: incoming.status !== undefined
				? { status: incoming.status }
				: {}),
	};
}

/**
 * Self-heals legacy triangular-accumulated `rounds_json` rows at read time without mutating SQLite.
 *
 * - With `callId`: each `callId` belongs exclusively to the earliest round that introduced it;
 *   later rounds re-emitting the same `callId` have the duplicate stripped (merging any richer
 *   output/status back onto the owning round).
 * - Without `callId`: strips strictly prefix-matched historical tool sequences emitted by legacy
 *   cumulative snapshots (`rounds[i].toolCalls` starting with the exact prior accumulated sequence)
 *   while preserving legitimate repeated identical calls (e.g. `device_list({})`) across adjacent
 *   rounds.
 */
export function normalizeAndDedupeRunRounds(rounds: readonly RunRound[]): RunRound[] {
	if (rounds.length === 0) return [];
	const normalized: RunRound[] = [];
	const ownerByCallId = new Map<string, { roundIndex: number; toolIndex: number }>();
	const accumulatedPrefix: RunToolCall[] = [];

	for (const round of rounds) {
		let candidateTools: RunToolCall[] = round.toolCalls.map((tool) => ({ ...tool }));

		// Legacy rows without callId: detect cumulative prefix replay.
		const hasAnyCallId = candidateTools.some(
			(tool) => typeof tool.callId === "string" && tool.callId.length > 0,
		);
		if (!hasAnyCallId && accumulatedPrefix.length > 0 && candidateTools.length > 0) {
			const prefixLen = accumulatedPrefix.length;
			const isStrictLongerPrefix = candidateTools.length > prefixLen;
			const isMultiToolExactReplay = prefixLen >= 2 && candidateTools.length === prefixLen;
			if (isStrictLongerPrefix || isMultiToolExactReplay) {
				let prefixMatches = true;
				for (let index = 0; index < prefixLen; index += 1) {
					if (
						toolContentSignature(candidateTools[index]!) !==
						toolContentSignature(accumulatedPrefix[index]!)
					) {
						prefixMatches = false;
						break;
					}
				}
				if (prefixMatches) {
					candidateTools = candidateTools.slice(prefixLen);
				}
			}
		}

		const keptTools: RunToolCall[] = [];
		const currentRoundIdx = normalized.length;
		for (const tool of candidateTools) {
			const callId = tool.callId?.trim();
			if (callId !== undefined && callId.length > 0) {
				const existingOwner = ownerByCallId.get(callId);
				if (existingOwner !== undefined) {
					if (existingOwner.roundIndex < currentRoundIdx) {
						const ownerRound = normalized[existingOwner.roundIndex]!;
						ownerRound.toolCalls[existingOwner.toolIndex] = mergeToolOutcome(
							ownerRound.toolCalls[existingOwner.toolIndex]!,
							tool,
						);
					} else {
						keptTools[existingOwner.toolIndex] = mergeToolOutcome(
							keptTools[existingOwner.toolIndex]!,
							tool,
						);
					}
					continue;
				}
				ownerByCallId.set(callId, {
					roundIndex: currentRoundIdx,
					toolIndex: keptTools.length,
				});
			}
			keptTools.push(tool);
		}

		for (const tool of keptTools) {
			accumulatedPrefix.push(tool);
		}

		normalized.push({
			...round,
			roundIndex: currentRoundIdx,
			toolCalls: keptTools,
		});
	}

	return normalized;
}

export function parseRounds(json: string): RunRound[] {
	try {
		const parsed = runRoundSchema.array().safeParse(JSON.parse(json));
		return parsed.success ? normalizeAndDedupeRunRounds(parsed.data) : [];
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

export function hasRoundThinking(rounds: readonly RunRound[]): boolean {
	return rounds.some((round) => (round.thinking?.trim().length ?? 0) > 0);
}

export function toSegmentSummary(segment: SegmentRow): RunSegmentSummary {
	const rounds = parseRounds(segment.roundsJson);
	return {
		durationMs: segment.durationMs,
		endedAt: segment.endedAt,
		failureDetail: segment.failureDetail,
		finalMessageId: segment.finalMessageId,
		hasThinking: hasRoundThinking(rounds),
		id: segment.id,
		roundCount: rounds.length,
		rounds,
		roundsLoaded: true,
		runId: segment.runId,
		segmentIndex: segment.segmentIndex,
		seq: segment.seq,
		startedAt: segment.startedAt,
		status: statusOf(segment.status),
		stepCount: computeRunStepCount(rounds),
		triggerKind: segment.triggerKind,
		triggerMessageId: segment.triggerMessageId,
	};
}

export function toSegmentHeaderSummary(row: SegmentHeaderRow): RunSegmentSummary {
	const parsed = typeof row.roundsJson === "string" ? parseRounds(row.roundsJson) : undefined;
	const roundCount =
		parsed !== undefined ? parsed.length : Math.max(0, Number(row.roundCount) || 0);
	const stepCount =
		parsed !== undefined
			? computeRunStepCount(parsed)
			: row.stepCount !== undefined
				? Math.max(0, Number(row.stepCount) || 0)
				: roundCount;
	const hasThinking = parsed !== undefined ? hasRoundThinking(parsed) : false;
	return {
		durationMs: row.durationMs,
		endedAt: row.endedAt,
		failureDetail: row.failureDetail,
		finalMessageId: row.finalMessageId,
		...(hasThinking ? { hasThinking: true } : {}),
		id: row.id,
		roundCount,
		rounds: [],
		roundsLoaded: roundCount === 0,
		runId: row.runId,
		segmentIndex: row.segmentIndex,
		seq: row.seq,
		startedAt: row.startedAt,
		status: statusOf(row.status),
		stepCount,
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

const TOOL_ARGUMENTS_MAX_CHARS = 1_000;
const TOOL_OUTPUT_MAX_CHARS = 4_000;
const FAILURE_MAX_CHARS = 2_000;

function clipText(value: string, max: number): string {
	const trimmed = value.trim();
	if (trimmed.length <= max) return trimmed;
	return `${trimmed.slice(0, Math.max(0, max - 1))}…`;
}

function uncommittedText(value: string, committed: readonly string[]): string {
	const right = value.trim();
	if (right.length === 0) return "";
	let remainder = right;
	for (const text of committed) {
		const left = text.trim();
		if (left.length === 0 || !remainder.startsWith(left)) continue;
		if (remainder.length === left.length) return "";
		const next = remainder.charAt(left.length);
		if (!/\s/u.test(next)) continue;
		const candidate = remainder.slice(left.length).trim();
		if (candidate.length < remainder.length) remainder = candidate;
	}
	return remainder;
}

interface MutableTrackedRound {
	durationMs: number | undefined;
	failure: string | undefined;
	intermediateText: string;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	readonly roundIndex: number;
	readonly startedAtMs: number;
	stopReason: RunRound["stopReason"];
	thinking: string;
	toolCalls: RunToolCall[];
}

export class SegmentRoundAccumulator {
	readonly #rounds: MutableTrackedRound[] = [];
	readonly #toolOwnerRound = new Map<string, number>();
	readonly #excluded: CommittedSegmentExclusion | undefined;
	#turns = 0;
	durableRunKey: string | undefined;
	lastSignature = "";
	runId: string | undefined;
	segmentId: string | undefined;

	constructor(
		runId?: string,
		segmentId?: string,
		options?: {
			readonly durableRunKey?: string | null | undefined;
			readonly excluded?: CommittedSegmentExclusion | undefined;
		},
	) {
		this.runId = runId;
		this.segmentId = segmentId;
		this.durableRunKey = options?.durableRunKey ?? undefined;
		this.#excluded = options?.excluded;
	}

	observe(snapshot: LiveRunSnapshot, now = Date.now()): RunRound[] {
		if (snapshot.rounds !== undefined && snapshot.rounds.length > 0) {
			const scopedRounds = filterRoundsAfterCommittedSegments(snapshot.rounds, this.#excluded);
			this.#syncStructuredRounds(scopedRounds, now);
			if (snapshot.settled) this.#closeCurrentRound(snapshot.failure, now);
			this.#turns = snapshot.turns;
			return this.rounds(snapshot.settled && snapshot.failure !== undefined);
		}
		const activeTools =
			this.#excluded === undefined || this.#excluded.callIds.size === 0
				? snapshot.tools
				: snapshot.tools.filter((tool) => !this.#excluded!.callIds.has(tool.callId));
		const activeDrafts =
			this.#excluded === undefined || this.#excluded.callIds.size === 0
				? snapshot.draftTools
				: snapshot.draftTools.filter((draft) => !this.#excluded!.callIds.has(draft.callId));
		const hasBody =
			snapshot.turns > 0 ||
			snapshot.attempt !== undefined ||
			(snapshot.partialThinking?.trim().length ?? 0) > 0 ||
			(snapshot.partialText?.trim().length ?? 0) > 0 ||
			activeTools.length > 0 ||
			activeDrafts.length > 0 ||
			snapshot.model !== undefined;
		const newRound = snapshot.turns > this.#turns;
		if (newRound && this.#rounds.length > 0) {
			this.#closeCurrentRound(snapshot.failure, now);
		}
		if (!snapshot.settled && (newRound || (this.#rounds.length === 0 && hasBody))) {
			this.#openRound(snapshot, now);
		}
		const current = this.#rounds.at(-1);
		if (current !== undefined) {
			if (snapshot.model !== undefined) {
				current.model = {
					modelId: snapshot.model.modelId,
					providerId: snapshot.model.providerId,
				};
			}
			const priorThinking = this.#rounds.slice(0, -1).map((round) => round.thinking);
			const priorText = this.#rounds.slice(0, -1).map((round) => round.intermediateText);
			const thinking = uncommittedText(snapshot.partialThinking ?? "", priorThinking);
			if (thinking.length >= current.thinking.length) current.thinking = thinking;
			const text = uncommittedText(snapshot.partialText ?? "", priorText);
			if (text.length >= current.intermediateText.length) current.intermediateText = text;

			const currentRoundIdx = this.#rounds.length - 1;
			for (const draft of activeDrafts) {
				if (activeTools.some((tool) => tool.callId === draft.callId)) continue;
				this.#upsertOwnedTool(currentRoundIdx, {
					argumentsText: clipText(draft.argumentsText ?? "", TOOL_ARGUMENTS_MAX_CHARS),
					callId: draft.callId,
					isError: false,
					output: "",
					status: "pending",
					toolName: draft.toolName,
				});
			}
			for (const tool of activeTools) {
				const ownerIdx = this.#toolOwnerRound.get(tool.callId) ?? currentRoundIdx;
				const owner = this.#rounds[ownerIdx] ?? current;
				const existing = owner.toolCalls.find((item) => item.callId === tool.callId);
				this.#upsertOwnedTool(currentRoundIdx, {
					argumentsText: clipText(
						tool.argumentsText ?? existing?.argumentsText ?? "",
						TOOL_ARGUMENTS_MAX_CHARS,
					),
					callId: tool.callId,
					isError: tool.isError === true || existing?.isError === true,
					output: clipText(tool.output ?? "", TOOL_OUTPUT_MAX_CHARS),
					status: tool.status,
					toolName: tool.toolName,
				});
			}
			if (current.toolCalls.length > 0) current.stopReason = "toolUse";
		}
		if (snapshot.settled) {
			this.#closeCurrentRound(snapshot.failure, now);
		}
		this.#turns = snapshot.turns;
		return this.rounds(snapshot.settled && snapshot.failure !== undefined);
	}

	rounds(keepFinalText = false): RunRound[] {
		return normalizeAndDedupeRunRounds(
			this.#rounds.map((round, index) => {
				const isLast = index === this.#rounds.length - 1;
				const keepText =
					round.intermediateText.length > 0 &&
					(round.toolCalls.length > 0 || (keepFinalText && isLast));
				return {
					...(round.durationMs === undefined ? {} : { durationMs: round.durationMs }),
					...(round.failure === undefined ? {} : { failure: round.failure }),
					...(keepText ? { intermediateText: round.intermediateText } : {}),
					...(round.model === undefined ? {} : { model: round.model }),
					roundIndex: round.roundIndex,
					...(round.stopReason === undefined ? {} : { stopReason: round.stopReason }),
					...(round.thinking.length === 0 ? {} : { thinking: round.thinking }),
					toolCalls: round.toolCalls.map((tool) => ({ ...tool })),
				};
			}),
		);
	}

	#openRound(snapshot: LiveRunSnapshot, now: number): void {
		const startedAtMs = Math.max(
			0,
			Math.min(snapshot.generationStartedAtMs ?? snapshot.startedAtMs, now),
		);
		this.#rounds.push({
			durationMs: undefined,
			failure: undefined,
			intermediateText: "",
			model:
				snapshot.model === undefined
					? undefined
					: { modelId: snapshot.model.modelId, providerId: snapshot.model.providerId },
			roundIndex: this.#rounds.length,
			startedAtMs,
			stopReason: undefined,
			thinking: "",
			toolCalls: [],
		});
	}

	#closeCurrentRound(failure: string | undefined, now: number): void {
		const current = this.#rounds.at(-1);
		if (current === undefined) return;
		current.durationMs = Math.max(0, Math.floor(now - current.startedAtMs));
		if (failure !== undefined) current.failure = clipText(failure, FAILURE_MAX_CHARS);
		current.toolCalls = current.toolCalls.map((tool) =>
			tool.status === "done" ? tool : { ...tool, status: "done" },
		);
		current.stopReason =
			failure !== undefined ? "error" : current.toolCalls.length > 0 ? "toolUse" : "stop";
	}

	#syncStructuredRounds(incoming: readonly RunRound[], now: number): void {
		const deduped = normalizeAndDedupeRunRounds(incoming);
		this.#rounds.length = 0;
		this.#toolOwnerRound.clear();
		for (const [index, round] of deduped.entries()) {
			const toolCalls = round.toolCalls.map((tool) => {
				if (tool.callId) this.#toolOwnerRound.set(tool.callId, index);
				return {
					...tool,
					argumentsText: clipText(tool.argumentsText, TOOL_ARGUMENTS_MAX_CHARS),
					output: clipText(tool.output, TOOL_OUTPUT_MAX_CHARS),
				};
			});
			this.#rounds.push({
				durationMs: round.durationMs,
				failure:
					round.failure === undefined ? undefined : clipText(round.failure, FAILURE_MAX_CHARS),
				intermediateText: round.intermediateText ?? "",
				model: round.model,
				roundIndex: index,
				startedAtMs: now,
				stopReason: round.stopReason,
				thinking: round.thinking ?? "",
				toolCalls,
			});
		}
	}

	#upsertOwnedTool(currentRoundIdx: number, call: RunToolCall): void {
		const ownerIdx = call.callId
			? (this.#toolOwnerRound.get(call.callId) ?? currentRoundIdx)
			: currentRoundIdx;
		if (call.callId && !this.#toolOwnerRound.has(call.callId)) {
			this.#toolOwnerRound.set(call.callId, ownerIdx);
		}
		const target = this.#rounds[ownerIdx];
		if (target === undefined) return;
		const index = target.toolCalls.findIndex((tool) => tool.callId === call.callId);
		if (index === -1) target.toolCalls.push(call);
		else target.toolCalls[index] = call;
	}
}
