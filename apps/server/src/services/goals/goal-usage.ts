import type { GoalUsage } from "@tsukaima/contracts";
import type { GoalStepOutcome } from "./goal-adapter.ts";

export interface AdvanceGoalUsageInput {
	readonly outcome: GoalStepOutcome;
	readonly previousFrameHash?: string | undefined;
	readonly toolCalls?: number | undefined;
	readonly usage: GoalUsage;
	readonly wallTimeMs: number;
}

export function advanceGoalUsage(input: AdvanceGoalUsageInput): GoalUsage {
	const { outcome, previousFrameHash, usage } = input;
	const stagnantObservations =
		"stagnantObservations" in outcome && outcome.stagnantObservations !== undefined
			? outcome.stagnantObservations
			: "checkpoint" in outcome &&
				  outcome.checkpoint?.lastFrameHash !== undefined &&
				  outcome.checkpoint.lastFrameHash === previousFrameHash
				? usage.stagnantObservations + 1
				: 0;
	return {
		...usage,
		actions: usage.actions + (outcome.actionsDelta ?? 0),
		consecutiveFailures: 0,
		estimatedCostUsd:
			usage.estimatedCostUsd +
			("costDeltaUsd" in outcome && outcome.costDeltaUsd !== undefined ? outcome.costDeltaUsd : 0),
		fastPathSteps: usage.fastPathSteps + (outcome.fastPathStepsDelta ?? 0),
		fastPathTurns: usage.fastPathTurns + (outcome.fastPathTurnsDelta ?? 0),
		modelTurns: usage.modelTurns + (outcome.modelTurnUsed === false ? 0 : 1),
		stagnantObservations,
		toolCalls: usage.toolCalls + (input.toolCalls ?? 0),
		wallTimeMs: usage.wallTimeMs + input.wallTimeMs,
	};
}
