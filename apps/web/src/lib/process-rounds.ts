import type { RunRound } from "@tsukaima/contracts";

import type { ToolCallState } from "@tanstack/ai";

export type ProcessToolStatus =
	| ToolCallState
	| "done"
	| "running"
	| "pending"
	| "interrupted"
	| "complete"
	| "error";

export interface ProcessTool {
	argumentsText: string;
	id: string;
	isError: boolean;
	name: string;
	output: string;
	state: ProcessToolStatus;
}

export interface ProcessRound {
	active: boolean;
	durationMs?: number;
	failure?: string;
	model?: RunRound["model"];
	roundIndex: number;
	stopReason?: RunRound["stopReason"];
	texts: string[];
	thinking: string;
	tools: ProcessTool[];
}

/**
 * Convert durable `RunRound[]` into `ProcessRound[]` for `ProcessDisclosure`, filtering out
 * `intermediateText` entries that were already delivered as standalone transcript bubbles.
 */
export function runRoundsToProcessRounds(
	rounds: readonly RunRound[],
	deliveredTexts?: ReadonlySet<string>,
): ProcessRound[] {
	return rounds.map((round) => {
		const trimmedText = round.intermediateText?.trim() ?? "";
		const hideDelivered =
			trimmedText.length > 0 && deliveredTexts !== undefined && deliveredTexts.has(trimmedText);
		return {
			active: false,
			...(round.durationMs === undefined ? {} : { durationMs: round.durationMs }),
			...(round.failure === undefined ? {} : { failure: round.failure }),
			...(round.model === undefined ? {} : { model: round.model }),
			roundIndex: round.roundIndex,
			...(round.stopReason === undefined ? {} : { stopReason: round.stopReason }),
			texts:
				round.intermediateText !== undefined && trimmedText.length > 0 && !hideDelivered
					? [round.intermediateText]
					: [],
			thinking: round.thinking ?? "",
			tools: round.toolCalls.map((call, index) => ({
				argumentsText: call.argumentsText ?? "",
				id: call.callId ?? `tool-${round.roundIndex}-${index}`,
				isError: call.isError === true,
				name: call.toolName,
				output: call.output ?? "",
				state: call.isError === true ? "error" : "complete",
			})),
		};
	});
}
