import type {
	CandidateElement,
	ClientCallFenceHint,
	DualFenceToken,
	GoalControlMode,
	GoalStatus,
} from "@tsukaima/contracts";
import {
	evaluateCommitJitDeviceGuard,
	type CommitJitGuardDecision,
	type CommitJitGuardInput,
} from "./commit-jit-guard.ts";
import type { FrameFenceEntry } from "./frame-fence-ring.ts";
import {
	RISK_CONFIRMATION_REQUIRED,
	classifyDeviceRisk,
	classifyGoalControlRisk,
	type RealtimeGateActionStep,
	type RealtimeGoalControlAction,
	type RealtimeRiskFenceSnapshot,
} from "./stale-call-risk.ts";
import type {
	TargetExecutionLease,
	TargetLeaseAcquireInput,
	TargetLeaseFailureCode,
	TargetLeaseResult,
	TargetLeaseUpgradeInput,
} from "./target-execution-lease.ts";

export { RISK_CONFIRMATION_REQUIRED, TERMINAL_APP_PATTERNS } from "./stale-call-risk.ts";
export type { RealtimeGateActionStep, RealtimeGoalControlAction } from "./stale-call-risk.ts";
export { evaluateCommitJitDeviceGuard };
export type { CommitJitGuardDecision, CommitJitGuardInput };

export type StaleCallGateAbortCode =
	| "APP_DRIFT_OR_BLOCKED"
	| "GOAL_ACTIVELY_OWNING_TARGET"
	| "SELF_UI_ACTUATION_FORBIDDEN"
	| "STALE_REFERENCE_FRAME"
	| "STALE_VOICE_BARGE_IN"
	| TargetLeaseFailureCode;

export interface RealtimeLiveFence extends RealtimeRiskFenceSnapshot {
	readonly blockedAppPatterns?: readonly string[] | undefined;
	readonly dualFence: DualFenceToken;
	readonly focusWindowHash: string;
	readonly hasSelfUiRedaction?: boolean | undefined;
	readonly isSensitiveWindow: boolean;
}

export interface RealtimeFenceSnapshot {
	readonly activeAppId: string;
	readonly dualFence: DualFenceToken;
	readonly focusWindowHash: string;
}

export interface RealtimeLiveFenceReader {
	observeClientSpeechEpoch(sessionId: string, clientSpeechEpochNow: number): number;
	read(targetId: string): RealtimeLiveFence | undefined;
}

export interface StaleCallGateFrameRing {
	get(referenceFrameSeq: number): FrameFenceEntry | undefined;
	snapshot(referenceFrameSeq: number): FrameFenceEntry | undefined;
}

export interface StaleCallGateLeaseManager {
	acquire(input: TargetLeaseAcquireInput): TargetLeaseResult;
	release(lease: Pick<TargetExecutionLease, "id" | "targetId">): boolean;
	upgrade(input: TargetLeaseUpgradeInput): TargetLeaseResult;
}

export interface StaleCallGatePorts {
	readonly frameRing: StaleCallGateFrameRing;
	readonly goalStatusesForTarget: (targetId: string) => readonly GoalStatus[];
	readonly leaseManager: StaleCallGateLeaseManager;
	readonly liveFenceReader: RealtimeLiveFenceReader;
}

export interface StaleDeviceActInput {
	readonly candidateIds?: readonly string[] | undefined;
	readonly commitJit?: CommitJitGuardInput | undefined;
	readonly fence: ClientCallFenceHint;
	readonly referenceFrameSeq: number;
	readonly sessionId: string;
	readonly steps: readonly RealtimeGateActionStep[];
	readonly targetId: string;
	readonly textSlots?: Readonly<Record<string, string>> | undefined;
	readonly toolName: "realtime_device_act";
}

export interface StaleGoalControlInput {
	readonly action: RealtimeGoalControlAction;
	readonly emergency?: boolean | undefined;
	readonly fence: ClientCallFenceHint;
	readonly mode?: GoalControlMode | undefined;
	readonly sessionId: string;
	readonly targetId?: string | undefined;
	readonly toolName: "realtime_goal_control";
}

