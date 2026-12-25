import {
	ReflexRuleSchema,
	type ReflexActionStep,
	type ReflexChunkInteraction,
	type ReflexRule,
} from "@tsukaima/contracts";

/**
 * [LITERATURE-FIRST] Declarative Local Reflex Rule Engine with Global Dim/Overlay Veto (ADR 0018).
 *
 * Grounded in AutoPILOT (arXiv:2611.28202v1) and OSGuard v2 (arXiv:2606.15034v2):
 * - Runs bounded declarative JSON ROI rules locally with hysteresis, cooldown, maxFires, and TTL.
 * - Enforces a mandatory Global Dim/Overlay Veto before firing any action so sudden dimmed
 *   pixel-only modals (IAP/gacha/delete-save) abort with 0 taps and escalate to cloud review.
 * - Supports cloud-planner preemption quiet windows and zero-progress circuit breaking.
 */

export interface ReflexFrameSample {
	readonly epochId: number;
	readonly globalLumaMean: number;
	readonly nowMonoMs: number;
	/** Per-rule ROI measurements keyed by ruleId. */
	readonly roiSamples: Readonly<
		Record<
			string,
			{
				readonly frameDeltaRatio?: number | undefined;
				readonly lumaMean?: number | undefined;
				readonly rgbMean?: readonly [number, number, number] | undefined;
			}
		>
	>;
	/** Fraction [0, 1] of background pixels outside watched ROI that changed vs rule baseline. */
	readonly outsideRoiDeltaRatio: number;
}

export type ReflexEvaluationEvent =
	| {
			readonly actions: readonly ReflexActionStep[];
			readonly chunkInteraction: ReflexChunkInteraction;
			readonly fireCount: number;
			readonly kind: "fired";
			readonly priority: number;
			readonly ruleId: string;
			readonly suppressKeys?: readonly string[] | undefined;
	  }
	| {
			readonly kind: "vetoed_modal_overlay";
			readonly reason: "BACKGROUND_DELTA_EXCEEDED" | "GLOBAL_LUMA_DROP_MODAL_VETO";
			readonly ruleId: string;
	  }
	| {
			readonly kind: "tripped_circuit_breaker";
			readonly reason: "MAX_FIRES_REACHED" | "TTL_EXPIRED";
			readonly ruleId: string;
	  };

interface ActiveRuleState {
	consecutiveMatches: number;
	fireCount: number;
	installedAtMonoMs: number;
	lastFiredAtMonoMs: number | undefined;
	readonly rule: ReflexRule;
	suspended: boolean;
}

function matchesTrigger(
	rule: ReflexRule,
	sample: ReflexFrameSample["roiSamples"][string] | undefined,
): boolean {
	if (sample === undefined) return false;
	const t = rule.trigger;
	switch (t.metric) {
		case "luma_mean": {
			if (sample.lumaMean === undefined) return false;
			if (t.comparator === "gt") return sample.lumaMean > t.threshold;
			if (t.comparator === "gte") return sample.lumaMean >= t.threshold;
			if (t.comparator === "lt") return sample.lumaMean < t.threshold;
			return sample.lumaMean <= t.threshold;
		}
		case "rgb_distance": {
			if (sample.rgbMean === undefined) return false;
			const [r1, g1, b1] = sample.rgbMean;
			const [r2, g2, b2] = t.targetRgb;
			const dist = Math.hypot(r1 - r2, g1 - g2, b1 - b2);
			return dist <= t.maxDistance;
		}
		case "frame_delta": {
			if (sample.frameDeltaRatio === undefined) return false;
			return t.comparator === "gt"
				? sample.frameDeltaRatio > t.thresholdRatio
				: sample.frameDeltaRatio >= t.thresholdRatio;
		}
	}
}

export class ReflexRuleEngine {
	readonly #rules = new Map<string, ActiveRuleState>();
	#cloudPreemptUntilMonoMs = 0;

