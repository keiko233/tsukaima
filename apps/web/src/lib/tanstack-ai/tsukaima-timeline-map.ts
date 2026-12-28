import type { UIMessage } from "@tanstack/ai/client";
import type { ViewPart } from "@tanstack/ai-harness/view";
import {
	computeRunStepCount,
	type MessageSummary,
	type RunSegmentSummary,
} from "@tsukaima/contracts";
import { buildConversationTimeline, isRunningSegmentSuperseded } from "../conversation-timeline";
import type { HarnessLiveTurn } from "../use-harness-session";
import {
	deliveredTextsFor,
	mapHarnessLiveTurn,
	mapMessageSummary,
	mapSegment,
} from "./tsukaima-messages";

function segmentGroupKey(
	runId: string | null,
	segmentIndex: number | null,
	singleSegmentRuns: ReadonlySet<string>,
): string | null {
	if (runId === null) return null;
	if (segmentIndex !== null) return `${runId}::${segmentIndex}`;
	if (singleSegmentRuns.has(runId)) return `${runId}::0`;
	return null;
}

function slicePartsAfterPriorTools(parts: readonly ViewPart[], skipTools: number): ViewPart[] {
	if (skipTools <= 0) return [...parts];
	let seen = 0;
	let cutAfter = -1;
	for (let index = 0; index < parts.length; index += 1) {
		if (parts[index]?.type === "tool-call") {
			seen += 1;
			if (seen >= skipTools) {
				cutAfter = index;
				break;
			}
		}
	}
	return cutAfter < 0 ? [...parts] : parts.slice(cutAfter + 1);
}

export function overlayTurnForSegment(
	turn: HarnessLiveTurn,
	segment: RunSegmentSummary,
	allSegments: readonly RunSegmentSummary[],
): HarnessLiveTurn {
	const segmentStartedAtMs = Date.parse(segment.startedAt);
	const effectiveStartedAtMs =
		Number.isFinite(segmentStartedAtMs) &&
		(segment.segmentIndex > 0 || segmentStartedAtMs < turn.startedAtMs)
			? segmentStartedAtMs
			: turn.startedAtMs;
	let priorTools = 0;
	if (segment.segmentIndex > 0) {
		for (const other of allSegments) {
			if (
				other.runId === segment.runId &&
				other.segmentIndex < segment.segmentIndex &&
				other.status !== "running"
			) {
				priorTools += other.stepCount ?? computeRunStepCount(other.rounds);
			}
		}
	}
	const parts = priorTools > 0 ? slicePartsAfterPriorTools(turn.parts, priorTools) : turn.parts;
	if (effectiveStartedAtMs === turn.startedAtMs && parts === turn.parts) return turn;
	return { ...turn, parts, startedAtMs: effectiveStartedAtMs };
}

/**
 * Align a live Harness turn with the active non-superseded running segment (if one exists) so
 * both the standalone phase snapshot and the mapped timeline agree on `startedAtMs` and parts.
 */
export function resolveLiveTurnForTimeline(
	turn: HarnessLiveTurn,
	messages: readonly MessageSummary[],
	runSegments: readonly RunSegmentSummary[],
): HarnessLiveTurn {
	const liveSegment = runSegments.findLast(
		(segment) =>
			segment.status === "running" && !isRunningSegmentSuperseded(segment, messages, runSegments),
	);
	return liveSegment === undefined ? turn : overlayTurnForSegment(turn, liveSegment, runSegments);
}

/**
 * Build the canonical ordered transcript. Ordering, segment attachment, and live overlay all
 * come from `buildConversationTimeline`, so a steer message stays strictly between the frozen
 * segment and its continuation. For a multi-message reply belonging to one run segment, the
 * ledger is hoisted onto the first assistant message of that reply (P-CH-11).
 */
