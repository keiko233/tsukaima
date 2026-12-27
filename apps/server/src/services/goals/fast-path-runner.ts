import {
	FastPathExitReasonSchema,
	SubGoalSpecSchema,
	type ActionChunk,
	type CandidateElement,
	type DecisionVerdict,
	type FastPathExitReason,
	type GoalBudget,
	type GoalCheckpoint,
	type GoalUsage,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import type { ActionAgeGate } from "../realtime/action-age-gate.ts";
import { DEFAULT_MAX_ACTION_AGE_MS } from "./fast-actuator-lane.ts";
import {
	FAST_DECISION_INPUT_USD_PER_TOKEN,
	FastDecisionApiError,
	type FastDecisionClient,
	type FastDecisionModelTarget,
} from "./fast-decision-client.ts";
import {
	FastPathCircuitBreaker,
	type FastPathCircuitBreakerOptions,
} from "./fast-path-circuit-breaker.ts";
import {
	dispatchFencedActionChunk,
	runFastPathActuatorBranch,
	type FastPathTraceInput,
} from "./fast-path-dispatch.ts";
import type { FastPathDeviceGoalPort, FastPathObservation } from "./fast-path-port-wiring.ts";
import { buildRiskVerificationTrace, evaluateFastPathRiskGate } from "./fast-path-risk-gate.ts";
import { fastPathModelTraceFields, type GoalStepTraceInput } from "./goal-step-trace.ts";
import {
	buildActionChunkForOption,
	buildDecisionFastRequest,
	checkFastObservationBlocking,
	computeFastObservationFingerprint,
	computeFocusWindowHash,
	prepareFastPathCandidates,
	resolveFocusedAppId,
} from "./som-prompt-builder.ts";

export {
	buildActionChunkForOption,
	computeFastObservationFingerprint,
	computeFocusWindowHash,
	evaluateFastPathRiskGate,
	FastPathCircuitBreaker,
	type FastPathCircuitBreakerOptions,
};

const DENSE_CANDIDATE_COUNT = 60;

export interface FastPathRunInput {
	readonly baseCheckpoint: GoalCheckpoint;
	readonly budget: GoalBudget;
	readonly currentUsage: GoalUsage;
	readonly durableConversationId?: string | undefined;
	readonly fastCallsUsedInGoal?: number | undefined;
	readonly persistCheckpoint?: ((checkpoint: GoalCheckpoint) => boolean) | undefined;
	readonly port: FastPathDeviceGoalPort;
	readonly signal: AbortSignal;
	readonly spec: SubGoalSpec;
	readonly stepStartedAtMs?: number | undefined;
	readonly targetId: string;
	readonly trace?: ((input: GoalStepTraceInput) => void) | undefined;
}

export interface FastPathRunResult {
	readonly actionsDispatched: number;
	readonly checkpoint: GoalCheckpoint;
	readonly costDeltaUsd: number;
	readonly detail?: string | undefined;
	readonly exitReason: FastPathExitReason;
	readonly fastCallsMade: number;
	readonly stepDigests: readonly string[];
}

export interface FastPathRunnerOptions {
	readonly actionAgeGate?: ActionAgeGate | undefined;
	readonly circuitBreaker?: FastPathCircuitBreaker | undefined;
	readonly decisionClient: FastDecisionClient;
	readonly maxActionAgeMs?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly nowMono?: (() => number) | undefined;
}

export class FastPathRunner {
	readonly circuitBreaker: FastPathCircuitBreaker;
	private readonly actionAgeGate: ActionAgeGate | undefined;
	private readonly decisionClient: FastDecisionClient;
	private readonly maxActionAgeMs: number;
	private readonly now: () => number;
	private readonly nowMono: () => number;

	constructor(options: FastPathRunnerOptions) {
		this.actionAgeGate = options.actionAgeGate;
		this.circuitBreaker =
			options.circuitBreaker ?? new FastPathCircuitBreaker({ now: options.now });
		this.decisionClient = options.decisionClient;
		this.maxActionAgeMs = options.maxActionAgeMs ?? DEFAULT_MAX_ACTION_AGE_MS;
		this.now = options.now ?? Date.now;
		this.nowMono = options.nowMono ?? options.now ?? (() => performance.now());
	}

	async isConfigured(): Promise<boolean> {
		return await this.decisionClient.isConfigured();
	}

	private async resolveDecisionModel(): Promise<FastDecisionModelTarget | undefined> {
		if (this.decisionClient.resolveModel === undefined) return undefined;
		try {
			return await this.decisionClient.resolveModel();
		} catch {
			return undefined;
		}
	}

	async runSubGoal(rawInput: FastPathRunInput): Promise<FastPathRunResult> {
		const spec = SubGoalSpecSchema.parse(rawInput.spec);
		const stepStartedAtMs = rawInput.stepStartedAtMs ?? this.now();
		const fastPathStartedAtMs = this.now();
		const model = await this.resolveDecisionModel();
		let workingCheckpoint: GoalCheckpoint = { ...rawInput.baseCheckpoint };
		let actionsUsed = 0;
		let costDeltaUsd = 0;
		let fastCallsMade = 0;
		let inputTokensTotal = 0;
		let outputTokensTotal = 0;
		const stepDigests: string[] = [];

		const elapsedMs = (): number => Math.max(0, Math.round(this.now() - fastPathStartedAtMs));
		const trace = (input: FastPathTraceInput): void => {
			try {
				rawInput.trace?.({ ...input, ...fastPathModelTraceFields(model), source: "fast_path" });
			} catch {
				// Trace observers must never break device execution.
			}
		};
		const finish = (exitReason: FastPathExitReason, detail?: string): FastPathRunResult => {
			const succeeded = exitReason === "SUBGOAL_COMPLETED";
			trace({
				...(succeeded ? {} : { errorCode: exitReason }),
				durationMs: elapsedMs(),
				exitReason,
				...(inputTokensTotal > 0 ? { inputTokens: inputTokensTotal } : {}),
				kind: succeeded ? "verify" : "escalate",
				ok: succeeded,
				...(outputTokensTotal > 0 ? { outputTokens: outputTokensTotal } : {}),
				summary: `Fast-Path ${exitReason}${detail === undefined ? "" : `: ${detail}`}`,
			});
			return {
				actionsDispatched: actionsUsed,
				checkpoint: workingCheckpoint,
				costDeltaUsd,
				...(detail === undefined ? {} : { detail }),
				exitReason,
				fastCallsMade,
				stepDigests,
			};
		};
		const recordStep = (escalated: boolean, latencyMs: number) =>
			this.circuitBreaker.recordFastStepOutcome({ escalated, latencyMs, policy: spec.policy });
		const handleDecisionError = (error: unknown, startedAtMs: number): FastPathRunResult => {
			if (rawInput.signal.aborted) throw error;
			if (error instanceof FastDecisionApiError) {
				const latencyMs = error.latencyMs || this.now() - startedAtMs;
				trace({
					durationMs: Math.max(0, Math.round(latencyMs)),
					errorCode: error.kind,
					kind: "decision",
					ok: false,
					summary: `Decision failed: ${error.message}`,
				});
				recordStep(true, error.latencyMs || spec.policy.fastApiTimeoutMs);
				return finish(
					error.isTransient ? "API_TIMEOUT_OR_RATE_LIMIT" : "LOW_CONFIDENCE_ESCALATE",
					error.message,
				);
			}
			throw error;
		};
		const dispatchChunk = (chunk: ActionChunk, digest: string, refSeq: number) =>
			dispatchFencedActionChunk({
				base: workingCheckpoint,
				chunk,
				digest,
				now: this.now,
				persistCheckpoint: rawInput.persistCheckpoint,
				port: rawInput.port,
				refSeq,
				signal: rawInput.signal,
				targetId: rawInput.targetId,
			});

		if (!(await this.decisionClient.isConfigured())) {
			return finish("LOW_CONFIDENCE_ESCALATE", "fast_decision_model_unconfigured");
		}
		if (this.circuitBreaker.isOpen()) {
			return finish("CIRCUIT_BREAKER_BYPASS", "fast_path_circuit_breaker_open");
		}
		if (spec.estimatedDynamicSteps < spec.policy.minEstimatedDynamicStepsForFastPath) {
			return finish("LOW_CONFIDENCE_ESCALATE", "below_min_estimated_dynamic_steps");
		}

		const isBudgetExhausted = (): boolean =>
			rawInput.currentUsage.actions + actionsUsed >= rawInput.budget.maxActions ||
			rawInput.currentUsage.wallTimeMs + Math.max(0, this.now() - stepStartedAtMs) >=
				rawInput.budget.maxWallTimeMs ||
			(rawInput.budget.maxCostUsd !== undefined &&
				rawInput.currentUsage.estimatedCostUsd + costDeltaUsd >= rawInput.budget.maxCostUsd);

		if (spec.preflightChunk !== undefined) {
			if (isBudgetExhausted()) return finish("BUDGET_STEPS_EXHAUSTED", "budget_before_preflight");
			const preflightStartedAt = this.now();
			const pre = await dispatchChunk(
				spec.preflightChunk,
				"preflight:chunk",
				spec.preflightChunk.referenceFrameSeq,
			);
			const preflightExit = pre.fenceRejected
				? ("UNKNOWN_INFLIGHT_ESCALATED" as const)
				: pre.result?.ok
					? undefined
					: (pre.result?.abortedReason ?? "CAS_FRAME_DRIFT_ABORT");
			trace({
				...(preflightExit === undefined ? {} : { errorCode: preflightExit }),
				durationMs: Math.max(0, Math.round(this.now() - preflightStartedAt)),
				...(preflightExit === undefined ? {} : { exitReason: preflightExit }),
				kind: "action",
				ok: preflightExit === undefined,
				summary: `Preflight chunk (${spec.preflightChunk.steps.length} steps)`,
			});
			workingCheckpoint = pre.checkpoint;
			if (pre.fenceRejected) {
				return finish("UNKNOWN_INFLIGHT_ESCALATED", "checkpoint_fence_rejected");
			}
			actionsUsed += 1;
			if (!pre.result?.ok) {
				return finish(pre.result?.abortedReason ?? "CAS_FRAME_DRIFT_ABORT", pre.result?.detail);
			}
			stepDigests.push("preflight:chunk");
		}

		const maxAllowedSteps = Math.min(
			spec.policy.maxFastStepsPerSubGoal,
			Math.max(0, spec.policy.maxFastStepsPerGoal - (rawInput.fastCallsUsedInGoal ?? 0)),
			Math.max(0, rawInput.budget.maxActions - rawInput.currentUsage.actions - actionsUsed),
		);

		let lastFingerprint: string | undefined;
		let identicalFrames = 0;

		for (let step = 0; step < maxAllowedSteps; step += 1) {
			if (rawInput.signal.aborted) {
				throw rawInput.signal.reason instanceof Error
					? rawInput.signal.reason
					: new Error(String(rawInput.signal.reason ?? "aborted"));
			}
			if (isBudgetExhausted()) return finish("BUDGET_STEPS_EXHAUSTED", "goal_budget_exhausted");

			let obs: FastPathObservation;
			const observeStartedAt = this.now();
			const obsCapturedMonoMs = this.nowMono();
			try {
				obs = await rawInput.port.fastPathObserve(
					{
						conversationId: rawInput.durableConversationId,
						fence: spec.fence,
						groundingOrder: spec.groundingOrder,
						outputId: spec.outputId,
						privacyFailClosed: spec.policy.privacyFailClosed,
						targetId: rawInput.targetId,
					},
					rawInput.signal,
				);
			} catch (error) {
				if (rawInput.signal.aborted) throw error;
				const msg = error instanceof Error ? error.message : String(error);
				const parsedExit = FastPathExitReasonSchema.safeParse(msg);
				const exitReason = parsedExit.success ? parsedExit.data : "LOW_CONFIDENCE_ESCALATE";
				trace({
					durationMs: Math.max(0, Math.round(this.now() - observeStartedAt)),
					errorCode: "observation_failed",
					exitReason,
					kind: "observe",
					ok: false,
					summary: `Observation failed: ${msg}`,
				});
				return finish(exitReason, msg);
			}
			const observeMs = Math.max(0, Math.round(this.now() - observeStartedAt));
			const currentFingerprint = computeFastObservationFingerprint(obs);
			const blockedObs = checkFastObservationBlocking(obs, spec);
			if (blockedObs !== null) {
				trace({
					durationMs: observeMs,
					errorCode: blockedObs.reason,
					exitReason: blockedObs.reason,
					kind: "observe",
					ok: false,
					summary: `Observation blocked: ${blockedObs.detail}`,
				});
				return finish(blockedObs.reason, blockedObs.detail);
			}

			const activeApp = obs.activeApp?.packageName ?? obs.activeApp?.appId ?? obs.activeApp?.title;
			trace({
				durationMs: observeMs,
				kind: "observe",
				ok: true,
				screenshotRef: currentFingerprint,
				summary: `Observed ${activeApp ?? "unknown app"} (${obs.candidates.length} candidates, frame #${obs.frameSeq})`,
			});
			workingCheckpoint = {
				...workingCheckpoint,
				...(activeApp === undefined ? {} : { lastActiveApp: activeApp }),
				lastFrameHash: currentFingerprint,
				...(obs.mediaId === undefined ? {} : { lastMediaId: obs.mediaId }),
			};
			identicalFrames = lastFingerprint === currentFingerprint ? identicalFrames + 1 : 1;
			lastFingerprint = currentFingerprint;
			if (identicalFrames >= 3) {
				return finish("VISUAL_STAGNATION_ABORT", `identical_frames:${identicalFrames}`);
			}

			const prepared = prepareFastPathCandidates(obs.candidates, spec.groundingOrder);
			const decisionStartedAt = this.now();
			let chosenCandidate: CandidateElement | undefined;
			let riskInput: Parameters<typeof evaluateFastPathRiskGate>[0];
			let stepLatencyMs = 0;
			let mapped: { readonly chunk: ActionChunk; readonly digest: string };

			if (
				prepared.candidates.length === 0 &&
				this.decisionClient.decideActuatorStep !== undefined
			) {
				let resolution: Awaited<ReturnType<typeof runFastPathActuatorBranch>>;
				try {
					resolution = await runFastPathActuatorBranch({
						actionAgeGate: this.actionAgeGate,
						decisionClient: this.decisionClient,
						maxActionAgeMs: this.maxActionAgeMs,
						nowMono: this.nowMono,
						obs,
						obsCapturedMonoMs,
						recentStepDigests: stepDigests,
						signal: rawInput.signal,
						spec,
					});
				} catch (error) {
					return handleDecisionError(error, decisionStartedAt);
				}
				costDeltaUsd += resolution.inputTokens * FAST_DECISION_INPUT_USD_PER_TOKEN;
				fastCallsMade += 1;
				inputTokensTotal += resolution.inputTokens;
				outputTokensTotal += resolution.outputTokens;
				stepLatencyMs = resolution.latencyMs;
				trace(resolution.trace);
				if (resolution.kind === "exit") {
					recordStep(resolution.escalated, resolution.latencyMs);
					return finish(resolution.reason, resolution.detail);
				}
				riskInput = resolution.riskInput;
				mapped = { chunk: resolution.chunk, digest: resolution.digest };
			} else {
				const fastReq = buildDecisionFastRequest({
					observation: { ...obs, candidates: [...prepared.candidates] },
					recentStepDigests: stepDigests,
					spec,
				});
				let verdict: DecisionVerdict;
				try {
					verdict = await this.decisionClient.decideFastStep(fastReq, {
						signal: rawInput.signal,
						timeoutMs: spec.policy.fastApiTimeoutMs,
					});
				} catch (error) {
					return handleDecisionError(error, decisionStartedAt);
				}
				costDeltaUsd += verdict.inputTokens * FAST_DECISION_INPUT_USD_PER_TOKEN;
				fastCallsMade += 1;
				inputTokensTotal += verdict.inputTokens;
				outputTokensTotal += verdict.outputTokens ?? 0;
				stepLatencyMs = verdict.latencyMs;
				trace({
					durationMs: Math.max(0, Math.round(verdict.latencyMs)),
					inputTokens: verdict.inputTokens,
					kind: "decision",
					ok: true,
					...(verdict.outputTokens === undefined ? {} : { outputTokens: verdict.outputTokens }),
					summary: `Decision ${verdict.chosenOptionId} (confidence ${Math.round(verdict.top1Confidence * 100)}%)`,
				});
				if (verdict.subgoalDoneProb >= spec.policy.doneConfidenceThreshold) {
					recordStep(false, verdict.latencyMs);
					return finish("SUBGOAL_COMPLETED");
				}
				if (verdict.stuckOrModalProb >= spec.policy.stuckModalThreshold) {
					recordStep(true, verdict.latencyMs);
					return finish("MODAL_OR_STUCK_DETECTED");
				}
				const minConf =
					prepared.candidates.length >= DENSE_CANDIDATE_COUNT
						? spec.policy.denseConfidenceThreshold
						: spec.policy.sparseConfidenceThreshold;
				if (verdict.chosenOptionId === "sys:escalate_planner" || verdict.top1Confidence < minConf) {
					recordStep(true, verdict.latencyMs);
					return finish("LOW_CONFIDENCE_ESCALATE", verdict.chosenOptionId);
				}
				chosenCandidate = prepared.candidates.find((c) => c.id === verdict.chosenOptionId);
				const focusedAppId = resolveFocusedAppId(obs);
				riskInput = {
					actionDescription: (
						fastReq.actionCriteriaMap[verdict.chosenOptionId] ?? verdict.chosenOptionId
					).slice(0, 200),
					...(chosenCandidate === undefined ? {} : { chosenCandidate }),
					chosenOptionId: verdict.chosenOptionId,
					decisionClient: this.decisionClient,
					...(focusedAppId === undefined ? {} : { focusedAppId }),
					frameBytes: fastReq.somFrameBytes,
					frameSeq: obs.frameSeq,
					imageMime: fastReq.imageMime,
					isEnterAction: verdict.chosenOptionId === "sys:key_enter",
					screenRiskProb: verdict.screenIrreversibleRiskProb,
					signal: rawInput.signal,
					spec,
				};
				const built = buildActionChunkForOption({
					chosenCandidate,
					chosenOptionId: verdict.chosenOptionId,
					observation: obs,
					spec,
				});
				if (built === null) {
					return finish("LOW_CONFIDENCE_ESCALATE", `unmappable_option:${verdict.chosenOptionId}`);
				}
				mapped = built;
			}

			const riskOutcome = await evaluateFastPathRiskGate(riskInput);
			costDeltaUsd += riskOutcome.extraCostUsd;
			fastCallsMade += riskOutcome.extraCalls;
			inputTokensTotal += riskOutcome.verification?.inputTokens ?? 0;
			outputTokensTotal += riskOutcome.verification?.outputTokens ?? 0;
			const verifyTrace = buildRiskVerificationTrace(riskOutcome);
			if (verifyTrace !== undefined) trace(verifyTrace);
			if (riskOutcome.blocked !== undefined) {
				recordStep(false, stepLatencyMs);
				return finish(riskOutcome.blocked.reason, riskOutcome.blocked.detail);
			}

			recordStep(false, stepLatencyMs);
			const actionDigest = `s${step + 1}:${mapped.digest}`.slice(0, 80);
			const actionStartedAt = this.now();
			const dispatched = await dispatchChunk(mapped.chunk, actionDigest, obs.frameSeq);
			const actionExit = dispatched.fenceRejected
				? ("UNKNOWN_INFLIGHT_ESCALATED" as const)
				: dispatched.result?.ok === false
					? (dispatched.result.abortedReason ?? "CAS_FRAME_DRIFT_ABORT")
					: undefined;
			trace({
				...(actionExit === undefined ? {} : { errorCode: actionExit }),
				durationMs: Math.max(0, Math.round(this.now() - actionStartedAt)),
				...(actionExit === undefined ? {} : { exitReason: actionExit }),
				kind: "action",
				ok: actionExit === undefined,
				summary: `Action ${actionDigest} (${mapped.chunk.steps.length} steps)`,
			});
			workingCheckpoint = dispatched.checkpoint;
			if (dispatched.fenceRejected) {
				return finish("UNKNOWN_INFLIGHT_ESCALATED", "checkpoint_fence_rejected");
			}
			actionsUsed += 1;
			stepDigests.push(actionDigest);
			if (!dispatched.result?.ok) {
				return finish(
					dispatched.result?.abortedReason ?? "CAS_FRAME_DRIFT_ABORT",
					dispatched.result?.detail,
				);
			}
			const latestFence = dispatched.result.latestFence;
			if (latestFence !== undefined) {
				if (latestFence.devicePreemptSeq !== spec.fence.devicePreemptSeq) {
					return finish("USER_PHYSICAL_PREEMPTED", "preempt_after_chunk");
				}
				if (latestFence.topologyVersion !== spec.fence.topologyVersion) {
					return finish("DISPLAY_TOPOLOGY_CHANGED", "topology_changed_after_chunk");
				}
			}
		}

		return finish("BUDGET_STEPS_EXHAUSTED", "subgoal_step_cap_reached");
	}
}