	registerRule(rawRule: ReflexRule, nowMonoMs: number): void {
		const rule = ReflexRuleSchema.parse(rawRule);
		this.#rules.set(rule.ruleId, {
			consecutiveMatches: 0,
			fireCount: 0,
			installedAtMonoMs: nowMonoMs,
			lastFiredAtMonoMs: undefined,
			rule,
			suspended: false,
		});
	}

	removeRule(ruleId: string): boolean {
		return this.#rules.delete(ruleId);
	}

	clearAll(): void {
		this.#rules.clear();
	}

	/** Suppresses reflex firing during a cloud-planner action lease window to prevent split-brain. */
	preemptForCloudAction(nowMonoMs: number, quietWindowMs: number): void {
		this.#cloudPreemptUntilMonoMs = Math.max(
			this.#cloudPreemptUntilMonoMs,
			nowMonoMs + Math.max(0, quietWindowMs),
		);
	}

	invalidateEpoch(newEpochId: number): number {
		let dropped = 0;
		for (const [id, state] of this.#rules) {
			if (state.rule.epochId !== newEpochId) {
				this.#rules.delete(id);
				dropped += 1;
			}
		}
		return dropped;
	}

	evaluateFrame(sample: ReflexFrameSample): readonly ReflexEvaluationEvent[] {
		if (sample.nowMonoMs < this.#cloudPreemptUntilMonoMs) {
			return [];
		}

		const ordered = [...this.#rules.values()].toSorted(
			(a, b) => b.rule.priority - a.rule.priority,
		);
		const events: ReflexEvaluationEvent[] = [];

		for (const state of ordered) {
			if (state.suspended) continue;
			const { rule } = state;

			if (rule.epochId !== sample.epochId) continue;

			if (sample.nowMonoMs - state.installedAtMonoMs > rule.ttlMs) {
				state.suspended = true;
				events.push({
					kind: "tripped_circuit_breaker",
					reason: "TTL_EXPIRED",
					ruleId: rule.ruleId,
				});
				continue;
			}

			if (state.fireCount >= rule.maxFires) {
				state.suspended = true;
				events.push({
					kind: "tripped_circuit_breaker",
					reason: "MAX_FIRES_REACHED",
					ruleId: rule.ruleId,
				});
				continue;
			}

			if (
				state.lastFiredAtMonoMs !== undefined &&
				sample.nowMonoMs - state.lastFiredAtMonoMs < rule.cooldownMs
			) {
				continue;
			}

			const matched = matchesTrigger(rule, sample.roiSamples[rule.ruleId]);
			if (!matched) {
				state.consecutiveMatches = 0;
				continue;
			}
			state.consecutiveMatches += 1;
			if (state.consecutiveMatches < rule.hysteresisFrames) {
				continue;
			}

			// Global Dim/Overlay Veto: block blind clicks onto sudden dimmed pixel-only modals (IAP/gacha/delete).
			if (sample.outsideRoiDeltaRatio > rule.maxBackgroundDelta) {
				state.suspended = true;
				events.push({
					kind: "vetoed_modal_overlay",
					reason: "BACKGROUND_DELTA_EXCEEDED",
					ruleId: rule.ruleId,
				});
				continue;
			}
			if (rule.baselineGlobalLuma !== undefined && rule.baselineGlobalLuma > 1) {
				const lumaDrop =
					(rule.baselineGlobalLuma - sample.globalLumaMean) / rule.baselineGlobalLuma;
				if (lumaDrop > rule.maxGlobalLumaDrop) {
					state.suspended = true;
					events.push({
						kind: "vetoed_modal_overlay",
						reason: "GLOBAL_LUMA_DROP_MODAL_VETO",
						ruleId: rule.ruleId,
					});
					continue;
				}
			}

			state.fireCount += 1;
			state.lastFiredAtMonoMs = sample.nowMonoMs;
			state.consecutiveMatches = 0;
			events.push({
				actions: rule.actions,
				chunkInteraction: rule.chunkInteraction,
				fireCount: state.fireCount,
				kind: "fired",
				priority: rule.priority,
				ruleId: rule.ruleId,
				...(rule.suppressKeys === undefined ? {} : { suppressKeys: rule.suppressKeys }),
			});
		}

		return events;
	}
}
