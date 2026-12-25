import { describe, expect, test } from "bun:test";
import { REFLEX_POINTER_ID_MIN } from "@tsukaima/contracts";
import { evaluateHybridActionRoute } from "../src/services/goals/hybrid-action-policy.ts";
import { RealtimeCadenceController } from "../src/services/goals/realtime-cadence-controller.ts";
import { ReflexRuleEngine } from "../src/services/goals/reflex-rule-engine.ts";
import {
	classifySurfaceControlMode,
	evaluateSurfaceModeTransition,
} from "../src/services/goals/surface-control-mode.ts";

describe("Computer Use 3.0 surface control mode, cadence, and reflex engine", () => {
	test("bilingual CN/EN classifier routes games to realtime_canvas and never nudges stagnant game turns to exec", () => {
		const cnGame = classifySurfaceControlMode({
			hasA11yTree: false,
			hasExecCapability: true,
			isAnimatedCanvas: true,
			objective: "帮我玩明日方舟，拖拽部署干员并开技能",
		});
		expect(cnGame.mode).toBe("realtime_canvas");

		const hybridRoute = evaluateHybridActionRoute({
			activeAppPackage: "com.hypergryph.arknights",
			hasExecCapability: true,
			objective: "帮我拖拽部署干员",
			stagnantCount: 3,
		});
		expect(hybridRoute.channel).toBe("gui_act");

		const cliTask = classifySurfaceControlMode({
			hasA11yTree: true,
			hasExecCapability: true,
			objective: "用 jq 解析 JSON 日志并批量重命名文件",
		});
		expect(cliTask.mode).toBe("cli_batch");
	});

	test("sticky realtime_canvas exit guard blocks held inputs, cooldown thrashing, and unapproved exec unlock", () => {
		const held = evaluateSurfaceModeTransition({
			allowExecUnlock: true,
			foregroundAppChanged: false,
			fromMode: "realtime_canvas",
			heldInputCount: 2,
			msSinceLastTransition: 5_000,
			reason: "switch to cli",
			toMode: "cli_batch",
		});
		expect(held.allowed).toBe(false);
		if (!held.allowed) expect(held.code).toBe("MODE_EXIT_HELD_INPUTS_ACTIVE");

		const cooldown = evaluateSurfaceModeTransition({
			allowExecUnlock: true,
			foregroundAppChanged: false,
			fromMode: "realtime_canvas",
			heldInputCount: 0,
			msSinceLastTransition: 800,
			reason: "rapid flip",
			toMode: "hybrid_exec_then_gui_reload",
		});
		expect(cooldown.allowed).toBe(false);
		if (!cooldown.allowed) expect(cooldown.code).toBe("MODE_EXIT_COOLDOWN_ACTIVE");

		const locked = evaluateSurfaceModeTransition({
			allowExecUnlock: false,
			foregroundAppChanged: false,
			fromMode: "realtime_canvas",
			heldInputCount: 0,
			msSinceLastTransition: 3_000,
			reason: "try shell",
			toMode: "cli_batch",
		});
		expect(locked.allowed).toBe(false);
		if (!locked.allowed) expect(locked.code).toBe("MODE_EXIT_EXEC_UNLOCK_REQUIRED");

		const allowed = evaluateSurfaceModeTransition({
			allowExecUnlock: true,
			foregroundAppChanged: true,
			fromMode: "realtime_canvas",
			heldInputCount: 0,
			msSinceLastTransition: 3_000,
			reason: "game exited",
			toMode: "cli_batch",
		});
		expect(allowed.allowed).toBe(true);
	});

	test("RealtimeCadenceController bypasses quiescence at 5 Hz in realtime_canvas and restores 1 FPS in GUI mode", () => {
		const ctrl = new RealtimeCadenceController("realtime_canvas");
		expect(ctrl.policy().bypassUiQuiescence).toBe(true);
		expect(ctrl.shouldEmitFrame({ nowMonoMs: 1_000 })).toBe(true);
		expect(ctrl.shouldEmitFrame({ nowMonoMs: 1_100 })).toBe(false);
		expect(ctrl.shouldEmitFrame({ nowMonoMs: 1_200 })).toBe(true);
		// Event burst permits ~15 Hz (66ms)
		expect(ctrl.shouldEmitFrame({ burstEvent: true, nowMonoMs: 1_270 })).toBe(true);

		const guiPolicy = ctrl.setMode("gui_transactional");
		expect(guiPolicy.bypassUiQuiescence).toBe(false);
		expect(guiPolicy.minFrameIntervalMs).toBe(1_000);
	});

	test("ReflexRuleEngine Global Dim/Overlay Veto blocks blind taps onto sudden pixel-only IAP modal", () => {
		const engine = new ReflexRuleEngine();
		engine.registerRule(
			{
				actions: [
					{
						delayAfterMs: 0,
						op: "tap",
						pointerId: REFLEX_POINTER_ID_MIN,
						xNorm: 0.5,
						yNorm: 0.6,
					},
				],
				allowFinancialOrDestructive: false,
				baselineGlobalLuma: 180,
				chunkInteraction: "overlay_isolated_pointer",
				cooldownMs: 300,
				epochId: 1,
				hysteresisFrames: 2,
				maxBackgroundDelta: 0.25,
				maxFires: 3,
				maxGlobalLumaDrop: 0.22,
				priority: 80,
				roi: { height: 0.1, width: 0.1, x: 0.45, y: 0.55 },
				ruleId: "next-btn",
				trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
				ttlMs: 30_000,
			},
			1_000,
		);

		// Frame 1: ROI matches, background dimmed (180 -> 90, 50% drop from IAP modal overlay)
		const e1 = engine.evaluateFrame({
			epochId: 1,
			globalLumaMean: 90,
			nowMonoMs: 1_066,
			outsideRoiDeltaRatio: 0.1,
			roiSamples: { "next-btn": { lumaMean: 220 } },
		});
		expect(e1).toHaveLength(0); // hysteresis = 2

		const e2 = engine.evaluateFrame({
			epochId: 1,
			globalLumaMean: 90,
			nowMonoMs: 1_132,
			outsideRoiDeltaRatio: 0.1,
			roiSamples: { "next-btn": { lumaMean: 220 } },
		});
		expect(e2).toHaveLength(1);
		expect(e2[0]?.kind).toBe("vetoed_modal_overlay");
	});

	test("ReflexRuleEngine enforces maxFires circuit breaker and cloud-action preemption", () => {
		const engine = new ReflexRuleEngine();
		engine.registerRule(
			{
				actions: [{ delayAfterMs: 0, holdMs: 50, key: "space", op: "key_pulse" }],
				allowFinancialOrDestructive: false,
				chunkInteraction: "preempt_and_abort_chunk",
				cooldownMs: 100,
				epochId: 1,
				hysteresisFrames: 1,
				maxBackgroundDelta: 0.25,
				maxFires: 2,
				maxGlobalLumaDrop: 0.22,
				priority: 90,
				roi: { height: 0.1, width: 0.1, x: 0.1, y: 0.1 },
				ruleId: "dodge",
				trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
				ttlMs: 10_000,
			},
			1_000,
		);

		engine.preemptForCloudAction(1_050, 200);
		expect(
			engine.evaluateFrame({
				epochId: 1,
				globalLumaMean: 180,
				nowMonoMs: 1_150,
				outsideRoiDeltaRatio: 0.02,
				roiSamples: { dodge: { lumaMean: 230 } },
			}),
		).toHaveLength(0);

		const f1 = engine.evaluateFrame({
			epochId: 1,
			globalLumaMean: 180,
			nowMonoMs: 1_300,
			outsideRoiDeltaRatio: 0.02,
			roiSamples: { dodge: { lumaMean: 230 } },
		});
		expect(f1[0]?.kind).toBe("fired");

		const f2 = engine.evaluateFrame({
			epochId: 1,
			globalLumaMean: 180,
			nowMonoMs: 1_450,
			outsideRoiDeltaRatio: 0.02,
			roiSamples: { dodge: { lumaMean: 230 } },
		});
		expect(f2[0]?.kind).toBe("fired");

		const tripped = engine.evaluateFrame({
			epochId: 1,
			globalLumaMean: 180,
			nowMonoMs: 1_600,
			outsideRoiDeltaRatio: 0.02,
			roiSamples: { dodge: { lumaMean: 230 } },
		});
		expect(tripped[0]?.kind).toBe("tripped_circuit_breaker");
	});
});
