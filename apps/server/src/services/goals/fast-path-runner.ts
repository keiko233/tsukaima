import {
	FastPathExitReasonSchema,
	SAFE_READONLY_SYSTEM_ACTIONS,
	SubGoalSpecSchema,
	type ActionChunk,
	type ActionChunkResult,
	type CandidateElement,
	type DecisionFastRequest,
	type DecisionVerdict,
	type FastPathExitReason,
	type GoalBudget,
	type GoalCheckpoint,
	type GoalUsage,
	type RiskTag,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import {
	FastPathCircuitBreaker,
	type FastPathCircuitBreakerOptions,
} from "./fast-path-circuit-breaker.ts";
import type { FastPathDeviceGoalPort, FastPathObservation } from "./fast-path-port-wiring.ts";
import {
	FAST_DECISION_INPUT_USD_PER_TOKEN,
	FastDecisionApiError,
	type FastDecisionClient,
} from "./fast-decision-client.ts";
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
	readonly circuitBreaker?: FastPathCircuitBreaker | undefined;
	readonly decisionClient: FastDecisionClient;
	readonly now?: (() => number) | undefined;
}

export class FastPathRunner {
	readonly circuitBreaker: FastPathCircuitBreaker;
	private readonly decisionClient: FastDecisionClient;
	private readonly now: () => number;

	constructor(options: FastPathRunnerOptions) {
		this.circuitBreaker =
			options.circuitBreaker ?? new FastPathCircuitBreaker({ now: options.now });
		this.decisionClient = options.decisionClient;
		this.now = options.now ?? Date.now;
	}

	async isConfigured(): Promise<boolean> {
		return await this.decisionClient.isConfigured();
	}

	private async dispatchFencedChunk(
		base: GoalCheckpoint,
		rawInput: FastPathRunInput,
		chunk: ActionChunk,
		digest: string,
		refSeq: number,
	): Promise<{
		readonly checkpoint: GoalCheckpoint;
		readonly fenceRejected?: boolean;
		readonly result?: ActionChunkResult;
	}> {
		const pre: GoalCheckpoint = {
			...base,
			inFlightAction: {
				lastActionDigest: digest,
				lastActionOutcome: "unknown_inflight",
				lastDispatchedSeq: refSeq,
				settled: false,
			},
			sideEffectPending: true,
			updatedAt: new Date(this.now()).toISOString(),
		};
		if (rawInput.persistCheckpoint !== undefined && !rawInput.persistCheckpoint(pre)) {
			return { checkpoint: pre, fenceRejected: true };
		}
		const result = await rawInput.port.dispatchActionChunk(
			rawInput.targetId,
			chunk,
			rawInput.signal,
		);
		const post: GoalCheckpoint = {
			...pre,
			inFlightAction: {
				lastActionDigest: digest,
				lastActionOutcome: result.ok ? "confirmed_settled" : "aborted_pre_inject",
				lastDispatchedSeq: result.settledFrameSeq ?? refSeq,
				settled: true,
			},
			sideEffectPending: false,
			updatedAt: new Date(this.now()).toISOString(),
		};
		rawInput.persistCheckpoint?.(post);
		return { checkpoint: post, result };
	}

