import type {
	GoalAutoRecoverPolicy,
	GoalCheckpoint,
	GoalRecoveryClass,
	GoalRecoveryState,
} from "@tsukaima/contracts";

export interface GoalFailureClassificationContext {
	readonly budgetExhausted?: boolean | undefined;
	readonly consecutiveFailuresExhausted?: boolean | undefined;
	readonly humanTakeover?: boolean | undefined;
	readonly policyDenied?: boolean | undefined;
	readonly sideEffectUnknown?: boolean | undefined;
}

export interface GoalFailureClassification {
	readonly classification: GoalRecoveryClass;
	readonly reason: string;
}

export interface GoalRecoveryPlanScheduled {
	readonly action: "scheduled";
	readonly attempt: number;
	readonly delayMs: number;
	readonly maxAttempts: number;
	readonly nextResumeAtMs: number;
	readonly state: GoalRecoveryState;
	readonly windowStartedAtMs: number;
}

export interface GoalRecoveryPlanExhausted {
	readonly action: "exhausted";
	readonly attempts: number;
	readonly maxAttempts: number;
	readonly state: GoalRecoveryState;
}

export interface GoalRecoveryPlanSuppressed {
	readonly action: "suppressed";
	readonly reason: string;
}

export type GoalRecoveryPlan =
	| GoalRecoveryPlanScheduled
	| GoalRecoveryPlanExhausted
	| GoalRecoveryPlanSuppressed;

export interface GoalRecoveryResumeState {
	readonly attempt: number;
	readonly classification: GoalRecoveryClass;
	readonly maxAttempts: number;
}

const FATAL_PATTERNS: readonly RegExp[] = [
	/admin_required/iu,
	/policy[_\s-]?(?:den(?:ied|ial)|blocked)/iu,
	/surface[_\s-]?denied/iu,
	/blocked[_\s-]?sensitive[_\s-]?app/iu,
	/privacy[_\s-]?(?:toplevel[_\s-]?blocked|enum[_\s-]?unavailable|blocked|failed|denied)/iu,
	/capability[_\s-]?revoked/iu,
	/target[_\s-]?missing[_\w-]*capability/iu,
	/(?:^|[:_\s-])(?:denied|forbidden|unauthorized|not[_\s-]?authorized)(?:$|[:_\s-])/iu,
	/risk[_\s-]?confirmation/iu,
	/key[_\s-]?enter[_\s-]?unwhitelisted/iu,
	/human[_\s-]?(?:takeover|intervened|yield|input)/iu,
	/physical[_\s-]?preempt(?:ed|ion)?/iu,
	/user[_\s-]?stop/iu,
	/stopped[_\s-]?by[_\s-]?user/iu,
	/paused[_\s-]?by[_\s-]?user/iu,
	/cancel(?:led|ed)[_\s-]?by[_\s-]?user/iu,
	/emergency[_\s-]?stop/iu,
	/budget[_\s-]?(?:exhausted|exceeded|hard[_\s-]?stop)/iu,
	/device[_\s-]?action[_\s-]?budget/iu,
	/max[_\s-]?(?:actions|model[_\s-]?turns|wall[_\s-]?time|cost|idle|consecutive[_\s-]?failures)[_\s-]?(?:reached|exhausted)/iu,
];

