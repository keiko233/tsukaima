import {
	type PlaneCapabilities,
	type SignedDowngradeToken,
	type SurfaceControlMode,
	type SurfaceModeSource,
	type SurfaceModeState,
	type SurfaceModeTransitionRecord,
	type SurfaceTelemetrySnapshot,
	compareSurfaceModes,
	maxSurfaceMode,
	resolvePlaneBindingStatus,
} from "@tsukaima/contracts";

export interface DowngradeTokenVerifier {
	verify(token: SignedDowngradeToken): boolean;
}

export interface TelemetryClassificationResult {
	readonly mode: SurfaceControlMode;
	readonly reason: string;
	readonly vetoedByNegativeSignal: boolean;
}

export interface SurfaceModeEvaluationInput {
	readonly capabilities?: PlaneCapabilities | undefined;
	readonly declaredMode?: SurfaceControlMode | undefined;
	readonly heldInputCount?: number | undefined;
	readonly telemetry: SurfaceTelemetrySnapshot;
}

const OPAQUE_BLINDSPOT_MIN_COVERAGE = 0.1;
const HIGH_COVERAGE_OPAQUE_CANVAS_MIN = 0.5;
const OPAQUE_BLINDSPOT_MAX_A11Y_NODES = 2;
const RICH_A11Y_NODE_THRESHOLD = 5;
const CAUSAL_VISUAL_DELTA_MIN = 0.04;
const DYNAMIC_FRAME_DELTA_THRESHOLD = 0.08;
const MAX_TRACKED_EPOCH_LATCHES = 32;
const MAX_CONSUMED_NONCES = 256;

function hasCausalInputVisualResponse(telemetry: SurfaceTelemetrySnapshot): boolean {
	const causalVisualDelta = telemetry.postInputFrameDeltaRatio - telemetry.baselineFrameDeltaRatio;
	return (
		(telemetry.inputTriggeredVisualDelta || causalVisualDelta >= CAUSAL_VISUAL_DELTA_MIN) &&
		telemetry.deltaA11yNodesAfterInput === 0
	);
}

/**
 * Application-agnostic negative OS vetoers preventing passive video players,
 * audio players, and full-screen terminals from falsely locking into
 * realtime_canvas, without falsely vetoing sideloaded interactive canvases
 * that play audio over USAGE_MEDIA.
 */
export function isVetoedByNegativeOsSignal(telemetry: SurfaceTelemetrySnapshot): boolean {
	if (telemetry.androidAppCategory === "game" || telemetry.hasPointerLock) {
		return false;
	}

	if (telemetry.osKind === "android" || telemetry.osKind === "waydroid_guest") {
		if (telemetry.androidAppCategory === "video" || telemetry.androidAppCategory === "audio") {
			return true;
		}
		if (telemetry.audioUsage === "media") {
			const hasInteractiveGraphicsEvidence =
				telemetry.hasRawGraphicsSurface &&
				telemetry.opaqueSurfaceCoverageRatio >= OPAQUE_BLINDSPOT_MIN_COVERAGE &&
				telemetry.a11yInteractiveNodeCount <= OPAQUE_BLINDSPOT_MAX_A11Y_NODES &&
				(telemetry.isImmersiveSticky || hasCausalInputVisualResponse(telemetry));
			if (!hasInteractiveGraphicsEvidence) {
				return true;
			}
		}
	}

	if (telemetry.osKind === "linux") {
		if (telemetry.foregroundOwnsPty && !telemetry.hasPointerLock) {
			return true;
		}
	}

	return false;
}

/**
 * Classifies surface control mode strictly from OS/runtime telemetry.
 * Zero hardcoded application names, package lists, or objective regexes.
 */