	private async evaluateRiskGate(
		chosenCandidate: CandidateElement | undefined,
		fastReq: DecisionFastRequest,
		obs: FastPathObservation,
		signal: AbortSignal,
		spec: SubGoalSpec,
		verdict: DecisionVerdict,
	): Promise<{
		readonly blocked?: { readonly detail: string; readonly reason: FastPathExitReason };
		readonly extraCalls: number;
		readonly extraCostUsd: number;
	}> {
		if (SAFE_READONLY_SYSTEM_ACTIONS.has(verdict.chosenOptionId)) {
			return { extraCalls: 0, extraCostUsd: 0 };
		}
		const focusedAppId = resolveFocusedAppId(obs);
		const isUnwhitelistedEnter =
			verdict.chosenOptionId === "sys:key_enter" &&
			!spec.policy.allowImplicitSubmit &&
			(focusedAppId === undefined || !spec.policy.keyEnterWhitelistApps.includes(focusedAppId));
		if (isUnwhitelistedEnter && focusedAppId === undefined) {
			return {
				blocked: { detail: "empty_focused_app_id", reason: "KEY_ENTER_UNWHITELISTED_BLOCKED" },
				extraCalls: 0,
				extraCostUsd: 0,
			};
		}

		const approved = new Set<RiskTag>(spec.preApprovedRiskTags);
		const unapproved = (chosenCandidate?.suspectRiskTags ?? []).filter((t) => !approved.has(t));
		const highScreenRisk =
			verdict.screenIrreversibleRiskProb >= spec.policy.screenRiskNoulThreshold;
		if (unapproved.length === 0 && !isUnwhitelistedEnter && !highScreenRisk) {
			return { extraCalls: 0, extraCostUsd: 0 };
		}

		const suspectTags: RiskTag[] = [...unapproved];
		if (isUnwhitelistedEnter && !suspectTags.includes("implicit_submit")) {
			suspectTags.push("implicit_submit");
		}
		if (suspectTags.length === 0) suspectTags.push("destructive_verb");
		const actionDesc = (
			fastReq.actionCriteriaMap[verdict.chosenOptionId] ?? verdict.chosenOptionId
		).slice(0, 200);

		try {
			const stage2 = await this.decisionClient.verifyTargetedRisk(
				{
					actionDescription: actionDesc,
					...(chosenCandidate === undefined
						? {}
						: {
								candidateId: chosenCandidate.id,
								candidateLabel: chosenCandidate.label.slice(0, 160),
							}),
					fence: spec.fence,
					...(focusedAppId === undefined ? {} : { focusedAppId }),
					frameBytes: fastReq.somFrameBytes,
					frameSeq: obs.frameSeq,
					imageMime: fastReq.imageMime,
					objective: spec.objective,
					outputId: spec.outputId,
					suspectRiskTags: suspectTags.slice(0, 6),
				},
				{ signal, timeoutMs: spec.policy.fastApiTimeoutMs },
			);
			const extraCostUsd = stage2.inputTokens * FAST_DECISION_INPUT_USD_PER_TOKEN;
			if (stage2.irreversibleHarmProb < spec.policy.targetedRiskBlockThreshold) {
				return { extraCalls: 1, extraCostUsd };
			}
			const blocked =
				isUnwhitelistedEnter && unapproved.length === 0
					? {
							detail: "stage2_blocked_key_enter",
							reason: "KEY_ENTER_UNWHITELISTED_BLOCKED" as const,
						}
					: {
							detail: `${verdict.chosenOptionId}:${suspectTags.join(",")}`,
							reason: "RISK_CONFIRMATION_REQUIRED" as const,
						};
			return { blocked, extraCalls: 1, extraCostUsd };
		} catch (error) {
			if (signal.aborted) throw error;
			if (isUnwhitelistedEnter) {
				return {
					blocked: { detail: "stage2_verify_failed", reason: "KEY_ENTER_UNWHITELISTED_BLOCKED" },
					extraCalls: 0,
					extraCostUsd: 0,
				};
			}
			if (error instanceof FastDecisionApiError) {
				return {
					blocked: { detail: error.message, reason: "API_TIMEOUT_OR_RATE_LIMIT" },
					extraCalls: 0,
					extraCostUsd: 0,
				};
			}
			throw error;
		}
	}

