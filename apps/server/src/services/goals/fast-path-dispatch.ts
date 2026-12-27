import type {
	ActionChunk,
	ActionChunkResult,
	FastPathExitReason,
	GoalCheckpoint,
	SubGoalSpec,
} from "@tsukaima/contracts";
import type { ActionAgeGate } from "../realtime/action-age-gate.ts";
import {
	buildActuatorStepRequestFromObservation,
	FastActuatorLane,
	type FastActuatorLaneOutcome,
} from "./fast-actuator-lane.ts";
import type { FastDecisionClient } from "./fast-decision-client.ts";
import type { FastPathDeviceGoalPort, FastPathObservation } from "./fast-path-port-wiring.ts";
import type { FastPathRiskGateInput } from "./fast-path-risk-gate.ts";
import type { GoalStepTraceInput } from "./goal-step-trace.ts";
import { resolveFocusedAppId } from "./som-prompt-builder.ts";

export type FastPathTraceInput = Omit<
	GoalStepTraceInput,
	"modelId" | "modelRole" | "modelSource" | "providerId" | "source"
>;

export async function dispatchFencedActionChunk(input: {
	readonly base: GoalCheckpoint;
	readonly chunk: ActionChunk;
	readonly digest: string;
	readonly now: () => number;
	readonly persistCheckpoint?: ((checkpoint: GoalCheckpoint) => boolean) | undefined;
	readonly port: FastPathDeviceGoalPort;
	readonly refSeq: number;
	readonly signal: AbortSignal;
	readonly targetId: string;
}): Promise<{
	readonly checkpoint: GoalCheckpoint;
	readonly fenceRejected?: boolean;
	readonly result?: ActionChunkResult;
}> {
	const pre: GoalCheckpoint = {
		...input.base,
		inFlightAction: {
			lastActionDigest: input.digest,
			lastActionOutcome: "unknown_inflight",
			lastDispatchedSeq: input.refSeq,
			settled: false,
		},
		sideEffectPending: true,
		updatedAt: new Date(input.now()).toISOString(),
	};
	if (input.persistCheckpoint !== undefined && !input.persistCheckpoint(pre)) {
		return { checkpoint: pre, fenceRejected: true };
	}
	const result = await input.port.dispatchActionChunk(input.targetId, input.chunk, input.signal);
	const post: GoalCheckpoint = {
		...pre,
		inFlightAction: {
			lastActionDigest: input.digest,
			lastActionOutcome: result.ok ? "confirmed_settled" : "aborted_pre_inject",
			lastDispatchedSeq: result.settledFrameSeq ?? input.refSeq,
			settled: true,
		},
		sideEffectPending: false,
		updatedAt: new Date(input.now()).toISOString(),
	};
	input.persistCheckpoint?.(post);
	return { checkpoint: post, result };
}

export type ActuatorBranchResolution =
	| {
			readonly inputTokens: number;
			readonly kind: "exit";
			readonly latencyMs: number;
			readonly outputTokens: number;
			readonly reason: FastPathExitReason;
			readonly detail?: string | undefined;
			readonly escalated: boolean;
			readonly trace: FastPathTraceInput;
	  }
	| {
			readonly chunk: ActionChunk;
			readonly digest: string;
			readonly inputTokens: number;
			readonly kind: "act";
			readonly latencyMs: number;
			readonly outputTokens: number;
			readonly riskInput: FastPathRiskGateInput;
			readonly trace: FastPathTraceInput;
	  };

export async function runFastPathActuatorBranch(input: {
	readonly actionAgeGate?: ActionAgeGate | undefined;
	readonly decisionClient: FastDecisionClient;
	readonly maxActionAgeMs: number;
	readonly nowMono: () => number;
	readonly obs: FastPathObservation;
	readonly obsCapturedMonoMs: number;
	readonly recentStepDigests: readonly string[];
	readonly signal: AbortSignal;
	readonly spec: SubGoalSpec;
}): Promise<ActuatorBranchResolution> {
	const decideStep = input.decisionClient.decideActuatorStep!;
	const lane = new FastActuatorLane({
		ageGate: input.actionAgeGate,
		decideActuatorStep: (req, opts) => decideStep.call(input.decisionClient, req, opts),
		maxActionAgeMs: input.maxActionAgeMs,
		nowMono: input.nowMono,
	});
	const { frameBytes } = buildActuatorStepRequestFromObservation({
		observation: input.obs,
		recentStepDigests: input.recentStepDigests,
		spec: input.spec,
	});
	const act: FastActuatorLaneOutcome = await lane.decideAndCompile({
		obsCapturedMonoMs: input.obsCapturedMonoMs,
		observation: input.obs,
		recentStepDigests: input.recentStepDigests,
		signal: input.signal,
		spec: input.spec,
	});
	const trace: FastPathTraceInput = {
		...(act.kind === "stale_age"
			? { errorCode: "stale_action_age", exitReason: "LOW_CONFIDENCE_ESCALATE" as const }
			: {}),
		durationMs: Math.max(0, Math.round(act.latencyMs)),
		inputTokens: act.inputTokens,
		kind: "decision",
		ok: act.kind !== "stale_age",
		...(act.outputTokens === undefined ? {} : { outputTokens: act.outputTokens }),
		summary: `Actuator ${act.verdict.op} (conf ${Math.round(act.verdict.conf * 100)}%, kind=${act.kind})`,
	};
	const base = {
		inputTokens: act.inputTokens,
		latencyMs: act.latencyMs,
		outputTokens: act.outputTokens ?? 0,
		trace,
	};

	switch (act.kind) {
		case "stale_age":
			return {
				...base,
				detail: `stale_action_age:${Math.round(act.ageMs)}ms`,
				escalated: true,
				kind: "exit",
				reason: "LOW_CONFIDENCE_ESCALATE",
			};
		case "done":
			return { ...base, escalated: false, kind: "exit", reason: "SUBGOAL_COMPLETED" };
		case "stuck":
			return { ...base, escalated: true, kind: "exit", reason: "MODAL_OR_STUCK_DETECTED" };
		case "escalate":
			return {
				...base,
				detail: act.reason,
				escalated: true,
				kind: "exit",
				reason: "LOW_CONFIDENCE_ESCALATE",
			};
		case "chunk": {
			const focusedAppId = resolveFocusedAppId(input.obs);
			return {
				...base,
				chunk: act.chunk,
				digest: act.digest,
				kind: "act",
				riskInput: {
					actionDescription: act.actionDescription,
					chosenOptionId: act.chosenOptionId,
					decisionClient: input.decisionClient,
					...(focusedAppId === undefined ? {} : { focusedAppId }),
					frameBytes,
					frameSeq: input.obs.frameSeq,
					imageMime: input.obs.imageMime ?? "image/jpeg",
					isEnterAction: act.isEnterAction,
					screenRiskProb: act.verdict.risk,
					signal: input.signal,
					spec: input.spec,
				},
			};
		}
	}
}
