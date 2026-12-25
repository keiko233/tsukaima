import type { SurfaceControlMode } from "@tsukaima/contracts";

/**
 * [LITERATURE-FIRST] Realtime Canvas Cadence Controller (ADR 0018).
 *
 * Grounded in Lumine (arXiv:2511.08892) and AutoPILOT (arXiv:2611.28202v1):
 * - In `realtime_canvas`, bypasses `waitForUiQuiescence` (preventing 2,500ms animated-canvas
 *   deadlocks) and drives a fixed 5 Hz (200ms) wall-clock observation ticker with event burst.
 * - Outside `realtime_canvas`, automatically restores `waitForUiQuiescence` and 1 FPS `FrameDeltaGate`.
 */

export const REALTIME_CANVAS_CADENCE_MS = 200; // 5 Hz (Lumine human-reaction alignment)
export const REALTIME_CANVAS_BURST_MIN_MS = 66; // ~15 Hz cap during reflex/scene-change burst
export const TRANSACTIONAL_FRAME_MIN_MS = 1_000; // 1 FPS FrameDeltaGate default

export interface CadencePolicySnapshot {
	readonly bypassUiQuiescence: boolean;
	readonly minFrameIntervalMs: number;
	readonly mode: SurfaceControlMode;
	readonly skipA11yTreeOnAnimatedCanvas: boolean;
}

export function resolveCadencePolicy(mode: SurfaceControlMode): CadencePolicySnapshot {
	if (mode === "realtime_canvas") {
		return {
			bypassUiQuiescence: true,
			minFrameIntervalMs: REALTIME_CANVAS_CADENCE_MS,
			mode,
			skipA11yTreeOnAnimatedCanvas: true,
		};
	}
	return {
		bypassUiQuiescence: false,
		minFrameIntervalMs: TRANSACTIONAL_FRAME_MIN_MS,
		mode,
		skipA11yTreeOnAnimatedCanvas: false,
	};
}

export class RealtimeCadenceController {
	#lastEmitMonoMs: number | undefined;
	#mode: SurfaceControlMode;

	constructor(initialMode: SurfaceControlMode = "gui_transactional") {
		this.#mode = initialMode;
	}

	get mode(): SurfaceControlMode {
		return this.#mode;
	}

	setMode(nextMode: SurfaceControlMode): CadencePolicySnapshot {
		this.#mode = nextMode;
		return this.policy();
	}

	policy(): CadencePolicySnapshot {
		return resolveCadencePolicy(this.#mode);
	}

	shouldEmitFrame(input: {
		readonly burstEvent?: boolean | undefined;
		readonly nowMonoMs: number;
	}): boolean {
		if (this.#lastEmitMonoMs === undefined) {
			this.#lastEmitMonoMs = input.nowMonoMs;
			return true;
		}
		const elapsed = input.nowMonoMs - this.#lastEmitMonoMs;
		const minInterval =
			this.#mode === "realtime_canvas"
				? input.burstEvent === true
					? REALTIME_CANVAS_BURST_MIN_MS
					: REALTIME_CANVAS_CADENCE_MS
				: TRANSACTIONAL_FRAME_MIN_MS;
		if (elapsed >= minInterval) {
			this.#lastEmitMonoMs = input.nowMonoMs;
			return true;
		}
		return false;
	}
}
