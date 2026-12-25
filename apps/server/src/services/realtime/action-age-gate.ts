/**
 * [LITERATURE-FIRST] Single-Clock Monotonic ActionAgeGate (ADR 0018).
 *
 * Grounded in TORSI / Live Clock (arXiv:2610.20665) and Realtime-Bench (arXiv:2610.22155v4):
 * computes `age = deviceNowMonoMs - obsMonoMs` strictly on the local monotonic clock
 * so NTP wall-clock skew cannot cause negative-age bypasses or false lockouts.
 */

export interface ActionAgeCheckInput {
	readonly deviceNowMonoMs: number;
	readonly maxAgeMs: number;
	readonly obsMonoMs: number;
	readonly sliceOffsetMs?: number | undefined;
}

export type ActionAgeCheckResult =
	| {
			readonly ageMs: number;
			readonly ok: true;
	  }
	| {
			readonly ageMs: number;
			readonly ok: false;
			readonly reason: "FORGED_FUTURE_TIMESTAMP" | "STALE_OBSERVATION";
	  };

export interface ActionAgeStats {
	readonly accepted: number;
	readonly droppedFuture: number;
	readonly droppedStale: number;
	readonly maxObservedAgeMs: number;
}

export function evaluateActionAge(input: ActionAgeCheckInput): ActionAgeCheckResult {
	if (
		!Number.isFinite(input.deviceNowMonoMs) ||
		!Number.isFinite(input.obsMonoMs) ||
		!Number.isFinite(input.maxAgeMs)
	) {
		return { ageMs: Number.POSITIVE_INFINITY, ok: false, reason: "STALE_OBSERVATION" };
	}
	const ageMs = input.deviceNowMonoMs - input.obsMonoMs;
	if (ageMs < 0) {
		return { ageMs, ok: false, reason: "FORGED_FUTURE_TIMESTAMP" };
	}
	const effectiveBudgetMs = Math.max(0, input.maxAgeMs) + Math.max(0, input.sliceOffsetMs ?? 0);
	if (ageMs > effectiveBudgetMs) {
		return { ageMs, ok: false, reason: "STALE_OBSERVATION" };
	}
	return { ageMs, ok: true };
}

export class ActionAgeGate {
	#accepted = 0;
	#droppedFuture = 0;
	#droppedStale = 0;
	#maxObservedAgeMs = 0;

	check(input: ActionAgeCheckInput): ActionAgeCheckResult {
		const res = evaluateActionAge(input);
		if (res.ok) {
			this.#accepted += 1;
			if (res.ageMs > this.#maxObservedAgeMs) {
				this.#maxObservedAgeMs = res.ageMs;
			}
		} else if (res.reason === "FORGED_FUTURE_TIMESTAMP") {
			this.#droppedFuture += 1;
		} else {
			this.#droppedStale += 1;
		}
		return res;
	}

	stats(): ActionAgeStats {
		return {
			accepted: this.#accepted,
			droppedFuture: this.#droppedFuture,
			droppedStale: this.#droppedStale,
			maxObservedAgeMs: this.#maxObservedAgeMs,
		};
	}

	resetStats(): void {
		this.#accepted = 0;
		this.#droppedFuture = 0;
		this.#droppedStale = 0;
		this.#maxObservedAgeMs = 0;
	}
}
