import {
	type GlobalDimOverlayVetoConfig,
	GlobalDimOverlayVetoConfigSchema,
	type ReflexAction,
	type ReflexRule,
	ReflexRuleSchema,
} from "@tsukaima/contracts";

export interface ReflexFrameSample {
	readonly borderLumaMean: number;
	readonly capturedAtMonoMs: number;
	readonly frameDeltaRatio: number;
	readonly frameSeq: number;
	readonly hostModalOccluded?: boolean | undefined;
	readonly planeId?: string | undefined;
	readonly roiMetricsByRuleId: Readonly<Record<string, number>>;
	readonly surfaceEpoch: string;
}

export interface ReflexFireDecision {
	readonly actions: readonly ReflexAction[];
	readonly ruleId: string;
}

export interface ReflexEvaluationResult {
	readonly abortedBySceneChange: boolean;
	readonly fired: readonly ReflexFireDecision[];
	readonly vetoReason?:
		| "stale_frame"
		| "duplicate_frame_seq"
		| "global_dim_overlay"
		| "host_modal_occluded"
		| "plane_id_mismatch"
		| "scene_change_abort"
		| "surface_epoch_mismatch"
		| undefined;
}

interface RuleRuntimeState {
	consecutiveHits: number;
	lastFiredMonoMs: number;
	rule: ReflexRule;
}

/**
 * Deterministic bounded local reflex engine (AutoPILOT / OSGuard v2).
 * Enforces hysteresis, cooldown, monotonic frame freshness, planeId isolation,
 * per-frame pointerId/key conflict deduplication, scene-change abort
 * (>= 50% delta held 3 frames), and upward-anchored Global Dim / Overlay Veto
 * resistant to slow-ramp EMA dimming attacks.
 */
export class ReflexRuleEngine {
	private readonly vetoConfig: GlobalDimOverlayVetoConfig;
	private readonly boundPlaneId: string | undefined;
	private readonly rules = new Map<string, RuleRuntimeState>();
	private emaBorderLuma: number | null = null;
	private anchorBorderLuma: number | null = null;
	private lastFrameSeq = -1;
	private highDeltaStreak = 0;

	constructor(
		vetoConfig?: Partial<GlobalDimOverlayVetoConfig> & { readonly planeId?: string | undefined },
	) {
		const { planeId, ...rest } = vetoConfig ?? {};
		this.boundPlaneId = planeId;
		this.vetoConfig = GlobalDimOverlayVetoConfigSchema.parse(rest);
	}

	registerRule(rawRule: ReflexRule): void {
		const rule = ReflexRuleSchema.parse(rawRule);
		if (this.boundPlaneId !== undefined && rule.planeId !== this.boundPlaneId) {
			throw new Error(
				`ReflexRule planeId (${rule.planeId}) mismatches engine planeId (${this.boundPlaneId})`,
			);
		}
		this.rules.set(rule.ruleId, {
			consecutiveHits: 0,
			lastFiredMonoMs: -Infinity,
			rule,
		});
	}

	unregisterRule(ruleId: string): void {
		this.rules.delete(ruleId);
	}

	/**
	 * Clears active rules and delta streak while intentionally retaining the
	 * luminance anchor so an overlay appearing immediately after a scene-change
	 * abort cannot poison baseline luminance downward.
	 */
	clearRules(): void {
		this.rules.clear();
		this.highDeltaStreak = 0;
	}

	resetLuminanceBaseline(): void {
		this.emaBorderLuma = null;
		this.anchorBorderLuma = null;
	}

