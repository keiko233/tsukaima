import {
	createInitialGoalPipelineState,
	type GoalCheckpoint,
	type GoalCreateInput,
	type GoalRecord,
} from "@tsukaima/contracts";

/**
 * Validates `pipeline` spec presence relative to `adapterKind` and builds the initial
 * checkpoint for a deterministic `pipeline` Goal.
 */
export function resolveInitialPipelineCheckpoint(
	input: Pick<GoalCreateInput, "adapterKind" | "pipeline">,
): { readonly error?: string | undefined; readonly checkpoint?: GoalCheckpoint | undefined } {
	if (input.adapterKind === "pipeline") {
		if (input.pipeline === undefined) {
			return { error: 'Goal adapter "pipeline" requires a pipeline specification' };
		}
		return {
			checkpoint: {
				pipeline: {
					spec: input.pipeline,
					state: createInitialGoalPipelineState(input.pipeline),
				},
				sideEffectPending: false,
			},
		};
	}
	if (input.pipeline !== undefined) {
		return {
			error: `Pipeline specification is only valid for adapterKind "pipeline" (got "${input.adapterKind}")`,
		};
	}
	return {};
}

export function isPipelineAwaitingApproval(goal: GoalRecord): boolean {
	return (
		goal.status === "needs_attention" &&
		goal.adapterKind === "pipeline" &&
		goal.checkpoint.pipeline?.state.status === "waiting_approval"
	);
}