const UNKNOWN_INFLIGHT_PATTERNS: readonly RegExp[] = [
	/unknown[_\s-]?(?:action[_\s-]?)?outcome/iu,
	/unknown[_\s-]?in[_\s-]?flight/iu,
	/unknown[_\s-]?inflight/iu,
	/device[_\s-]?(?:dispatch[_\s-]?chunk|send[_\s-]?fast[_\s-]?input|act)[_\s-]?timeout/iu,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [
	/step[_\s-]?timeout/iu,
	/command[_\s-]?timeout/iu,
	/device[_\s-]?(?:observe|fast[_\s-]?observe|fence[_\s-]?state|snapshot|has[_\s-]?target)[_\s-]?timeout/iu,
	/device[_\s-]?target[_\s-]?offline/iu,
	/(?:device[_\s-]?)?node[_\s-]?disconnect(?:ed)?/iu,
	/frame[_\s-]?(?:unavailable|missing|capture)/iu,
	/capture[_\s-]?(?:failed|unavailable|timeout)/iu,
	/get[_\s-]?image[_\s-]?(?:failed|unavailable|timeout)/iu,
	/observe[_\s-]?(?:failed|unavailable|timeout)/iu,
	/screenshot[_\s-]?(?:failed|unavailable|timeout)/iu,
	/device[_\s-]?control[_\s-]?(?:timeout|unavailable|failed|error)/iu,
	/(?:plugin[_\s-]?)?rpc[_\s-]?(?:timeout|unavailable|failed|reset|error)/iu,
	/plugin[_\s-]?(?:timeout|unavailable|failed|reset|error)/iu,
	/transient[_\s-]/iu,
	/econnreset|etimedout|econnrefused|socket[_\s-]?hang[_\s-]?up|epipe/iu,
	/temporarily[_\s-]?unavailable|service[_\s-]?unavailable|too[_\s-]?many[_\s-]?requests|rate[_\s-]?limit|overloaded/iu,
	/fast[_\s-]?path[:_\s-]*circuit[_\s-]?breaker[_\s-]?open/iu,
	/circuit[_\s-]?breaker[_\s-]?(?:open|bypass)/iu,
	/api[_\s-]?timeout[_\s-]?or[_\s-]?rate[_\s-]?limit/iu,
];

function clampReason(reason: string, max = 512): string {
	return reason.trim().slice(0, max) || "unknown_failure";
}

export function classifyGoalFailure(
	reason: string,
	context?: GoalFailureClassificationContext,
): GoalFailureClassification {
	const normalizedReason = clampReason(reason);
	if (
		context?.budgetExhausted === true ||
		context?.consecutiveFailuresExhausted === true ||
		context?.humanTakeover === true ||
		context?.policyDenied === true
	) {
		return { classification: "fatal", reason: normalizedReason };
	}
	if (FATAL_PATTERNS.some((pattern) => pattern.test(normalizedReason))) {
		return { classification: "fatal", reason: normalizedReason };
	}
	if (
		context?.sideEffectUnknown === true ||
		UNKNOWN_INFLIGHT_PATTERNS.some((pattern) => pattern.test(normalizedReason))
	) {
		return { classification: "recoverable_unknown_inflight", reason: normalizedReason };
	}
	if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(normalizedReason))) {
		return { classification: "recoverable_transient", reason: normalizedReason };
	}
	return { classification: "fatal", reason: normalizedReason };
}

export function computeGoalRecoveryDelayMs(
	policy: Pick<GoalAutoRecoverPolicy, "backoffBaseMs" | "backoffMaxMs">,
	attempt: number,
	random: () => number = Math.random,
): number {
	const attemptNumber = Math.max(1, Math.floor(attempt));
	const baseMs = Math.max(1, policy.backoffBaseMs);
	const capMs = Math.max(baseMs, policy.backoffMaxMs);
	const exponentialMs = Math.min(capMs, Math.round(baseMs * 2 ** Math.min(20, attemptNumber - 1)));
	const rawRandom = random();
	const jitter = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0;
	const jitterRangeMs = Math.min(capMs - exponentialMs, Math.round(exponentialMs * 0.25));
	return Math.max(0, exponentialMs + Math.round(jitterRangeMs * jitter));
}

export function planGoalAutoRecovery(input: {
	readonly classification: GoalRecoveryClass;
	readonly nowMs: number;
	readonly policy: GoalAutoRecoverPolicy | undefined;
	readonly random?: (() => number) | undefined;
	readonly reason: string;
	readonly recovery: GoalRecoveryState | undefined;
}): GoalRecoveryPlan {
	const { classification, nowMs, policy, reason, recovery } = input;
	if (policy?.enabled !== true) {
		return { action: "suppressed", reason: "auto_recover_disabled" };
	}
	if (classification === "fatal") {
		return { action: "suppressed", reason: "fatal_failure" };
	}
	const windowStartedAtMs =
		recovery?.windowStartedAtMs !== undefined &&
		nowMs >= recovery.windowStartedAtMs &&
		nowMs - recovery.windowStartedAtMs < Math.max(1, policy.windowMs)
			? recovery.windowStartedAtMs
			: nowMs;
	const priorAttempts =
		recovery?.windowStartedAtMs === windowStartedAtMs ? (recovery.attempts ?? 0) : 0;
	const maxAttempts = Math.max(1, Math.min(20, Math.floor(policy.maxAttempts)));
	if (priorAttempts >= maxAttempts) {
		return {
			action: "exhausted",
			attempts: priorAttempts,
			maxAttempts,
			state: {
				attempts: priorAttempts,
				lastClassification: classification,
				lastReason: clampReason(reason),
				pending: false,
				windowStartedAtMs,
			},
		};
	}
	const attempt = priorAttempts + 1;
	const delayMs = computeGoalRecoveryDelayMs(policy, attempt, input.random);
	const nextResumeAtMs = nowMs + delayMs;
	return {
		action: "scheduled",
		attempt,
		delayMs,
		maxAttempts,
		nextResumeAtMs,
		state: {
			attempts: attempt,
			lastClassification: classification,
			lastReason: clampReason(reason),
			nextResumeAtMs,
			pending: true,
			windowStartedAtMs,
		},
		windowStartedAtMs,
	};
}