	async runSubGoal(rawInput: FastPathRunInput): Promise<FastPathRunResult> {
		const spec = SubGoalSpecSchema.parse(rawInput.spec);
		const stepStartedAtMs = rawInput.stepStartedAtMs ?? this.now();
		let workingCheckpoint: GoalCheckpoint = { ...rawInput.baseCheckpoint };
		let actionsUsed = 0;
		let costDeltaUsd = 0;
		let fastCallsMade = 0;
		const stepDigests: string[] = [];

		const finish = (exitReason: FastPathExitReason, detail?: string): FastPathRunResult => ({
			actionsDispatched: actionsUsed,
			checkpoint: workingCheckpoint,
			costDeltaUsd,
			...(detail === undefined ? {} : { detail }),
			exitReason,
			fastCallsMade,
			stepDigests,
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
			const pre = await this.dispatchFencedChunk(
				workingCheckpoint,
				rawInput,
				spec.preflightChunk,
				"preflight:chunk",
				spec.preflightChunk.referenceFrameSeq,
			);
			workingCheckpoint = pre.checkpoint;
			if (pre.fenceRejected)
				return finish("UNKNOWN_INFLIGHT_ESCALATED", "checkpoint_fence_rejected");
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
				return finish(parsedExit.success ? parsedExit.data : "LOW_CONFIDENCE_ESCALATE", msg);
			}

			const blockedObs = checkFastObservationBlocking(obs, spec);
			if (blockedObs !== null) return finish(blockedObs.reason, blockedObs.detail);

			const currentFingerprint = computeFastObservationFingerprint(obs);
			const activeApp = obs.activeApp?.packageName ?? obs.activeApp?.appId ?? obs.activeApp?.title;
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
				if (rawInput.signal.aborted) throw error;
				if (error instanceof FastDecisionApiError) {
					this.circuitBreaker.recordFastStepOutcome({
						escalated: true,
						latencyMs: error.latencyMs || spec.policy.fastApiTimeoutMs,
						policy: spec.policy,
					});
					return finish(
						error.isTransient ? "API_TIMEOUT_OR_RATE_LIMIT" : "LOW_CONFIDENCE_ESCALATE",
						error.message,
					);
				}
				throw error;
			}

			costDeltaUsd += verdict.inputTokens * FAST_DECISION_INPUT_USD_PER_TOKEN;
			fastCallsMade += 1;
			const recordStep = (escalated: boolean) =>
				this.circuitBreaker.recordFastStepOutcome({
					escalated,
					latencyMs: verdict.latencyMs,
					policy: spec.policy,
				});

			if (verdict.subgoalDoneProb >= spec.policy.doneConfidenceThreshold) {
				recordStep(false);
				return finish("SUBGOAL_COMPLETED");
			}
			if (verdict.stuckOrModalProb >= spec.policy.stuckModalThreshold) {
				recordStep(true);
				return finish("MODAL_OR_STUCK_DETECTED");
			}

			const minConf =
				prepared.candidates.length >= DENSE_CANDIDATE_COUNT
					? spec.policy.denseConfidenceThreshold
					: spec.policy.sparseConfidenceThreshold;
			if (verdict.chosenOptionId === "sys:escalate_planner" || verdict.top1Confidence < minConf) {
				recordStep(true);
				return finish("LOW_CONFIDENCE_ESCALATE", verdict.chosenOptionId);
			}

			const chosenCandidate = prepared.candidates.find((c) => c.id === verdict.chosenOptionId);
			const riskOutcome = await this.evaluateRiskGate(
				chosenCandidate,
				fastReq,
				obs,
				rawInput.signal,
				spec,
				verdict,
			);
			costDeltaUsd += riskOutcome.extraCostUsd;
			fastCallsMade += riskOutcome.extraCalls;
			if (riskOutcome.blocked !== undefined) {
				recordStep(false);
				return finish(riskOutcome.blocked.reason, riskOutcome.blocked.detail);
			}

			recordStep(false);
			const mapped = buildActionChunkForOption({
				chosenCandidate,
				chosenOptionId: verdict.chosenOptionId,
				observation: obs,
				spec,
			});
			if (mapped === null) {
				return finish("LOW_CONFIDENCE_ESCALATE", `unmappable_option:${verdict.chosenOptionId}`);
			}

			const actionDigest = `s${step + 1}:${mapped.digest}`.slice(0, 80);
			const dispatched = await this.dispatchFencedChunk(
				workingCheckpoint,
				rawInput,
				mapped.chunk,
				actionDigest,
				obs.frameSeq,
			);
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