	evaluateFrame(sample: ReflexFrameSample, nowMonoMs: number): ReflexEvaluationResult {
		if (sample.frameSeq <= this.lastFrameSeq) {
			return { abortedBySceneChange: false, fired: [], vetoReason: "duplicate_frame_seq" };
		}
		this.lastFrameSeq = sample.frameSeq;

		if (
			this.boundPlaneId !== undefined &&
			sample.planeId !== undefined &&
			sample.planeId !== this.boundPlaneId
		) {
			this.resetStreaks();
			return { abortedBySceneChange: false, fired: [], vetoReason: "plane_id_mismatch" };
		}

		if (sample.hostModalOccluded) {
			this.resetStreaks();
			return { abortedBySceneChange: false, fired: [], vetoReason: "host_modal_occluded" };
		}

		if (sample.frameDeltaRatio >= this.vetoConfig.sceneAbortDeltaThreshold) {
			this.highDeltaStreak += 1;
		} else {
			this.highDeltaStreak = 0;
		}
		if (this.highDeltaStreak >= this.vetoConfig.sceneAbortFrames) {
			this.clearRules();
			return { abortedBySceneChange: true, fired: [], vetoReason: "scene_change_abort" };
		}

		// Upward-anchored Global Dim / Overlay Veto:
		// Evaluates border luminance drop against max(anchorBorderLuma, emaBorderLuma)
		// so gradual multi-frame fade-in overlays (e.g. r=0.97 per frame) cannot
		// drag the reference downward below maxBorderLumaDropRatio.
		if (this.vetoConfig.enabled && Number.isFinite(sample.borderLumaMean)) {
			if (this.emaBorderLuma === null || this.anchorBorderLuma === null) {
				this.emaBorderLuma = sample.borderLumaMean;
				this.anchorBorderLuma = sample.borderLumaMean;
			} else {
				const referenceLuma = Math.max(this.anchorBorderLuma, this.emaBorderLuma);
				if (referenceLuma > 10) {
					const dropRatio = (referenceLuma - sample.borderLumaMean) / referenceLuma;
					if (dropRatio >= this.vetoConfig.maxBorderLumaDropRatio) {
						this.resetStreaks();
						return { abortedBySceneChange: false, fired: [], vetoReason: "global_dim_overlay" };
					}
				}
				this.emaBorderLuma = this.emaBorderLuma * 0.9 + sample.borderLumaMean * 0.1;
				if (sample.borderLumaMean > this.anchorBorderLuma) {
					this.anchorBorderLuma = this.anchorBorderLuma * 0.5 + sample.borderLumaMean * 0.5;
				}
			}
		}

		const fired: ReflexFireDecision[] = [];
		const usedPointerIds = new Set<number>();
		const usedKeys = new Set<string>();
		let sawStale = false;
		let sawEpochMismatch = false;
		let sawPlaneMismatch = false;

		const rawFrameAgeMs = nowMonoMs - sample.capturedAtMonoMs;
		const hasFutureClockSkew =
			!Number.isFinite(rawFrameAgeMs) || rawFrameAgeMs < -this.vetoConfig.clockSkewToleranceMs;

		for (const entry of this.rules.values()) {
			const { rule } = entry;
			if (sample.planeId !== undefined && rule.planeId !== sample.planeId) {
				entry.consecutiveHits = 0;
				sawPlaneMismatch = true;
				continue;
			}
			if (rule.surfaceEpoch !== sample.surfaceEpoch) {
				entry.consecutiveHits = 0;
				sawEpochMismatch = true;
				continue;
			}

			if (hasFutureClockSkew || Math.max(0, rawFrameAgeMs) > rule.maxFrameAgeMs) {
				entry.consecutiveHits = 0;
				sawStale = true;
				continue;
			}

			const metricValue = sample.roiMetricsByRuleId[rule.ruleId];
			if (metricValue === undefined || !matchesTrigger(metricValue, rule.trigger)) {
				entry.consecutiveHits = 0;
				continue;
			}

			entry.consecutiveHits += 1;
			if (
				entry.consecutiveHits >= rule.hysteresisFrames &&
				nowMonoMs - entry.lastFiredMonoMs >= rule.cooldownMs
			) {
				const nonConflictingActions = rule.actions.filter((act) => {
					if (act.op === "tap") {
						return !usedPointerIds.has(act.pointerId);
					}
					return !usedKeys.has(act.key.toLowerCase());
				});
				if (nonConflictingActions.length === 0) {
					continue;
				}
				for (const act of nonConflictingActions) {
					if (act.op === "tap") {
						usedPointerIds.add(act.pointerId);
					} else {
						usedKeys.add(act.key.toLowerCase());
					}
				}
				entry.lastFiredMonoMs = nowMonoMs;
				entry.consecutiveHits = 0;
				fired.push({
					actions: nonConflictingActions,
					ruleId: rule.ruleId,
				});
			}
		}

		if (fired.length === 0 && sawStale) {
			return { abortedBySceneChange: false, fired, vetoReason: "stale_frame" };
		}
		if (fired.length === 0 && sawPlaneMismatch) {
			return { abortedBySceneChange: false, fired, vetoReason: "plane_id_mismatch" };
		}
		if (fired.length === 0 && sawEpochMismatch && this.rules.size > 0) {
			return { abortedBySceneChange: false, fired, vetoReason: "surface_epoch_mismatch" };
		}

		return { abortedBySceneChange: false, fired };
	}

	private resetStreaks(): void {
		for (const entry of this.rules.values()) {
			entry.consecutiveHits = 0;
		}
	}
}

function matchesTrigger(value: number, trigger: ReflexRule["trigger"]): boolean {
	switch (trigger.comparator) {
		case "gte":
			return value >= trigger.threshold;
		case "lte":
			return value <= trigger.threshold;
		case "gt":
			return value > trigger.threshold;
		case "lt":
			return value < trigger.threshold;
	}
}
