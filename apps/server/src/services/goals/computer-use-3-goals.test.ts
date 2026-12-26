import { describe, expect, test } from "bun:test";
import {
	PlaneCapabilitiesSchema,
	REFLEX_POINTER_ID_MIN,
	ReflexRuleSchema,
	SignedDowngradeTokenSchema,
	SurfaceTelemetrySnapshotSchema,
} from "@tsukaima/contracts";
import { evaluateExecModeGate } from "../../../../../plugins/device-control/src/safety/exec-mode-gate.ts";
import { RealtimeCadenceController } from "./realtime-cadence-controller.ts";
import { ReflexRuleEngine } from "./reflex-rule-engine.ts";
import { SurfaceControlModeFsm, classifySurfaceTelemetry } from "./surface-control-mode.ts";

function makeTestReflexRule(
	ruleId: string,
	pointerId = REFLEX_POINTER_ID_MIN,
	hysteresisFrames = 2,
) {
	return ReflexRuleSchema.parse({
		actions: [{ op: "tap", pointerId, xNorm: 0.8, yNorm: 0.7 }],
		cooldownMs: 250,
		hysteresisFrames,
		maxFrameAgeMs: 250,
		planeId: "android:waydroid",
		roi: { height: 0.1, width: 0.1, x: 0.75, y: 0.65 },
		ruleId,
		surfaceEpoch: "ep-1",
		trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
	});
}

