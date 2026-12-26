import type { SurfaceControlMode } from "@tsukaima/contracts";

export interface RealtimeCadenceDecision {
	readonly bypassUiQuiescence: boolean;
	readonly observationIntervalMs: number;
	readonly sliceCountPerTick: number;
	readonly sliceMs: number;
	readonly useSparseReact: boolean;
}

export interface RealtimeCadenceConfig {
	readonly realtimeObservationIntervalMs: number;
	readonly realtimeSliceMs: number;
	readonly sparseReactSteadyDeltaMax: number;
	readonly transactionalObservationIntervalMs: number;
}

const DEFAULT_CADENCE_CONFIG: RealtimeCadenceConfig = {
	realtimeObservationIntervalMs: 200,
	realtimeSliceMs: 33,
	sparseReactSteadyDeltaMax: 0.02,
	transactionalObservationIntervalMs: 1_000,
};

/**
 * 5 Hz (200ms) observation cadence with 6x33ms slices in realtime_canvas (Lumine),
 * bypassing ui-quiescence waits and enabling Game-TARS Sparse ReAct on steady ticks.
 */
export class RealtimeCadenceController {
	private readonly config: RealtimeCadenceConfig;

	constructor(config: Partial<RealtimeCadenceConfig> = {}) {
		this.config = {
			realtimeObservationIntervalMs:
				config.realtimeObservationIntervalMs ??
				DEFAULT_CADENCE_CONFIG.realtimeObservationIntervalMs,
			realtimeSliceMs: config.realtimeSliceMs ?? DEFAULT_CADENCE_CONFIG.realtimeSliceMs,
			sparseReactSteadyDeltaMax:
				config.sparseReactSteadyDeltaMax ?? DEFAULT_CADENCE_CONFIG.sparseReactSteadyDeltaMax,
			transactionalObservationIntervalMs:
				config.transactionalObservationIntervalMs ??
				DEFAULT_CADENCE_CONFIG.transactionalObservationIntervalMs,
		};
	}

	resolveCadence(
		mode: SurfaceControlMode,
		frameDeltaRatio: number,
		hasPendingUrgentEvent = false,
	): RealtimeCadenceDecision {
		if (mode === "realtime_canvas") {
			const sliceCountPerTick = Math.max(
				1,
				Math.floor(this.config.realtimeObservationIntervalMs / this.config.realtimeSliceMs),
			);
			const useSparseReact =
				!hasPendingUrgentEvent && frameDeltaRatio <= this.config.sparseReactSteadyDeltaMax;
			return {
				bypassUiQuiescence: true,
				observationIntervalMs: this.config.realtimeObservationIntervalMs,
				sliceCountPerTick,
				sliceMs: this.config.realtimeSliceMs,
				useSparseReact,
			};
		}

		return {
			bypassUiQuiescence: false,
			observationIntervalMs: this.config.transactionalObservationIntervalMs,
			sliceCountPerTick: 1,
			sliceMs: this.config.realtimeSliceMs,
			useSparseReact: false,
		};
	}
}
