/**
 * Literature Basis:
 * - Who&When (Zhang et al., ICML 2025, arXiv:2505.00212): Automated LLM failure attribution
 *   reaches only 53.5% agent ("WHO") and 14.2% decisive-step ("WHEN") accuracy across 127 MAS.
 *   Therefore CI gates must rely on deterministic step assertions while logging structured
 *   trajectories that separate infrastructure faults from agent actions.
 * - MAST: Why Do Multi-Agent LLM Systems Fail? (Cemri et al., UC Berkeley, arXiv:2503.13657):
 *   14-mode taxonomy across 3 categories (System Design, Inter-Agent Misalignment, Task
 *   Verification; inter-annotator kappa = 0.88) for structured offline failure triage.
 */

export const MAST_FAILURE_MODES = [
	"FM-1.1_disobey_task_spec",
	"FM-1.2_disobey_role_spec",
	"FM-1.3_step_repetition",
	"FM-1.4_loss_of_history",
	"FM-1.5_unaware_of_termination",
	"FM-2.1_conversation_reset",
	"FM-2.2_fail_to_ask_clarification",
	"FM-2.3_task_derailment",
	"FM-2.4_information_withholding",
	"FM-2.5_ignored_other_agent",
	"FM-2.6_reasoning_action_mismatch",
	"FM-3.1_premature_termination",
	"FM-3.2_no_or_incomplete_verification",
	"FM-3.3_incorrect_verification",
] as const;

export type MastFailureMode = (typeof MAST_FAILURE_MODES)[number];

export type TrajectoryEventKind = "agent_action" | "infra_fault" | "tool_call" | "verification";

export interface TrajectoryStepRecord {
	readonly actor: string;
	readonly detail: string;
	readonly errorCode?: string | undefined;
	readonly kind: TrajectoryEventKind;
	readonly ok: boolean;
	readonly stateHash?: string | undefined;
	readonly stepIndex: number;
	readonly timestampMs: number;
}

export interface DeterministicStepAssertion {
	readonly check: (steps: readonly TrajectoryStepRecord[]) => boolean;
	readonly failureMode: MastFailureMode;
	readonly name: string;
}

export interface TrajectoryAttributionReport {
	readonly decisiveStepIndex: number | null;
	readonly failedAssertions: readonly {
		readonly failureMode: MastFailureMode;
		readonly name: string;
	}[];
	readonly infraFaultCount: number;
	readonly infraFaultStepIndices: readonly number[];
	readonly responsibleActor: string | null;
}

/**
 * Append-only trajectory recorder separating infrastructure faults (rate-limit, timeout, provider
 * filter) from agent actions so offline triage never misattributes infra errors to plugins.
 */
export class TrajectoryRecorder {
	private readonly steps: TrajectoryStepRecord[] = [];

	record(entry: Omit<TrajectoryStepRecord, "stepIndex">): TrajectoryStepRecord {
		const step: TrajectoryStepRecord = {
			...entry,
			stepIndex: this.steps.length,
		};
		this.steps.push(step);
		return step;
	}

	snapshot(): readonly TrajectoryStepRecord[] {
		return this.steps;
	}

	/**
	 * Runs deterministic CI assertions and identifies the earliest non-infra failure step (`WHEN`)
	 * and actor (`WHO`) without relying on noisy LLM-only step attribution.
	 */
	evaluate(assertions: readonly DeterministicStepAssertion[]): TrajectoryAttributionReport {
		const infraFaultStepIndices: number[] = [];
		let decisiveStepIndex: number | null = null;
		let responsibleActor: string | null = null;

		for (const step of this.steps) {
			if (step.kind === "infra_fault") {
				infraFaultStepIndices.push(step.stepIndex);
				continue;
			}
			if (!step.ok && decisiveStepIndex === null) {
				decisiveStepIndex = step.stepIndex;
				responsibleActor = step.actor;
			}
		}

		const failedAssertions: { readonly failureMode: MastFailureMode; readonly name: string }[] = [];
		for (const assertion of assertions) {
			if (!assertion.check(this.steps)) {
				failedAssertions.push({
					failureMode: assertion.failureMode,
					name: assertion.name,
				});
			}
		}

		return {
			decisiveStepIndex,
			failedAssertions,
			infraFaultCount: infraFaultStepIndices.length,
			infraFaultStepIndices,
			responsibleActor,
		};
	}
}
