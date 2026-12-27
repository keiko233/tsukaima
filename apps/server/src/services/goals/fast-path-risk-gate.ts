import {
	SAFE_READONLY_SYSTEM_ACTIONS,
	type CandidateElement,
	type FastPathExitReason,
	type RiskTag,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import {
	FAST_DECISION_INPUT_USD_PER_TOKEN,
	FastDecisionApiError,
	type FastDecisionClient,
} from "./fast-decision-client.ts";
import type { GoalStepTraceInput } from "./goal-step-trace.ts";

export interface RiskGateVerification {
	readonly blocked: boolean;
	readonly errorCode?: string | undefined;
	readonly harmProbability?: number | undefined;
	readonly inputTokens?: number | undefined;
	readonly latencyMs: number;
	readonly outputTokens?: number | undefined;
}

export interface FastPathRiskGateInput {
	readonly actionDescription: string;
	readonly chosenCandidate?: CandidateElement | undefined;
	readonly chosenOptionId: string;
	readonly decisionClient: FastDecisionClient;
	readonly focusedAppId?: string | undefined;
	readonly frameBytes: Uint8Array;
	readonly frameSeq: number;
	readonly imageMime: "image/jpeg" | "image/png";
	readonly isEnterAction: boolean;
	readonly screenRiskProb: number;
	readonly signal: AbortSignal;
	readonly spec: SubGoalSpec;
}

export interface FastPathRiskGateResult {
	readonly blocked?: { readonly detail: string; readonly reason: FastPathExitReason };
	readonly extraCalls: number;
	readonly extraCostUsd: number;
	readonly verification?: RiskGateVerification | undefined;
}

/**
 * Evaluates Stage-1 risk triggers and, when warranted, runs Stage-2 targeted
 * risk verification before dispatching any candidate or direct-coordinate action.
 */
export async function evaluateFastPathRiskGate(
	input: FastPathRiskGateInput,
): Promise<FastPathRiskGateResult> {
	const { chosenCandidate, chosenOptionId, decisionClient, focusedAppId, signal, spec } = input;
	if (SAFE_READONLY_SYSTEM_ACTIONS.has(chosenOptionId)) {
		return { extraCalls: 0, extraCostUsd: 0 };
	}

	const isUnwhitelistedEnter =
		input.isEnterAction &&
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
	const highScreenRisk = input.screenRiskProb >= spec.policy.screenRiskNoulThreshold;
	if (unapproved.length === 0 && !isUnwhitelistedEnter && !highScreenRisk) {
		return { extraCalls: 0, extraCostUsd: 0 };
	}

	const suspectTags: RiskTag[] = [...unapproved];
	if (isUnwhitelistedEnter && !suspectTags.includes("implicit_submit")) {
		suspectTags.push("implicit_submit");
	}
	if (suspectTags.length === 0) suspectTags.push("destructive_verb");
	const actionDescription = input.actionDescription.slice(0, 200);

	try {
		const stage2 = await decisionClient.verifyTargetedRisk(
			{
				actionDescription,
				...(chosenCandidate === undefined
					? {}
					: {
							candidateId: chosenCandidate.id,
							candidateLabel: chosenCandidate.label.slice(0, 160),
						}),
				fence: spec.fence,
				...(focusedAppId === undefined ? {} : { focusedAppId }),
				frameBytes: new Uint8Array(input.frameBytes),
				frameSeq: input.frameSeq,
				imageMime: input.imageMime,
				objective: spec.objective,
				outputId: spec.outputId,
				suspectRiskTags: suspectTags.slice(0, 6),
			},
			{ signal, timeoutMs: spec.policy.fastApiTimeoutMs },
		);
		const extraCostUsd = stage2.inputTokens * FAST_DECISION_INPUT_USD_PER_TOKEN;
		const blocked = stage2.irreversibleHarmProb >= spec.policy.targetedRiskBlockThreshold;
		const verification: RiskGateVerification = {
			blocked,
			harmProbability: stage2.irreversibleHarmProb,
			inputTokens: stage2.inputTokens,
			latencyMs: stage2.latencyMs,
			...(stage2.outputTokens === undefined ? {} : { outputTokens: stage2.outputTokens }),
		};
		if (!blocked) {
			return { extraCalls: 1, extraCostUsd, verification };
		}
		const blockedOutcome =
			isUnwhitelistedEnter && unapproved.length === 0
				? {
						detail: "stage2_blocked_key_enter",
						reason: "KEY_ENTER_UNWHITELISTED_BLOCKED" as const,
					}
				: {
						detail: `${chosenOptionId}:${suspectTags.join(",")}`,
						reason: "RISK_CONFIRMATION_REQUIRED" as const,
					};
		return { blocked: blockedOutcome, extraCalls: 1, extraCostUsd, verification };
	} catch (error) {
		if (signal.aborted) throw error;
		const latencyMs = error instanceof FastDecisionApiError ? error.latencyMs : 0;
		if (isUnwhitelistedEnter) {
			return {
				blocked: { detail: "stage2_verify_failed", reason: "KEY_ENTER_UNWHITELISTED_BLOCKED" },
				extraCalls: 0,
				extraCostUsd: 0,
				verification: {
					blocked: true,
					errorCode: "stage2_verify_failed",
					latencyMs,
				},
			};
		}
		if (error instanceof FastDecisionApiError) {
			return {
				blocked: { detail: error.message, reason: "API_TIMEOUT_OR_RATE_LIMIT" },
				extraCalls: 0,
				extraCostUsd: 0,
				verification: {
					blocked: true,
					errorCode: error.kind,
					latencyMs,
				},
			};
		}
		throw error;
	}
}

export function buildRiskVerificationTrace(
	outcome: FastPathRiskGateResult,
):
	| Omit<GoalStepTraceInput, "modelId" | "modelRole" | "modelSource" | "providerId" | "source">
	| undefined {
	const verification = outcome.verification;
	if (verification === undefined) return undefined;
	const blocked = outcome.blocked !== undefined || verification.blocked;
	const harm =
		verification.harmProbability === undefined
			? ""
			: ` (${Math.round(verification.harmProbability * 100)}% harm)`;
	return {
		...(verification.errorCode === undefined && !blocked
			? {}
			: { errorCode: verification.errorCode ?? "risk_blocked" }),
		durationMs: Math.max(0, Math.round(verification.latencyMs)),
		...(verification.inputTokens === undefined ? {} : { inputTokens: verification.inputTokens }),
		kind: "verify",
		ok: verification.errorCode === undefined && !blocked,
		...(verification.outputTokens === undefined ? {} : { outputTokens: verification.outputTokens }),
		summary: `Targeted risk ${blocked ? "blocked" : "approved"}${harm}`,
	};
}