describe("Computer Use 3.0 v2 zero-hardcoding telemetry FSM & red-team invariants", () => {
	test("Red-Team #1: LLM declaredMode cannot downgrade below telemetry or latched epoch, and foreign planeId/stale timestamps are rejected", () => {
		const fsm = new SurfaceControlModeFsm({
			planeId: "android:waydroid",
			surfaceEpoch: "ep-game-1",
		});

		const gameTelemetry = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 0,
			androidAppCategory: "game",
			hasRawGraphicsSurface: true,
			opaqueSurfaceCoverageRatio: 0.95,
			osKind: "android",
			planeId: "android:waydroid",
			surfaceEpoch: "ep-game-1",
			timestampMonoMs: 1_000,
		});

		const s1 = fsm.evaluate({ declaredMode: "cli_batch", telemetry: gameTelemetry });
		expect(s1.effectiveMode).toBe("realtime_canvas");

		const staticSameEpoch = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 0,
			androidAppCategory: "undefined",
			frameDeltaRatio: 0,
			hasRawGraphicsSurface: true,
			opaqueSurfaceCoverageRatio: 0.95,
			osKind: "android",
			planeId: "android:waydroid",
			surfaceEpoch: "ep-game-1",
			timestampMonoMs: 2_000,
		});
		const s2 = fsm.evaluate({ declaredMode: "cli_batch", telemetry: staticSameEpoch });
		expect(s2.effectiveMode).toBe("realtime_canvas");
		expect(s2.modeSource).toBe("latched_epoch");

		// Foreign planeId throws instead of corrupting FSM planeId
		const foreignTelemetry = SurfaceTelemetrySnapshotSchema.parse({
			...staticSameEpoch,
			planeId: "linux:host",
			timestampMonoMs: 2_500,
		});
		expect(() => fsm.evaluate({ telemetry: foreignTelemetry })).toThrow();
		expect(fsm.getState().planeId).toBe("android:waydroid");

		// Regressive timestamp snapshot with rich A11y cannot reset latch
		const regressiveRichA11y = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 20,
			osKind: "android",
			planeId: "android:waydroid",
			surfaceEpoch: "ep-old-launcher",
			timestampMonoMs: 1_500,
		});
		expect(fsm.evaluate({ telemetry: regressiveRichA11y }).effectiveMode).toBe("realtime_canvas");
	});

	test("Red-Team #1b: signed downgrade token enforces single-use nonce, clock monotonicity, and strict downward targetMode", () => {
		const fsm = new SurfaceControlModeFsm({
			planeId: "linux:host",
			surfaceEpoch: "ep-canvas",
			tokenVerifier: {
				verify: (tok) => tok.signatureHex === "f".repeat(64),
			},
			updatedAtMonoMs: 100,
		});

		fsm.escalateForCapabilityDemand("motor_chunk", "ep-canvas", 150);
		expect(fsm.getState().effectiveMode).toBe("realtime_canvas");

		const badTok = SignedDowngradeTokenSchema.parse({
			expiresAtMonoMs: 1_000,
			issuedAtMonoMs: 150,
			issuedBy: "human_operator",
			nonce: "nonce-bad-0123456789",
			planeId: "linux:host",
			signatureHex: "0".repeat(64),
			surfaceEpoch: "ep-canvas",
			targetMode: "gui_interactive",
		});
		expect(fsm.applySignedDowngrade(badTok, 200).accepted).toBe(false);

		// Not-a-downgrade token rejected
		const nonDowngradeTok = SignedDowngradeTokenSchema.parse({
			expiresAtMonoMs: 1_000,
			issuedAtMonoMs: 150,
			issuedBy: "human_operator",
			nonce: "nonce-eq-01234567890",
			planeId: "linux:host",
			signatureHex: "f".repeat(64),
			surfaceEpoch: "ep-canvas",
			targetMode: "realtime_canvas",
		});
		expect(fsm.applySignedDowngrade(nonDowngradeTok, 200)).toMatchObject({
			accepted: false,
			reason: "not_a_downgrade",
		});

		const goodTok = SignedDowngradeTokenSchema.parse({
			expiresAtMonoMs: 1_000,
			issuedAtMonoMs: 180,
			issuedBy: "human_operator",
			nonce: "nonce-good-0123456789",
			planeId: "linux:host",
			signatureHex: "f".repeat(64),
			surfaceEpoch: "ep-canvas",
			targetMode: "hybrid_work",
		});
		expect(fsm.applySignedDowngrade(goodTok, 120, 0).reason).toBe("clock_rollback");
		expect(fsm.applySignedDowngrade(goodTok, 170, 0).reason).toBe("token_not_yet_valid");
		expect(fsm.applySignedDowngrade(goodTok, 200, 1).reason).toBe("held_inputs_active");
		expect(fsm.applySignedDowngrade(goodTok, 200, 0).accepted).toBe(true);
		expect(fsm.getState().effectiveMode).toBe("hybrid_work");
		expect(fsm.getState().telemetryMode).toBe("gui_interactive");

		// Re-escalate and verify replaying the consumed nonce is blocked!
		fsm.escalateForCapabilityDemand("reflex_rule", "ep-canvas", 250);
		expect(fsm.applySignedDowngrade(goodTok, 300, 0)).toMatchObject({
			accepted: false,
			reason: "token_replayed",
		});
		expect(fsm.getState().effectiveMode).toBe("realtime_canvas");
	});

	test("Red-Team #2: passive video/PTY terminal are vetoed, while sideloaded USAGE_MEDIA game and browser WebGL canvas lock realtime_canvas", () => {
		const videoPlayer = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 0,
			androidAppCategory: "video",
			audioUsage: "media",
			baselineFrameDeltaRatio: 0.4,
			frameDeltaRatio: 0.42,
			hasRawGraphicsSurface: true,
			isFullscreen: true,
			opaqueSurfaceCoverageRatio: 1,
			osKind: "android",
			planeId: "android:1",
			postInputFrameDeltaRatio: 0.42,
			surfaceEpoch: "ep-video",
			timestampMonoMs: 1_000,
		});
		const videoRes = classifySurfaceTelemetry(videoPlayer);
		expect(videoRes.vetoedByNegativeSignal).toBe(true);
		expect(videoRes.mode).toBe("gui_interactive");

		// Sideloaded Waydroid game with androidAppCategory=undefined + audioUsage=media + immersive raw graphics
		const sideloadedMediaAudioGame = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 0,
			androidAppCategory: "undefined",
			audioUsage: "media",
			deltaA11yNodesAfterInput: 0,
			hasRawGraphicsSurface: true,
			inputTriggeredVisualDelta: true,
			isImmersiveSticky: true,
			opaqueSurfaceCoverageRatio: 0.92,
			osKind: "waydroid_guest",
			planeId: "android:waydroid",
			surfaceEpoch: "ep-sideloaded-game",
			timestampMonoMs: 1_200,
		});
		const sideloadedRes = classifySurfaceTelemetry(sideloadedMediaAudioGame);
		expect(sideloadedRes.vetoedByNegativeSignal).toBe(false);
		expect(sideloadedRes.mode).toBe("realtime_canvas");

		// Desktop WebGL canvas inside window with rich chrome A11y nodes (>2) + causal visual delta + 0 A11y delta
		const browserCanvasGame = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 14,
			deltaA11yNodesAfterInput: 0,
			hasPointerLock: false,
			hasRawGraphicsSurface: true,
			inputTriggeredVisualDelta: true,
			opaqueSurfaceCoverageRatio: 0.72,
			osKind: "linux",
			planeId: "linux:host",
			surfaceEpoch: "ep-webgl",
			timestampMonoMs: 1_300,
		});
		expect(classifySurfaceTelemetry(browserCanvasGame).mode).toBe("realtime_canvas");

		const fullscreenTerminal = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 0,
			foregroundOwnsPty: true,
			frameDeltaRatio: 0.65,
			hasPointerLock: false,
			hasRawGraphicsSurface: false,
			isFullscreen: true,
			opaqueSurfaceCoverageRatio: 0.9,
			osKind: "linux",
			planeId: "linux:host",
			surfaceEpoch: "ep-term",
			timestampMonoMs: 1_000,
		});
		const termRes = classifySurfaceTelemetry(fullscreenTerminal);
		expect(termRes.vetoedByNegativeSignal).toBe(true);
		expect(termRes.mode).toBe("hybrid_work");
	});

	test("Red-Team #3: windowed sideloaded game, static turn-based pause, and ABA popup epoch switch preserve realtime_canvas latch", () => {
		const fsm = new SurfaceControlModeFsm({
			planeId: "android:waydroid",
			surfaceEpoch: "ep-windowed-game",
		});

		const windowedCanvas = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 1,
			androidAppCategory: "undefined",
			audioUsage: "none",
			baselineFrameDeltaRatio: 0.01,
			deltaA11yNodesAfterInput: 0,
			frameDeltaRatio: 0.01,
			hasRawGraphicsSurface: true,
			isFullscreen: false,
			isImmersiveSticky: false,
			opaqueSurfaceCoverageRatio: 0.72,
			osKind: "waydroid_guest",
			planeId: "android:waydroid",
			postInputFrameDeltaRatio: 0.14,
			surfaceEpoch: "ep-windowed-game",
			timestampMonoMs: 1_000,
		});

		expect(fsm.evaluate({ telemetry: windowedCanvas }).effectiveMode).toBe("realtime_canvas");

		// Transient switch to rich-A11y system settings popup -> drops to gui_interactive while popup has focus
		const transientPopup = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 12,
			osKind: "waydroid_guest",
			planeId: "android:waydroid",
			surfaceEpoch: "ep-settings-popup",
			timestampMonoMs: 2_000,
		});
		expect(fsm.evaluate({ telemetry: transientPopup }).effectiveMode).toBe("gui_interactive");

		// Focus returns to ep-windowed-game on a static pause frame -> ABA per-epoch latch restores realtime_canvas!
		const staticReturnToGame = SurfaceTelemetrySnapshotSchema.parse({
			...windowedCanvas,
			baselineFrameDeltaRatio: 0,
			frameDeltaRatio: 0,
			postInputFrameDeltaRatio: 0,
			timestampMonoMs: 3_000,
		});
		const restored = fsm.evaluate({ telemetry: staticReturnToGame });
		expect(restored.effectiveMode).toBe("realtime_canvas");
		expect(restored.modeSource).toBe("latched_epoch");
	});

	test("Red-Team #4 & #5: exec-mode-gate blocks realtime_canvas, unbound/unisolated Waydroid, plane mismatch, and missing boundPlaneModes", () => {
		const unboundCaps = PlaneCapabilitiesSchema.parse({
			hasKernelExecIsolation: true,
			hasNftablesWaydroidIsolation: true,
			hasWaydroidBinding: false,
			planeId: "linux:host",
			waydroidDetected: true,
		});
		expect(
			evaluateExecModeGate({
				capabilities: unboundCaps,
				effectiveMode: "hybrid_work",
				planeId: "linux:host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).code,
		).toBe("DENIED_UNBOUND_WAYDROID_RESTRICTED");

		const boundIsolated = PlaneCapabilitiesSchema.parse({
			hasKernelExecIsolation: true,
			hasNftablesWaydroidIsolation: true,
			hasWaydroidBinding: true,
			planeId: "linux:host",
			waydroidDetected: true,
		});

		// Capability planeId mismatch fails closed
		expect(
			evaluateExecModeGate({
				boundPlaneModes: { "android:waydroid": "gui_interactive" },
				capabilities: boundIsolated,
				effectiveMode: "hybrid_work",
				planeId: "linux:other-host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).code,
		).toBe("DENIED_CAPABILITY_PLANE_MISMATCH");

		// Omitted, empty, or self-only boundPlaneModes when bound fails closed!
		expect(
			evaluateExecModeGate({
				capabilities: boundIsolated,
				effectiveMode: "hybrid_work",
				planeId: "linux:host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).code,
		).toBe("DENIED_MISSING_BOUND_PLANE_MODES");

		expect(
			evaluateExecModeGate({
				boundPlaneModes: { "linux:host": "hybrid_work" },
				capabilities: boundIsolated,
				effectiveMode: "hybrid_work",
				planeId: "linux:host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).code,
		).toBe("DENIED_MISSING_BOUND_PLANE_MODES");

		expect(
			evaluateExecModeGate({
				boundPlaneModes: { "android:waydroid": "realtime_canvas" },
				capabilities: boundIsolated,
				effectiveMode: "hybrid_work",
				planeId: "linux:host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).code,
		).toBe("DENIED_BOUND_PLANE_REALTIME_CANVAS");

		const boundUnisolated = PlaneCapabilitiesSchema.parse({
			hasKernelExecIsolation: true,
			hasNftablesWaydroidIsolation: false,
			hasWaydroidBinding: true,
			planeId: "linux:host",
			waydroidDetected: true,
		});
		expect(
			evaluateExecModeGate({
				boundPlaneModes: { "android:waydroid": "gui_interactive" },
				capabilities: boundUnisolated,
				effectiveMode: "hybrid_work",
				planeId: "linux:host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).code,
		).toBe("DENIED_MISSING_KERNEL_ISOLATION");

		expect(
			evaluateExecModeGate({
				boundPlaneModes: { "android:waydroid": "gui_interactive" },
				capabilities: boundIsolated,
				effectiveMode: "hybrid_work",
				planeId: "linux:host",
				requestedCapabilityHandle: "shell.unprivileged",
			}).allowed,
		).toBe(true);
	});

	test("ReflexRuleEngine defeats slow-ramp EMA dimming, preserves anchor across scene abort, deduplicates pointerId, and blocks future skew", () => {
		const engine = new ReflexRuleEngine({ planeId: "android:waydroid" });
		engine.registerRule(makeTestReflexRule("r1", REFLEX_POINTER_ID_MIN, 1));
		engine.registerRule(makeTestReflexRule("r2", REFLEX_POINTER_ID_MIN, 1));

		// Frame 1 (luma 200): both r1 & r2 match with hysteresis=1 on same pointerId=200 -> only one fires!
		const f1 = engine.evaluateFrame(
			{
				borderLumaMean: 200,
				capturedAtMonoMs: 1_000,
				frameDeltaRatio: 0.05,
				frameSeq: 1,
				planeId: "android:waydroid",
				roiMetricsByRuleId: { r1: 210, r2: 220 },
				surfaceEpoch: "ep-1",
			},
			1_020,
		);
		expect(f1.fired).toHaveLength(1);

		// Future clock skew (>25ms in the future) rejected as stale_frame
		const skewed = engine.evaluateFrame(
			{
				borderLumaMean: 200,
				capturedAtMonoMs: 5_000,
				frameDeltaRatio: 0.05,
				frameSeq: 2,
				planeId: "android:waydroid",
				roiMetricsByRuleId: { r1: 220 },
				surfaceEpoch: "ep-1",
			},
			1_300,
		);
		expect(skewed.fired).toHaveLength(0);
		expect(skewed.vetoReason).toBe("stale_frame");

		// Slow-ramp 3%/frame fade (r=0.97) from 200 down toward 50 must STILL trip global_dim_overlay!
		let luma = 200;
		let sawGlobalDimVeto = false;
		for (let step = 1; step <= 30; step += 1) {
			luma *= 0.97;
			const res = engine.evaluateFrame(
				{
					borderLumaMean: luma,
					capturedAtMonoMs: 2_000 + step * 40,
					frameDeltaRatio: 0.03,
					frameSeq: 2 + step,
					planeId: "android:waydroid",
					roiMetricsByRuleId: { r1: 230 },
					surfaceEpoch: "ep-1",
				},
				2_010 + step * 40,
			);
			if (res.vetoReason === "global_dim_overlay") {
				sawGlobalDimVeto = true;
				break;
			}
		}
		expect(sawGlobalDimVeto).toBe(true);

		// 3 consecutive >= 50% scene-change frames abort rules WITHOUT wiping the 200 luminance anchor
		for (let i = 0; i < 3; i += 1) {
			const res = engine.evaluateFrame(
				{
					borderLumaMean: 200,
					capturedAtMonoMs: 4_000 + i * 50,
					frameDeltaRatio: 0.65,
					frameSeq: 40 + i,
					planeId: "android:waydroid",
					roiMetricsByRuleId: { r1: 215 },
					surfaceEpoch: "ep-1",
				},
				4_020 + i * 50,
			);
			if (i === 2) {
				expect(res.abortedBySceneChange).toBe(true);
				expect(res.vetoReason).toBe("scene_change_abort");
			}
		}

		// Re-registering a rule on an already-dimmed modal frame (luma 90 vs anchor 200) is immediately vetoed!
		engine.registerRule(makeTestReflexRule("post-abort", REFLEX_POINTER_ID_MIN, 1));
		const postAbortDim = engine.evaluateFrame(
			{
				borderLumaMean: 90,
				capturedAtMonoMs: 4_300,
				frameDeltaRatio: 0.02,
				frameSeq: 45,
				planeId: "android:waydroid",
				roiMetricsByRuleId: { "post-abort": 240 },
				surfaceEpoch: "ep-1",
			},
			4_320,
		);
		expect(postAbortDim.fired).toHaveLength(0);
		expect(postAbortDim.vetoReason).toBe("global_dim_overlay");
	});

	test("RealtimeCadenceController uses 5 Hz / 6x33ms slices and bypasses quiescence in realtime_canvas", () => {
		const controller = new RealtimeCadenceController();
		const rtSteady = controller.resolveCadence("realtime_canvas", 0.01);
		expect(rtSteady.bypassUiQuiescence).toBe(true);
		expect(rtSteady.observationIntervalMs).toBe(200);
		expect(rtSteady.sliceCountPerTick).toBe(6);
		expect(rtSteady.useSparseReact).toBe(true);

		const gui = controller.resolveCadence("gui_interactive", 0.01);
		expect(gui.bypassUiQuiescence).toBe(false);
		expect(gui.useSparseReact).toBe(false);
	});
});
