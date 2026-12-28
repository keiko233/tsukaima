import { and, eq, ne } from "drizzle-orm";
import type { RunRound, RunSegmentStatus, RunSegmentTriggerKind } from "@tsukaima/contracts";
import { conversationRunSegments, conversationRuns, type TsukaimaDatabase } from "@tsukaima/db";
import { durationMs, statusOf, type SegmentRow } from "./conversation-runs-helpers.ts";

export type RunRow = typeof conversationRuns.$inferSelect;

/** Timeline anchor of one segment, as a live run and a message row both reference it. */
export interface ConversationRunAnchor {
	readonly durableRunKey?: string | null | undefined;
	readonly runId: string;
	readonly segmentId: string;
	readonly segmentIndex: number;
	readonly seq: number;
	readonly triggerKind: RunSegmentTriggerKind;
	readonly status: RunSegmentStatus;
}

export interface ConversationRunServiceOptions {
	readonly database: () => TsukaimaDatabase | undefined;
	readonly now?: () => number;
}

export interface StartConversationRunInput {
	readonly conversationId: string;
	readonly durableRunKey?: string | undefined;
	readonly runId?: string | undefined;
	readonly triggerKind?: RunSegmentTriggerKind;
	readonly triggerMessageId?: string | null | undefined;
}

export interface StartedConversationRun {
	readonly anchor: ConversationRunAnchor;
	readonly run: RunRow;
	readonly segment: SegmentRow;
}

export interface CloseSegmentForSteerInput {
	readonly conversationId: string;
	readonly currentRounds?: readonly RunRound[] | undefined;
	readonly runId?: string | undefined;
}

export interface OpenSegmentInput {
	readonly conversationId: string;
	readonly runId: string;
	readonly triggerKind: RunSegmentTriggerKind;
	readonly triggerMessageId?: string | null | undefined;
	/** Preallocated timeline position; the allocator is used when omitted. */
	readonly seq?: number | undefined;
}

export interface CloseSegmentForOutboundInput {
	readonly conversationId: string;
	readonly currentRounds?: readonly RunRound[] | undefined;
	readonly finalMessageId: string;
}

export interface SplitSegmentForSteerInput {
	readonly conversationId: string;
	readonly currentRounds?: readonly RunRound[] | undefined;
	readonly runId?: string | undefined;
	/**
	 * Persist the steer user message at the allocated `seq`, returning its domain message id.
	 * The allocator places it strictly after the closed segment and before the next one.
	 */
	readonly persistTrigger: (input: {
		readonly seq: number;
		readonly runId: string;
		readonly segmentIndex: number;
	}) => Promise<string> | string;
}

export interface SettleConversationRunInput {
	readonly conversationId: string;
	readonly runId?: string | undefined;
	readonly segmentId?: string | undefined;
	readonly status: Exclude<RunSegmentStatus, "running" | "steered">;
	readonly finalMessageId?: string | null | undefined;
	readonly failureDetail?: string | null | undefined;
	readonly rounds?: readonly RunRound[] | undefined;
}

export interface CommittedSegmentExclusion {
	readonly callIds: Set<string>;
	readonly zeroToolSignatures: string[];
}

export function toAnchor(
	segment: SegmentRow,
	durableRunKey?: string | null | undefined,
): ConversationRunAnchor {
	return {
		...(durableRunKey === undefined ? {} : { durableRunKey }),
		runId: segment.runId,
		segmentId: segment.id,
		segmentIndex: segment.segmentIndex,
		seq: segment.seq,
		triggerKind: segment.triggerKind,
		status: statusOf(segment.status),
	};
}

export function anchorMatchesRunKey(
	anchor: { readonly durableRunKey?: string | null | undefined; readonly runId: string },
	snapshotRunId: string | undefined,
): boolean {
	if (snapshotRunId === undefined) return true;
	return anchor.runId === snapshotRunId || anchor.durableRunKey === snapshotRunId;
}

function zeroToolRoundSignature(round: RunRound): string {
	return `${round.thinking?.trim() ?? ""}\0${round.intermediateText?.trim() ?? ""}\0${round.stopReason ?? ""}`;
}

export function recordCommittedSegmentRounds(
	target: CommittedSegmentExclusion,
	rounds: readonly RunRound[],
): void {
	for (const round of rounds) {
		let hadCallId = false;
		for (const tool of round.toolCalls) {
			const callId = tool.callId?.trim();
			if (callId !== undefined && callId.length > 0) {
				target.callIds.add(callId);
				hadCallId = true;
			}
		}
		if (round.toolCalls.length === 0 || !hadCallId) {
			const sig = zeroToolRoundSignature(round);
			if (sig !== "\0\0") target.zeroToolSignatures.push(sig);
		}
	}
}