export function formatAutoRecoveryExhaustedReason(
	attempts: number,
	maxAttempts: number,
	reason: string,
): string {
	return `auto_recovery_exhausted:${attempts}/${maxAttempts}:${clampReason(reason, 400)}`;
}

export function clearGoalRecovery(checkpoint: GoalCheckpoint): GoalCheckpoint {
	const { recovery: _omittedRecovery, ...rest } = checkpoint;
	return rest;
}

export function takeGoalRecoveryForReset(checkpoint: GoalCheckpoint): {
	readonly checkpoint: GoalCheckpoint;
	readonly recovery?: GoalRecoveryState | undefined;
} {
	const recovery = checkpoint.recovery;
	if (recovery === undefined) return { checkpoint };
	return { checkpoint: clearGoalRecovery(checkpoint), recovery };
}

export function cancelPendingGoalRecovery(checkpoint: GoalCheckpoint): GoalCheckpoint {
	const recovery = checkpoint.recovery;
	if (recovery === undefined) return checkpoint;
	const { nextResumeAtMs: _omittedNextResumeAtMs, ...rest } = recovery;
	return {
		...checkpoint,
		recovery: { ...rest, pending: false },
		updatedAt: new Date().toISOString(),
	};
}

export function recordFatalGoalRecovery(
	checkpoint: GoalCheckpoint,
	reason: string,
	nowMs: number,
): GoalCheckpoint {
	const prior = checkpoint.recovery;
	return {
		...checkpoint,
		lastReason: clampReason(reason),
		recovery: {
			attempts: prior?.attempts ?? 0,
			lastClassification: "fatal",
			lastReason: clampReason(reason),
			pending: false,
			...(prior?.windowStartedAtMs === undefined
				? {}
				: { windowStartedAtMs: prior.windowStartedAtMs }),
		},
		updatedAt: new Date(nowMs).toISOString(),
	};
}

export function resumePendingGoalRecovery(input: {
	readonly checkpoint: GoalCheckpoint;
	readonly nowMs: number;
	readonly policy: GoalAutoRecoverPolicy | undefined;
}): { readonly checkpoint: GoalCheckpoint; readonly resume?: GoalRecoveryResumeState } {
	const { checkpoint, nowMs, policy } = input;
	const recovery = checkpoint.recovery;
	if (
		policy?.enabled !== true ||
		recovery?.pending !== true ||
		recovery.attempts <= 0 ||
		recovery.lastClassification === "fatal"
	) {
		return { checkpoint };
	}
	const { nextResumeAtMs: _omittedNextResumeAtMs, ...rest } = recovery;
	return {
		checkpoint: {
			...checkpoint,
			recovery: {
				...rest,
				lastResumedAtMs: nowMs,
				pending: false,
			},
			updatedAt: new Date(nowMs).toISOString(),
		},
		resume: {
			attempt: recovery.attempts,
			classification: recovery.lastClassification ?? "recoverable_transient",
			maxAttempts: policy.maxAttempts,
		},
	};
}

export function prepareManualResumeCheckpoint(
	checkpoint: GoalCheckpoint,
	failureReason: string | null,
): GoalCheckpoint {
	const recovery = checkpoint.recovery;
	const failureClassification =
		failureReason === null ? undefined : classifyGoalFailure(failureReason).classification;
	const unknownInflight =
		recovery?.lastClassification === "recoverable_unknown_inflight" ||
		failureClassification === "recoverable_unknown_inflight";
	if (!unknownInflight) return clearGoalRecovery(checkpoint);
	return {
		...checkpoint,
		recovery: {
			attempts: 0,
			lastClassification: "recoverable_unknown_inflight",
			lastReason: clampReason(recovery?.lastReason ?? failureReason ?? "unknown_action_outcome"),
			pending: false,
		},
		updatedAt: new Date().toISOString(),
	};
}