export type StaleCallGateInput = StaleDeviceActInput | StaleGoalControlInput;

export type StaleCallGateDecision =
	| {
			readonly frame?: FrameFenceEntry | undefined;
			readonly lease?: TargetExecutionLease | undefined;
			readonly ok: true;
			readonly requiresApproval: false;
	  }
	| {
			readonly code: typeof RISK_CONFIRMATION_REQUIRED;
			readonly frame?: FrameFenceEntry | undefined;
			readonly lease?: TargetExecutionLease | undefined;
			readonly ok: true;
			readonly reason: string;
			readonly requiresApproval: true;
	  }
	| {
			readonly code: StaleCallGateAbortCode;
			readonly ok: false;
			readonly reason: string;
	  };

export interface StaleCallAbortPayload {
	readonly aborted: true;
	readonly code: StaleCallGateAbortCode;
	readonly reason: string;
}

export interface StaleCallAbortInput {
	readonly code: StaleCallGateAbortCode;
	readonly reason: string;
}

export interface StaleCallFunctionResult {
	readonly call_id: string;
	readonly event_type: "function_result";
	readonly is_error: true;
	readonly name: string;
	readonly result: StaleCallAbortPayload;
}

const BLOCKING_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
	"pending",
	"running",
	"cancelling",
]);

function appTokens(...values: readonly (string | undefined)[]): string[] {
	return values
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.flatMap((value) => {
			const lower = value.trim().toLowerCase();
			return [lower, lower.replace(/[_./\s-]+/gu, " ")];
		});
}

function normalizePattern(pattern: string): string {
	return pattern
		.trim()
		.toLowerCase()
		.replace(/[_./\s-]+/gu, " ");
}

function appMatches(tokens: readonly string[], pattern: string): boolean {
	const lowerPattern = pattern.trim().toLowerCase();
	const normalizedPattern = normalizePattern(pattern);
	if (lowerPattern.length === 0) return false;
	return tokens.some((token) => token.includes(lowerPattern) || token.includes(normalizedPattern));
}

function isSelfUi(tokens: readonly string[], live: RealtimeLiveFence): boolean {
	return (
		live.hasSelfUiRedaction === true ||
		appMatches(tokens, "tsukaima webui") ||
		appMatches(tokens, "tsukaima-webui")
	);
}

function stepCandidateRefs(step: RealtimeGateActionStep): readonly string[] {
	if ("kind" in step) {
		return "targetRef" in step && step.targetRef !== undefined ? [step.targetRef] : [];
	}
	return step.op === "click" && step.targetId !== undefined ? [step.targetId] : [];
}