/**
 * Strip rounds and tool calls that were already committed to earlier closed segments of the same
 * run (for example, before a mid-turn outbound media/message split).
 */
export function filterRoundsAfterCommittedSegments(
	rounds: readonly RunRound[],
	excluded: CommittedSegmentExclusion | undefined,
): RunRound[] {
	if (
		excluded === undefined ||
		(excluded.callIds.size === 0 && excluded.zeroToolSignatures.length === 0)
	) {
		return [...rounds];
	}
	const remainingZeroTool = [...excluded.zeroToolSignatures];
	const filtered: RunRound[] = [];
	for (const round of rounds) {
		if (round.toolCalls.length > 0) {
			const remainingTools = round.toolCalls.filter((tool) => {
				const callId = tool.callId?.trim();
				return callId === undefined || callId.length === 0 || !excluded.callIds.has(callId);
			});
			// Every tool in this round already belonged to an earlier closed segment.
			if (remainingTools.length === 0) continue;
			filtered.push({
				...round,
				roundIndex: filtered.length,
				toolCalls: remainingTools,
			});
			continue;
		}
		const sig = zeroToolRoundSignature(round);
		const matchIdx = sig === "\0\0" ? -1 : remainingZeroTool.indexOf(sig);
		if (matchIdx !== -1) {
			remainingZeroTool.splice(matchIdx, 1);
			continue;
		}
		filtered.push({
			...round,
			roundIndex: filtered.length,
		});
	}
	return filtered;
}

export async function closeStaleRunningForConversation(
	database: TsukaimaDatabase,
	conversationId: string,
	endedAt: string,
): Promise<void> {
	const [staleSegments, staleRuns] = await Promise.all([
		database
			.select({ id: conversationRunSegments.id, startedAt: conversationRunSegments.startedAt })
			.from(conversationRunSegments)
			.where(
				and(
					eq(conversationRunSegments.conversationId, conversationId),
					eq(conversationRunSegments.status, "running"),
				),
			),
		database
			.select({ id: conversationRuns.id, startedAt: conversationRuns.startedAt })
			.from(conversationRuns)
			.where(
				and(
					eq(conversationRuns.conversationId, conversationId),
					eq(conversationRuns.status, "running"),
				),
			),
	]);
	for (const seg of staleSegments) {
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(seg.startedAt, endedAt),
				endedAt,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, seg.id));
	}
	for (const run of staleRuns) {
		await database
			.update(conversationRuns)
			.set({
				durationMs: durationMs(run.startedAt, endedAt),
				endedAt,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRuns.id, run.id));
	}
}

export async function closeOtherRunningSegmentsForRun(
	database: TsukaimaDatabase,
	runId: string,
	excludeSegmentId: string,
	endedAt: string,
): Promise<void> {
	const leftover = await database
		.select({ id: conversationRunSegments.id, startedAt: conversationRunSegments.startedAt })
		.from(conversationRunSegments)
		.where(
			and(
				eq(conversationRunSegments.runId, runId),
				eq(conversationRunSegments.status, "running"),
				ne(conversationRunSegments.id, excludeSegmentId),
			),
		);
	for (const seg of leftover) {
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(seg.startedAt, endedAt),
				endedAt,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, seg.id));
	}
}

export async function reconcileOrphanedRunningRunsInDb(
	database: TsukaimaDatabase,
	activeConversationIds: ReadonlySet<string>,
	endedAt: string,
): Promise<number> {
	const [runningSegments, runningRuns] = await Promise.all([
		database
			.select({
				conversationId: conversationRunSegments.conversationId,
				id: conversationRunSegments.id,
				startedAt: conversationRunSegments.startedAt,
			})
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.status, "running")),
		database
			.select({
				conversationId: conversationRuns.conversationId,
				id: conversationRuns.id,
				startedAt: conversationRuns.startedAt,
			})
			.from(conversationRuns)
			.where(eq(conversationRuns.status, "running")),
	]);
	let closed = 0;
	for (const seg of runningSegments) {
		if (activeConversationIds.has(seg.conversationId)) continue;
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(seg.startedAt, endedAt),
				endedAt,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, seg.id));
		closed += 1;
	}
	for (const run of runningRuns) {
		if (activeConversationIds.has(run.conversationId)) continue;
		await database
			.update(conversationRuns)
			.set({
				durationMs: durationMs(run.startedAt, endedAt),
				endedAt,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRuns.id, run.id));
		closed += 1;
	}
	return closed;
}