export function classifySurfaceTelemetry(
	telemetry: SurfaceTelemetrySnapshot,
): TelemetryClassificationResult {
	if (telemetry.androidAppCategory === "game" || telemetry.hasPointerLock) {
		return {
			mode: "realtime_canvas",
			reason: telemetry.hasPointerLock ? "pointer_lock_active" : "os_category_game",
			vetoedByNegativeSignal: false,
		};
	}

	if (isVetoedByNegativeOsSignal(telemetry)) {
		const mode: SurfaceControlMode =
			telemetry.osKind === "linux" && telemetry.foregroundOwnsPty
				? "hybrid_work"
				: "gui_interactive";
		return {
			mode,
			reason: "negative_os_veto",
			vetoedByNegativeSignal: true,
		};
	}

	const hasBlindspot =
		telemetry.hasRawGraphicsSurface &&
		telemetry.opaqueSurfaceCoverageRatio >= OPAQUE_BLINDSPOT_MIN_COVERAGE &&
		telemetry.a11yInteractiveNodeCount <= OPAQUE_BLINDSPOT_MAX_A11Y_NODES;

	const hasInputVisualCausality = hasCausalInputVisualResponse(telemetry);

	if (hasBlindspot) {
		const hasCorroborator =
			telemetry.audioUsage === "game" || telemetry.isImmersiveSticky || hasInputVisualCausality;
		if (hasCorroborator) {
			return {
				mode: "realtime_canvas",
				reason: "opaque_rendering_blindspot_triplet",
				vetoedByNegativeSignal: false,
			};
		}
	}

	if (
		telemetry.hasRawGraphicsSurface &&
		telemetry.opaqueSurfaceCoverageRatio >= HIGH_COVERAGE_OPAQUE_CANVAS_MIN &&
		hasInputVisualCausality
	) {
		return {
			mode: "realtime_canvas",
			reason: "opaque_canvas_input_causality",
			vetoedByNegativeSignal: false,
		};
	}

	if (
		telemetry.isFullscreen &&
		telemetry.a11yInteractiveNodeCount === 0 &&
		telemetry.frameDeltaRatio >= DYNAMIC_FRAME_DELTA_THRESHOLD &&
		hasInputVisualCausality
	) {
		return {
			mode: "realtime_canvas",
			reason: "causal_dynamic_fullscreen_canvas",
			vetoedByNegativeSignal: false,
		};
	}

	if (telemetry.a11yInteractiveNodeCount >= RICH_A11Y_NODE_THRESHOLD) {
		return {
			mode: "gui_interactive",
			reason: "rich_a11y_tree",
			vetoedByNegativeSignal: false,
		};
	}

	return {
		mode: "gui_interactive",
		reason: "default_interactive_surface",
		vetoedByNegativeSignal: false,
	};
}

/**
 * Monotonic lattice FSM:
 * cli_batch (0) < hybrid_work (1) < gui_interactive (2) < realtime_canvas (3)
 *
 * effectiveMode = max(declaredMode, telemetryMode, latchedEpochMode).
 * LLM declarations can only escalate; downgrades require a verified OS
 * surfaceEpoch change (with rich A11y and zero held inputs) or a verified
 * single-use nonce-bound signed external downgrade token.
 */
export class SurfaceControlModeFsm {
	private state: SurfaceModeState;
	private readonly transitions: SurfaceModeTransitionRecord[] = [];
	private readonly tokenVerifier: DowngradeTokenVerifier | undefined;
	private readonly epochLatches = new Map<string, SurfaceControlMode>();
	private readonly consumedDowngradeNonces = new Set<string>();

	constructor(options: {
		readonly initialMode?: SurfaceControlMode | undefined;
		readonly planeId: string;
		readonly surfaceEpoch: string;
		readonly tokenVerifier?: DowngradeTokenVerifier | undefined;
		readonly updatedAtMonoMs?: number | undefined;
	}) {
		if (!options.planeId || !options.surfaceEpoch) {
			throw new Error("SurfaceControlModeFsm requires non-empty planeId and surfaceEpoch");
		}
		const initialMode = options.initialMode ?? "gui_interactive";
		this.tokenVerifier = options.tokenVerifier;
		this.state = {
			effectiveMode: initialMode,
			latchedEpochMode: initialMode,
			modeSource: "telemetry",
			planeId: options.planeId,
			surfaceEpoch: options.surfaceEpoch,
			telemetryMode: initialMode,
			updatedAtMonoMs: options.updatedAtMonoMs ?? 0,
			vetoedByNegativeSignal: false,
		};
		this.rememberEpochLatch(options.surfaceEpoch, initialMode);
	}

	getState(): SurfaceModeState {
		return this.state;
	}

	getTransitions(): readonly SurfaceModeTransitionRecord[] {
		return this.transitions;
	}