function candidateRefKey(ref: string): string | undefined {
	const match = /^(?:e|#)?0*([1-9][0-9]*)$/iu.exec(ref.trim());
	return match?.[1];
}

function stepMatchesCandidate(step: RealtimeGateActionStep, candidate: CandidateElement): boolean {
	for (const ref of stepCandidateRefs(step)) {
		if (candidate.id === ref || candidate.semanticNodeUid === ref) return true;
		const refKey = candidateRefKey(ref);
		if (refKey !== undefined && refKey === candidateRefKey(candidate.id)) return true;
	}
	return false;
}

function selectCandidates(
	input: StaleDeviceActInput,
	frame: FrameFenceEntry,
): readonly CandidateElement[] | undefined {
	const byId = new Map(frame.resolvedCandidates.map((candidate) => [candidate.id, candidate]));
	const selected = new Map<string, CandidateElement>();
	for (const candidateId of input.candidateIds ?? []) {
		const candidate = byId.get(candidateId);
		if (candidate === undefined) return undefined;
		selected.set(candidate.id, candidate);
	}
	for (const candidate of frame.resolvedCandidates) {
		if (input.steps.some((step) => stepMatchesCandidate(step, candidate))) {
			selected.set(candidate.id, candidate);
		}
	}
	return [...selected.values()];
}

function checkSignal3(
	tokens: readonly string[],
	frame: RealtimeFenceSnapshot,
	live: RealtimeLiveFence,
): { readonly code: StaleCallGateAbortCode; readonly reason: string } | undefined {
	if (isSelfUi(tokens, live)) {
		return { code: "SELF_UI_ACTUATION_FORBIDDEN", reason: "tsukaima_webui_window" };
	}
	if (live.isSensitiveWindow) {
		return { code: "APP_DRIFT_OR_BLOCKED", reason: "sensitive_window" };
	}
	const blockedPattern = (live.blockedAppPatterns ?? []).find((pattern) =>
		appMatches(tokens, pattern),
	);
	if (blockedPattern !== undefined) {
		return { code: "APP_DRIFT_OR_BLOCKED", reason: `blocked_app:${blockedPattern}` };
	}
	if (live.activeAppId.trim() !== frame.activeAppId.trim()) {
		return { code: "APP_DRIFT_OR_BLOCKED", reason: "active_app_drift" };
	}
	if (live.focusWindowHash.trim().toLowerCase() !== frame.focusWindowHash.trim().toLowerCase()) {
		return { code: "APP_DRIFT_OR_BLOCKED", reason: "focus_window_hash_drift" };
	}
	const fence = frame.dualFence;
	if (
		live.dualFence.agentBootNonce !== fence.agentBootNonce ||
		live.dualFence.devicePreemptSeq !== fence.devicePreemptSeq ||
		live.dualFence.topologyVersion !== fence.topologyVersion
	) {
		return { code: "APP_DRIFT_OR_BLOCKED", reason: "dual_fence_drift" };
	}
	return undefined;
}

export function verifyRealtimeFenceSnapshot(
	snapshot: RealtimeFenceSnapshot,
	live: RealtimeLiveFence,
): { readonly code: StaleCallGateAbortCode; readonly reason: string } | undefined {
	return checkSignal3(
		appTokens(snapshot.activeAppId, live.activeAppId, live.activeAppTitle),
		snapshot,
		live,
	);
}

export function blockingGoalStatusForTarget(
	statuses: readonly GoalStatus[],
): GoalStatus | undefined {
	return statuses.find((status) => BLOCKING_GOAL_STATUSES.has(status));
}

function abort(code: StaleCallGateAbortCode, reason: string): StaleCallGateDecision {
	return { code, ok: false, reason };
}

function signal3Failure(
	ports: StaleCallGatePorts,
	lease: TargetExecutionLease,
	code: StaleCallGateAbortCode,
	reason: string,
): StaleCallGateDecision {
	ports.leaseManager.release(lease);
	return abort(code, reason);
}

function signal1(
	input: StaleCallGateInput,
	ports: StaleCallGatePorts,
): StaleCallGateDecision | undefined {
	const observed = ports.liveFenceReader.observeClientSpeechEpoch(
		input.sessionId,
		input.fence.clientSpeechEpochNow,
	);
	const maxSeenSpeechEpoch = Math.max(observed, input.fence.clientSpeechEpochNow);
	if (
		input.fence.clientBargeInDetected ||
		maxSeenSpeechEpoch > input.fence.clientSpeechEpochAtCall
	) {
		return abort(
			"STALE_VOICE_BARGE_IN",
			`speech_epoch_advanced:${maxSeenSpeechEpoch}>${input.fence.clientSpeechEpochAtCall}`,
		);
	}
	return undefined;
}

/**
 * Pure decision function over injected ports. It never dispatches a device action or creates an
 * approval record; it only reserves/upgrades the per-target lease and returns a decision.
 *
 * Iteration order is Signal 1 -> Signal 2 -> Signal 3 (+ optional CommitJIT pre-commit guard) ->
 * Signal 4. Any failure after lease acquisition releases the lease immediately.
 */
export function evaluateStaleCallGate(
	input: StaleCallGateInput,
	ports: StaleCallGatePorts,
): StaleCallGateDecision {
	const staleVoice = signal1(input, ports);
	if (staleVoice !== undefined) return staleVoice;

	if (input.toolName === "realtime_device_act") {
		const frame = ports.frameRing.get(input.referenceFrameSeq);
		if (frame === undefined) {
			return abort(
				"STALE_REFERENCE_FRAME",
				`reference frame #${input.referenceFrameSeq} is missing, expired, or privacy-blocked`,
			);
		}
		const blockingStatus = blockingGoalStatusForTarget(ports.goalStatusesForTarget(input.targetId));
		if (blockingStatus !== undefined) {
			return abort(
				"GOAL_ACTIVELY_OWNING_TARGET",
				`target ${input.targetId} has a ${blockingStatus} Goal`,
			);
		}
		const selectedCandidates = selectCandidates(input, frame);
		if (selectedCandidates === undefined) {
			return abort("STALE_REFERENCE_FRAME", "candidate_not_in_reference_frame");
		}
		const acquired = ports.leaseManager.acquire({
			kind: "actuation",
			ownerId: input.sessionId,
			targetId: input.targetId,
		});
		if (!acquired.ok) return abort(acquired.code, acquired.reason);
		const lease = acquired.lease;

		const live = ports.liveFenceReader.read(input.targetId);
		if (live === undefined) {
			return signal3Failure(ports, lease, "APP_DRIFT_OR_BLOCKED", "live_fence_unavailable");
		}
		const tokens = appTokens(frame.activeAppId, live.activeAppId, live.activeAppTitle);
		const drift = checkSignal3(tokens, frame, live);
		if (drift !== undefined) return signal3Failure(ports, lease, drift.code, drift.reason);

		if (input.commitJit !== undefined) {
			const jit = evaluateCommitJitDeviceGuard(input.commitJit);
			if (!jit.ok) {
				return signal3Failure(
					ports,
					lease,
					"APP_DRIFT_OR_BLOCKED",
					`commit_jit:${jit.code}:${jit.reason}`,
				);
			}
		}

		const riskReason = classifyDeviceRisk(
			{ appTokens: tokens, steps: input.steps, textSlots: input.textSlots },
			frame,
			live,
			selectedCandidates,
		);
		if (riskReason !== undefined) {
			const upgraded = ports.leaseManager.upgrade({
				kind: "approval_hold",
				leaseId: lease.id,
				targetId: input.targetId,
			});
			if (!upgraded.ok) {
				ports.leaseManager.release(lease);
				return abort(upgraded.code, upgraded.reason);
			}
			return {
				code: RISK_CONFIRMATION_REQUIRED,
				frame,
				lease: upgraded.lease,
				ok: true,
				reason: riskReason,
				requiresApproval: true,
			};
		}
		return { frame, lease, ok: true, requiresApproval: false };
	}

	const riskReason = classifyGoalControlRisk(input);
	if (riskReason === undefined) {
		return { ok: true, requiresApproval: false };
	}
	if (input.targetId === undefined) {
		return {
			code: RISK_CONFIRMATION_REQUIRED,
			ok: true,
			reason: riskReason,
			requiresApproval: true,
		};
	}
	const acquired = ports.leaseManager.acquire({
		kind: "approval_hold",
		ownerId: input.sessionId,
		targetId: input.targetId,
	});
	if (!acquired.ok) return abort(acquired.code, acquired.reason);
	return {
		code: RISK_CONFIRMATION_REQUIRED,
		lease: acquired.lease,
		ok: true,
		reason: riskReason,
		requiresApproval: true,
	};
}

export function buildStaleCallAbortPayload(decision: StaleCallAbortInput): StaleCallAbortPayload {
	return { aborted: true, code: decision.code, reason: decision.reason };
}

export function buildStaleCallFunctionResult(input: {
	readonly callId: string;
	readonly decision: StaleCallAbortInput;
	readonly name: string;
}): StaleCallFunctionResult {
	return {
		call_id: input.callId,
		event_type: "function_result",
		is_error: true,
		name: input.name,
		result: buildStaleCallAbortPayload(input.decision),
	};
}
