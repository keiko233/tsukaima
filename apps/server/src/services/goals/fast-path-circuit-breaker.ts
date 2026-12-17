import type { FastPathPolicy, GoalCheckpoint } from "@tsukaima/contracts";
import type { FastPathRunResult } from "./fast-path-runner.ts";
import type { GoalStepOutcome } from "./goal-adapter.ts";

const DEFAULT_CIRCUIT_COOLDOWN_MS = 180_000;
const DEFAULT_EMA_ALPHA = 0.35;
const DEFAULT_MAIN_LLM_LATENCY_MS = 4_000;
const MIN_SAMPLES_BEFORE_TRIP = 3;

export interface FastPathCircuitBreakerOptions {
	readonly alpha?: number | undefined;
	readonly cooldownMs?: number | undefined;
	readonly defaultMainLlmLatencyMs?: number | undefined;
	readonly now?: (() => number) | undefined;
}

export class FastPathCircuitBreaker {
	private readonly alpha: number;
	private readonly cooldownMs: number;
	private escalationRateEma = 0;
	private fastLatencyEmaMs = 0;
	private hasMainSample = false;
	private mainLlmLatencyEmaMs: number;
	private readonly now: () => number;
	private openUntilMs: number | undefined;
	private sampleCount = 0;

	constructor(options?: FastPathCircuitBreakerOptions) {
		this.alpha = Math.min(1, Math.max(0.05, options?.alpha ?? DEFAULT_EMA_ALPHA));
		this.cooldownMs = Math.max(1_000, options?.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
		this.mainLlmLatencyEmaMs = Math.max(
			1,
			options?.defaultMainLlmLatencyMs ?? DEFAULT_MAIN_LLM_LATENCY_MS,
		);
		this.now = options?.now ?? Date.now;
	}

	recordMainLlmLatency(elapsedMs: number): void {
		const clamped = Math.max(1, elapsedMs);
		this.mainLlmLatencyEmaMs = this.hasMainSample
			? this.alpha * clamped + (1 - this.alpha) * this.mainLlmLatencyEmaMs
			: clamped;
		this.hasMainSample = true;
	}

	isOpen(): boolean {
		if (this.openUntilMs === undefined) return false;
		if (this.now() < this.openUntilMs) return true;
		this.openUntilMs = undefined;
		this.sampleCount = 0;
		this.fastLatencyEmaMs = 0;
		this.escalationRateEma = 0;
		return false;
	}

	recordFastStepOutcome(input: {
		readonly escalated: boolean;
		readonly latencyMs: number;
		readonly policy: FastPathPolicy;
	}): void {
		const latency = Math.max(0, input.latencyMs);
		const esc = input.escalated ? 1 : 0;
		this.fastLatencyEmaMs =
			this.sampleCount === 0
				? latency
				: this.alpha * latency + (1 - this.alpha) * this.fastLatencyEmaMs;
		this.escalationRateEma =
			this.sampleCount === 0 ? esc : this.alpha * esc + (1 - this.alpha) * this.escalationRateEma;
		this.sampleCount += 1;
		if (this.sampleCount < MIN_SAMPLES_BEFORE_TRIP) return;
		const latencyLimit = input.policy.emaLatencyToMainLlmRatioBreak * this.mainLlmLatencyEmaMs;
		if (
			this.fastLatencyEmaMs >= latencyLimit ||
			this.escalationRateEma >= input.policy.emaEscalationRateBreak
		) {
			this.openUntilMs = this.now() + this.cooldownMs;
		}
	}

	snapshot() {
		return {
			escalationRateEma: this.escalationRateEma,
			fastLatencyEmaMs: this.fastLatencyEmaMs,
			isOpen: this.isOpen(),
			mainLlmLatencyEmaMs: this.mainLlmLatencyEmaMs,
			sampleCount: this.sampleCount,
		};
	}
}

export function mapFastPathRunToGoalOutcome(
	fastResult: FastPathRunResult,
	pauseOnHumanTakeover: boolean,
): GoalStepOutcome {
	const actionsDelta = 1 + fastResult.actionsDispatched;
	const stepsTail =
		fastResult.stepDigests.length > 0
			? `, steps=${fastResult.stepDigests.slice(-3).join(" -> ")}`
			: "";
	const detailPart = fastResult.detail === undefined ? "" : `, detail=${fastResult.detail}`;
	const checkpoint: GoalCheckpoint = {
		...fastResult.checkpoint,
		lastReason: `fast_path:${fastResult.exitReason}`,
		note: `[FAST_PATH_OUTCOME: reason=${fastResult.exitReason}, actions=${fastResult.actionsDispatched}${detailPart}${stepsTail}]`.slice(
			0,
			1_024,
		),
		sideEffectPending: false,
		updatedAt: new Date().toISOString(),
	};
	const fastPathUsage = {
		fastPathStepsDelta: fastResult.actionsDispatched,
		fastPathTurnsDelta: fastResult.fastCallsMade,
	};

	if (fastResult.exitReason === "SUBGOAL_COMPLETED") {
		return {
			actionsDelta,
			checkpoint,
			costDeltaUsd: fastResult.costDeltaUsd,
			...fastPathUsage,
			kind: "continue",
			nextRunAfterMs: 150,
			stage: "verifying_subgoal",
			stagnantObservations: 0,
			summary: `fast_path:SUBGOAL_COMPLETED (${fastResult.actionsDispatched} actions)`,
		};
	}
	if (fastResult.exitReason === "USER_PHYSICAL_PREEMPTED") {
		return pauseOnHumanTakeover
			? {
					actionsDelta,
					checkpoint,
					costDeltaUsd: fastResult.costDeltaUsd,
					...fastPathUsage,
					kind: "pause",
					reason: "fast_path:USER_PHYSICAL_PREEMPTED",
				}
			: {
					actionsDelta,
					checkpoint,
					costDeltaUsd: fastResult.costDeltaUsd,
					...fastPathUsage,
					kind: "needs_attention",
					reason: "fast_path:USER_PHYSICAL_PREEMPTED",
					stagnantObservations: 0,
				};
	}
	if (
		fastResult.exitReason === "RISK_CONFIRMATION_REQUIRED" ||
		fastResult.exitReason === "KEY_ENTER_UNWHITELISTED_BLOCKED"
	) {
		return {
			actionsDelta,
			checkpoint,
			costDeltaUsd: fastResult.costDeltaUsd,
			...fastPathUsage,
			kind: "needs_attention",
			reason:
				fastResult.detail === undefined
					? `fast_path:${fastResult.exitReason}`
					: `fast_path:${fastResult.exitReason}:${fastResult.detail}`,
			stagnantObservations: 0,
		};
	}
	return {
		actionsDelta,
		checkpoint,
		costDeltaUsd: fastResult.costDeltaUsd,
		...fastPathUsage,
		kind: "continue",
		nextRunAfterMs: 150,
		stage: "operating",
		stagnantObservations: 0,
		summary: `fast_path:${fastResult.exitReason}`,
	};
}