	evaluate(input: SurfaceModeEvaluationInput): SurfaceModeState {
		const { telemetry, declaredMode, capabilities } = input;
		if (telemetry.planeId !== this.state.planeId) {
			throw new Error(
				`Telemetry planeId (${telemetry.planeId}) mismatches FSM planeId (${this.state.planeId})`,
			);
		}
		if (capabilities && capabilities.planeId !== this.state.planeId) {
			throw new Error(
				`Capabilities planeId (${capabilities.planeId}) mismatches FSM planeId (${this.state.planeId})`,
			);
		}
		if (
			!Number.isFinite(telemetry.timestampMonoMs) ||
			telemetry.timestampMonoMs < this.state.updatedAtMonoMs
		) {
			return this.state;
		}

		const heldInputCount = input.heldInputCount ?? 0;
		const classified = classifySurfaceTelemetry(telemetry);

		let latchedEpochMode = this.state.latchedEpochMode;
		let modeSource: SurfaceModeSource = "telemetry";

		if (capabilities && resolvePlaneBindingStatus(capabilities) === "unbound_restricted") {
			const nextEffective = maxSurfaceMode(
				classified.mode,
				declaredMode ?? "cli_batch",
				latchedEpochMode,
			);
			const nextLatched = maxSurfaceMode(latchedEpochMode, nextEffective);
			this.rememberEpochLatch(telemetry.surfaceEpoch, nextLatched);
			return this.commitState({
				effectiveMode: nextEffective,
				heldInputCount,
				latchedEpochMode: nextLatched,
				modeSource: "unbound_fail_closed",
				planeId: this.state.planeId,
				reason: "waydroid_unbound_restricted",
				surfaceEpoch: telemetry.surfaceEpoch,
				telemetryMode: classified.mode,
				updatedAtMonoMs: telemetry.timestampMonoMs,
				vetoedByNegativeSignal: classified.vetoedByNegativeSignal,
			});
		}

		const epochChanged = telemetry.surfaceEpoch !== this.state.surfaceEpoch;
		if (epochChanged) {
			this.rememberEpochLatch(this.state.surfaceEpoch, this.state.latchedEpochMode);
			const priorLatchForTargetEpoch = this.epochLatches.get(telemetry.surfaceEpoch);
			const canSwitchEpoch =
				heldInputCount === 0 &&
				(priorLatchForTargetEpoch !== undefined ||
					classified.mode === "realtime_canvas" ||
					telemetry.a11yInteractiveNodeCount >= RICH_A11Y_NODE_THRESHOLD ||
					classified.vetoedByNegativeSignal);
			if (canSwitchEpoch) {
				latchedEpochMode = maxSurfaceMode(classified.mode, priorLatchForTargetEpoch ?? "cli_batch");
				if (
					priorLatchForTargetEpoch !== undefined &&
					compareSurfaceModes(priorLatchForTargetEpoch, classified.mode) > 0
				) {
					modeSource = "latched_epoch";
				} else {
					modeSource = "epoch_transition";
				}
			}
		}

		const candidateDeclared = declaredMode ?? "cli_batch";
		const effectiveMode = maxSurfaceMode(candidateDeclared, classified.mode, latchedEpochMode);
		const nextLatched = maxSurfaceMode(latchedEpochMode, effectiveMode);
		this.rememberEpochLatch(telemetry.surfaceEpoch, nextLatched);

		if (modeSource !== "epoch_transition" && modeSource !== "latched_epoch") {
			if (
				declaredMode !== undefined &&
				compareSurfaceModes(declaredMode, classified.mode) > 0 &&
				compareSurfaceModes(declaredMode, latchedEpochMode) > 0
			) {
				modeSource = "declared";
			} else if (compareSurfaceModes(latchedEpochMode, classified.mode) > 0) {
				modeSource = "latched_epoch";
			} else {
				modeSource = "telemetry";
			}
		}

		return this.commitState({
			effectiveMode,
			heldInputCount,
			latchedEpochMode: nextLatched,
			modeSource,
			planeId: this.state.planeId,
			reason: classified.reason,
			surfaceEpoch: telemetry.surfaceEpoch,
			telemetryMode: classified.mode,
			updatedAtMonoMs: telemetry.timestampMonoMs,
			vetoedByNegativeSignal: classified.vetoedByNegativeSignal,
		});
	}

	escalateForCapabilityDemand(
		demand: "motor_chunk" | "reflex_rule",
		surfaceEpoch: string,
		nowMonoMs: number,
		heldInputCount = 0,
	): SurfaceModeState {
		if (!surfaceEpoch || surfaceEpoch !== this.state.surfaceEpoch) {
			throw new Error(
				`Capability demand surfaceEpoch (${surfaceEpoch}) must match active surfaceEpoch (${this.state.surfaceEpoch})`,
			);
		}
		if (!Number.isFinite(nowMonoMs) || nowMonoMs < this.state.updatedAtMonoMs) {
			throw new Error("Capability demand timestamp must be finite and monotonic");
		}
		this.rememberEpochLatch(surfaceEpoch, "realtime_canvas");
		return this.commitState({
			effectiveMode: "realtime_canvas",
			heldInputCount,
			latchedEpochMode: "realtime_canvas",
			modeSource: "capability_escalation",
			planeId: this.state.planeId,
			reason: `capability_demand:${demand}`,
			surfaceEpoch,
			telemetryMode: this.state.telemetryMode,
			updatedAtMonoMs: nowMonoMs,
			vetoedByNegativeSignal: false,
		});
	}

