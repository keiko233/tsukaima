export interface ActionAgeGateConfig {
	readonly clockSkewToleranceMs: number;
	readonly maxActionAgeMs: number;
}

export interface ActionAgeDecision {
	readonly ageMs: number;
	readonly allowed: boolean;
	readonly reason?: "stale_action" | "future_clock_skew" | undefined;
}

export interface ActionAgeStats {
	readonly acceptedCount: number;
	readonly maxObservedAgeMs: number;
	readonly rejectedClockSkewCount: number;
	readonly rejectedStaleCount: number;
}

const DEFAULT_CONFIG: ActionAgeGateConfig = {
	clockSkewToleranceMs: 25,
	maxActionAgeMs: 450,
};

/**
 * Monotonic Action Age gate (A_i = t_apply - t_obs) inspired by TORSI / Realtime-Bench.
 * Prevents stale VLM action chunks from executing under live-clock drift.
 */
export class ActionAgeGate {
	private readonly config: ActionAgeGateConfig;
	private acceptedCount = 0;
	private rejectedStaleCount = 0;
	private rejectedClockSkewCount = 0;
	private maxObservedAgeMs = 0;

	constructor(config: Partial<ActionAgeGateConfig> = {}) {
		this.config = {
			clockSkewToleranceMs: config.clockSkewToleranceMs ?? DEFAULT_CONFIG.clockSkewToleranceMs,
			maxActionAgeMs: config.maxActionAgeMs ?? DEFAULT_CONFIG.maxActionAgeMs,
		};
	}

	evaluate(obsMonoMs: number, applyMonoMs: number): ActionAgeDecision {
		if (!Number.isFinite(obsMonoMs) || !Number.isFinite(applyMonoMs)) {
			this.rejectedClockSkewCount += 1;
			return {
				ageMs: Number.NaN,
				allowed: false,
				reason: "future_clock_skew",
			};
		}

		const rawAgeMs = applyMonoMs - obsMonoMs;
		if (rawAgeMs < -this.config.clockSkewToleranceMs) {
			this.rejectedClockSkewCount += 1;
			return {
				ageMs: rawAgeMs,
				allowed: false,
				reason: "future_clock_skew",
			};
		}

		const clampedAgeMs = Math.max(0, rawAgeMs);
		if (clampedAgeMs > this.maxObservedAgeMs) {
			this.maxObservedAgeMs = clampedAgeMs;
		}

		if (clampedAgeMs > this.config.maxActionAgeMs) {
			this.rejectedStaleCount += 1;
			return {
				ageMs: clampedAgeMs,
				allowed: false,
				reason: "stale_action",
			};
		}

		this.acceptedCount += 1;
		return {
			ageMs: clampedAgeMs,
			allowed: true,
		};
	}

	getStats(): ActionAgeStats {
		return {
			acceptedCount: this.acceptedCount,
			maxObservedAgeMs: this.maxObservedAgeMs,
			rejectedClockSkewCount: this.rejectedClockSkewCount,
			rejectedStaleCount: this.rejectedStaleCount,
		};
	}
}