export function mapTimeline(input: {
	readonly messages: readonly MessageSummary[];
	readonly runSegments: readonly RunSegmentSummary[];
	readonly liveTurn?: HarnessLiveTurn | undefined;
	readonly deliveredTexts?: readonly string[] | undefined;
}): UIMessage[] {
	const delivered = input.deliveredTexts ?? deliveredTextsFor(input.messages, input.liveTurn);
	const timeline = buildConversationTimeline({
		liveTurn: input.liveTurn,
		messages: input.messages,
		runSegments: input.runSegments,
	});
	const deliveredByRun = new Map<string, string[]>();
	for (const message of input.messages) {
		if (message.direction !== "outbound" || message.runId === null) continue;
		const trimmed = message.contentText.trim();
		if (trimmed.length === 0) continue;
		const list = deliveredByRun.get(message.runId) ?? [];
		list.push(trimmed);
		deliveredByRun.set(message.runId, list);
	}

	const segmentCountByRun = new Map<string, number>();
	for (const segment of input.runSegments) {
		segmentCountByRun.set(segment.runId, (segmentCountByRun.get(segment.runId) ?? 0) + 1);
	}
	const singleSegmentRuns = new Set<string>();
	for (const [runId, count] of segmentCountByRun) {
		if (count === 1) singleSegmentRuns.add(runId);
	}

	// Map each (runId, segmentIndex) to the first assistant message index in the timeline.
	const firstAssistantIndexByGroup = new Map<string, number>();
	timeline.forEach((item, index) => {
		if (item.kind !== "message" || item.message.senderKind !== "assistant") return;
		const key = segmentGroupKey(item.message.runId, item.message.segmentIndex, singleSegmentRuns);
		if (key !== null && !firstAssistantIndexByGroup.has(key)) {
			firstAssistantIndexByGroup.set(key, index);
		}
	});

	// Hoist attached segments (and standalone completed segments) onto the first assistant bubble.
	const hoistedByIndex = new Map<number, RunSegmentSummary>();
	const suppressedIndices = new Set<number>();
	timeline.forEach((item, index) => {
		if (item.kind === "message" && item.segment !== undefined) {
			const key = segmentGroupKey(item.segment.runId, item.segment.segmentIndex, singleSegmentRuns);
			const targetIndex = key === null ? undefined : firstAssistantIndexByGroup.get(key);
			if (targetIndex !== undefined && targetIndex < index && !hoistedByIndex.has(targetIndex)) {
				hoistedByIndex.set(targetIndex, item.segment);
				suppressedIndices.add(index);
			}
			return;
		}
		if (
			item.kind === "segment" &&
			item.liveTurn === undefined &&
			item.segment.status === "completed"
		) {
			const key = segmentGroupKey(item.segment.runId, item.segment.segmentIndex, singleSegmentRuns);
			const targetIndex = key === null ? undefined : firstAssistantIndexByGroup.get(key);
			if (targetIndex !== undefined && !hoistedByIndex.has(targetIndex)) {
				hoistedByIndex.set(targetIndex, item.segment);
				suppressedIndices.add(index);
			}
		}
	});

	const mapped: UIMessage[] = [];
	timeline.forEach((item, index) => {
		switch (item.kind) {
			case "message": {
				const segment =
					hoistedByIndex.get(index) ?? (suppressedIndices.has(index) ? undefined : item.segment);
				const runDelivered = segment !== undefined ? deliveredByRun.get(segment.runId) : undefined;
				mapped.push(mapMessageSummary(item.message, segment, runDelivered));
				break;
			}
			case "segment":
				if (suppressedIndices.has(index)) break;
				mapped.push(
					item.liveTurn === undefined
						? mapSegment(item.segment, deliveredByRun.get(item.segment.runId))
						: mapHarnessLiveTurn(
								overlayTurnForSegment(item.liveTurn, item.segment, input.runSegments),
								delivered,
							),
				);
				break;
			case "live-run":
				mapped.push(mapHarnessLiveTurn(item.turn, delivered));
				break;
		}
	});
	return mapped;
}