	applySignedDowngrade(
		token: SignedDowngradeToken,
		nowMonoMs: number,
		heldInputCount = 0,
	): { readonly accepted: boolean; readonly reason: string; readonly state: SurfaceModeState } {
		if (heldInputCount > 0) {
			return { accepted: false, reason: "held_inputs_active", state: this.state };
		}
		if (!Number.isFinite(nowMonoMs) || nowMonoMs < this.state.updatedAtMonoMs) {
			return { accepted: false, reason: "clock_rollback", state: this.state };
		}
		if (nowMonoMs < token.issuedAtMonoMs) {
			return { accepted: false, reason: "token_not_yet_valid", state: this.state };
		}
		if (nowMonoMs > token.expiresAtMonoMs) {
			return { accepted: false, reason: "token_expired", state: this.state };
		}
		if (token.planeId !== this.state.planeId || token.surfaceEpoch !== this.state.surfaceEpoch) {
			return { accepted: false, reason: "epoch_or_plane_mismatch", state: this.state };
		}
		if (compareSurfaceModes(token.targetMode, this.state.effectiveMode) >= 0) {
			return { accepted: false, reason: "not_a_downgrade", state: this.state };
		}
		if (this.consumedDowngradeNonces.has(token.nonce)) {
			return { accepted: false, reason: "token_replayed", state: this.state };
		}
		if (!this.tokenVerifier || !this.tokenVerifier.verify(token)) {
			return { accepted: false, reason: "invalid_signature", state: this.state };
		}

		this.recordConsumedNonce(token.nonce);
		this.rememberEpochLatch(this.state.surfaceEpoch, token.targetMode, true);

		const nextState = this.commitState({
			effectiveMode: token.targetMode,
			heldInputCount,
			latchedEpochMode: token.targetMode,
			modeSource: "signed_downgrade",
			planeId: this.state.planeId,
			reason: `signed_downgrade:${token.issuedBy}`,
			surfaceEpoch: this.state.surfaceEpoch,
			telemetryMode: this.state.telemetryMode,
			updatedAtMonoMs: nowMonoMs,
			vetoedByNegativeSignal: false,
		});
		return { accepted: true, reason: "downgraded", state: nextState };
	}

	private rememberEpochLatch(
		surfaceEpoch: string,
		mode: SurfaceControlMode,
		forceOverwrite = false,
	): void {
		const existing = this.epochLatches.get(surfaceEpoch);
		const resolved =
			forceOverwrite || existing === undefined ? mode : maxSurfaceMode(existing, mode);
		this.epochLatches.delete(surfaceEpoch);
		this.epochLatches.set(surfaceEpoch, resolved);
		while (this.epochLatches.size > MAX_TRACKED_EPOCH_LATCHES) {
			const oldestKey = this.epochLatches.keys().next().value;
			if (oldestKey === undefined) break;
			this.epochLatches.delete(oldestKey);
		}
	}

	private recordConsumedNonce(nonce: string): void {
		this.consumedDowngradeNonces.add(nonce);
		if (this.consumedDowngradeNonces.size > MAX_CONSUMED_NONCES) {
			const oldest = this.consumedDowngradeNonces.values().next().value;
			if (oldest !== undefined) {
				this.consumedDowngradeNonces.delete(oldest);
			}
		}
	}

	private commitState(
		next: SurfaceModeState & { readonly heldInputCount: number; readonly reason: string },
	): SurfaceModeState {
		if (next.effectiveMode !== this.state.effectiveMode) {
			this.transitions.push({
				fromMode: this.state.effectiveMode,
				heldInputCount: next.heldInputCount,
				modeSource: next.modeSource,
				planeId: next.planeId,
				reason: next.reason,
				surfaceEpoch: next.surfaceEpoch,
				toMode: next.effectiveMode,
			});
		}
		this.state = {
			effectiveMode: next.effectiveMode,
			latchedEpochMode: next.latchedEpochMode,
			modeSource: next.modeSource,
			planeId: next.planeId,
			surfaceEpoch: next.surfaceEpoch,
			telemetryMode: next.telemetryMode,
			updatedAtMonoMs: next.updatedAtMonoMs,
			vetoedByNegativeSignal: next.vetoedByNegativeSignal,
		};
		return this.state;
	}
}
