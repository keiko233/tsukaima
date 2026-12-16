import type { RunRound } from "./api/messages.ts";

export interface ComputeRunStepCountOptions {
	/**
	 * Additional top-level steps not represented in `rounds` (for example, child subagents
	 * rendered inside the same `ProcessDisclosure` card).
	 */
	readonly extraCount?: number;
}

/**
 * Single source of truth for RunSteps counts across backend segment headers, persisted segment
 * summaries, live-run snapshots, collapsed `LazyProcessDisclosure`, and expanded
 * `ProcessDisclosure`.
 *
 * Counts every tool call across all rounds (plus any optional `extraCount` such as subagents),
 * guaranteeing 100% parity between collapsed and expanded views and excluding text-only answer
 * rounds from inflating the step count.
 */
export function computeRunStepCount(
	rounds: ReadonlyArray<Pick<RunRound, "toolCalls">>,
	options?: ComputeRunStepCountOptions,
): number {
	let total = options?.extraCount ?? 0;
	for (const round of rounds) {
		total += round.toolCalls.length;
	}
	return total;
}
