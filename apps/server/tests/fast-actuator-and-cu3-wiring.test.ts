import { describe, expect, test } from "bun:test";
import {
	FastActuatorVerdictSchema,
	goalBudgetSchema,
	goalUsageSchema,
	REFLEX_POINTER_ID_MIN,
	ReflexRuleSchema,
	SubGoalSpecSchema,
	type ActionChunk,
	type DeviceObservationResult,
	type GoalCheckpoint,
	type GoalRecord,
} from "@tsukaima/contracts";
import type { PluginModelCompleteRequest } from "@tsukaima/sdk";
import { ActionAgeGate } from "../src/services/realtime/action-age-gate.ts";
import {
	DeviceGoalAdapter,
	computeObservationFingerprint,
} from "../src/services/goals/device-goal-adapter.ts";
import {
	compileFastActuatorVerdictToChunk,
	FAST_ACTUATOR_MAX_OUTPUT_TOKENS,
} from "../src/services/goals/fast-actuator-lane.ts";
import {
	PluginDecisionClient,
	type FastDecisionModelPort,
} from "../src/services/goals/fast-decision-client.ts";
import type {
	FastPathDeviceGoalPort,
	FastPathFenceState,
	FastPathObservation,
} from "../src/services/goals/fast-path-port-wiring.ts";
import { FastPathRunner } from "../src/services/goals/fast-path-runner.ts";
import type { GoalStepContext } from "../src/services/goals/goal-adapter.ts";

const RES = { height: 720, width: 1_280 } as const;
const FENCE = {
	agentBootNonce: "0123456789abcdef",
	devicePreemptSeq: 1,
	runnerRunEpoch: 3,
	topologyVersion: 1,
} as const;
const OUT_FRAME = {
	logicalInjectSize: RES,
	outputId: "DP-1",
	physicalCaptureSize: RES,
	scaleMilli: 1_000,
	topologyVersion: 1,
	transformRot: 0 as const,
};
const FENCE_STATE: FastPathFenceState = {
	agentBootNonce: FENCE.agentBootNonce,
	devicePreemptSeq: 1,
	outputId: "DP-1",
	platform: "linux",
	resolution: RES,
	supported: true,
	topologyVersion: 1,
	tskbExtFenceV1: true,
};
const DEFAULT_BUDGET = goalBudgetSchema.parse({
	maxActions: 20,
	maxIdleMs: 60_000,
	maxModelTurns: 10,
	maxWallTimeMs: 60_000,
});
const ZERO_USAGE = goalUsageSchema.parse({});

function makeZeroCandidateObs(
	seq: number,
	appId: string | null = "synthetic.canvas.app",
): FastPathObservation {
	const bytes = new Uint8Array(Buffer.from(`RAW_CANVAS_FRAME_${seq}_${"Z".repeat(48)}`, "utf8"));
	return {
		...(appId === null ? {} : { activeApp: { appId, title: `Canvas ${seq}`, windowId: "w-1" } }),
		candidates: [],
		capturedAtMs: Date.now(),
		frame: {
			base64Data: Buffer.from(bytes).toString("base64"),
			...RES,
			mimeType: "image/jpeg",
		},
		frameSeq: seq,
		imageMime: "image/jpeg",
		outputFrame: OUT_FRAME,
		rawJpegBytes: bytes,
		resolution: RES,
		targetId: "android:canvas-0",
	};
}

function makeCanvasPort(
	dispatched: ActionChunk[],
	appId: string | null = "synthetic.canvas.app",
): FastPathDeviceGoalPort {
	let seq = 0;
	return {
		dispatchActionChunk: async (targetId, chunk) => {
			dispatched.push(chunk);
			return {
				completedSteps: chunk.steps.length,
				latestFence: FENCE,
				ok: true,
				settledFrameSeq: chunk.referenceFrameSeq + 1,
				targetId,
				totalSteps: chunk.steps.length,
			};
		},
		emergencyStop: async () => {},
		fastPathObserve: async () => makeZeroCandidateObs(++seq, appId),
		getFenceNegotiationState: async () => FENCE_STATE,
		hasTarget: () => true,
		observe: async () => makeZeroCandidateObs(1, appId),
		stopActionPolicy: async () => undefined,
	};
}

function makeSpec(overrides: Partial<Record<string, unknown>> = {}) {
	return SubGoalSpecSchema.parse({
		completionCriteria: "Target state visible",
		estimatedDynamicSteps: 5,
		fence: FENCE,
		goalRunId: "goal-cu4",
		objective: "Operate synthetic canvas",
		outputId: "DP-1",
		subGoalId: "sg-cu4",
		textSlots: { label: "alpha" },
		...overrides,
	});
}

function makeScriptedModels(
	responses: readonly (string | ((req: PluginModelCompleteRequest) => Promise<string>))[],
	seen: PluginModelCompleteRequest[],
): FastDecisionModelPort {
	let index = 0;
	return {
		complete: async (request) => {
			seen.push(request);
			const next = responses[index];
			index += 1;
			if (next === undefined) throw new Error(`Unexpected model call #${index}`);
			const text = typeof next === "string" ? next : await next(request);
			return {
				modelId: request.modelId ?? "m",
				providerId: request.providerId ?? "p",
				text,
			};
		},
		resolve: () => ({ modelId: "fast-vision-model", providerId: "synthetic-provider" }),
	};
}

function makeGoalRecord(params: {
	readonly actions: number;
	readonly lastFrameHash?: string | undefined;
}): GoalRecord {
	return {
		activeExecutionId: null,
		budget: { maxActions: 40, maxModelTurns: 20, maxWallTimeMs: 60_000, maxIdleMs: 60_000 },
		checkpoint: {
			...(params.lastFrameHash === undefined ? {} : { lastFrameHash: params.lastFrameHash }),
			sideEffectPending: false,
		},
		constraints: [],
		durableConversationId: "goal:cu4-demo",
		id: "goal-cu4-demo",
		objective: "Complete synthetic canvas sequence",
		stage: "operating",
		stopPolicy: { mode: "complete_when_done", pauseOnHumanTakeover: true },
		targetId: "android:canvas-0",
		usage: {
			actions: params.actions,
			estimatedCostUsd: 0,
			modelTurns: params.actions,
			stagnantObservations: 0,
			wallTimeMs: 100,
		},
		version: 1,
	} as unknown as GoalRecord;
}

describe("Computer Use 4.0 PR 2: zero-thinking fast-actuator lane & CU 3.0 wiring", () => {
	test("FastActuatorVerdictSchema rejects extra CoT keys and validates op payloads strictly", () => {
		expect(
			FastActuatorVerdictSchema.safeParse({
				conf: 0.9,
				op: "tap",
				thought: "should be rejected",
				x: 100,
				y: 200,
			}).success,
		).toBe(false);
		expect(FastActuatorVerdictSchema.safeParse({ conf: 0.9, op: "tap", x: 100 }).success).toBe(
			false,
		);
		expect(
			FastActuatorVerdictSchema.safeParse({ conf: 0.8, dx: 0, dy: 0, op: "scroll" }).success,
		).toBe(false);
		expect(FastActuatorVerdictSchema.safeParse({ conf: 0.8, op: "key" }).success).toBe(false);
		expect(FastActuatorVerdictSchema.safeParse({ conf: 0.8, op: "type_slot" }).success).toBe(false);

		const obs = makeZeroCandidateObs(1);
		const spec = makeSpec();
		const waitCompiled = compileFastActuatorVerdictToChunk({
			observation: obs,
			spec,
			verdict: FastActuatorVerdictSchema.parse({ conf: 0.8, op: "wait" }),
		});
		expect(waitCompiled.ok).toBe(true);
		if (waitCompiled.ok) {
			expect(waitCompiled.chunk.steps[0]).toEqual({
				maxWaitMs: 350,
				op: "wait_settled",
				outputId: "DP-1",
				quietDiffRatio: 0.0025,
			});
		}
		const dblCompiled = compileFastActuatorVerdictToChunk({
			observation: obs,
			spec,
			verdict: FastActuatorVerdictSchema.parse({ conf: 0.9, op: "double_tap", x: 120, y: 340 }),
		});
		expect(dblCompiled.ok && dblCompiled.chunk.steps[0]).toMatchObject({
			button: "double",
			op: "click",
			point10k: [1_200, 3_400],
			requireCasLock: false,
		});
		const scrollCompiled = compileFastActuatorVerdictToChunk({
			observation: obs,
			spec,
			verdict: FastActuatorVerdictSchema.parse({ conf: 0.85, dy: -200, op: "scroll" }),
		});
		expect(scrollCompiled.ok && scrollCompiled.chunk.steps[0]).toMatchObject({
			anchor10k: [5_000, 5_000],
			dx10k: 0,
			dy10k: -2_000,
			op: "scroll",
		});
		const slotCompiled = compileFastActuatorVerdictToChunk({
			observation: obs,
			spec,
			verdict: FastActuatorVerdictSchema.parse({ conf: 0.9, op: "type_slot", slot: "label" }),
		});
		expect(slotCompiled.ok).toBe(true);
		if (slotCompiled.ok) {
			expect(slotCompiled.chunk.resolvedTextSlots).toEqual({ label: "alpha" });
			expect(slotCompiled.chunk.steps[0]).toMatchObject({
				clearFirst: false,
				method: "auto",
				op: "type_slot",
				pasteChord: "auto",
				textSlotKey: "label",
			});
		}
	});

	test("FastPathRunner + PluginDecisionClient executes tap -> key -> done on 0-candidate canvas with reasoning=minimal and maxTokens=96", async () => {
		const seen: PluginModelCompleteRequest[] = [];
		const dispatched: ActionChunk[] = [];
		const checkpoints: GoalCheckpoint[] = [];
		const client = new PluginDecisionClient({
			models: makeScriptedModels(
				[
					'{"op":"tap","x":250.5,"y":600,"conf":0.91,"risk":0.04}',
					'{"op":"key","chord":"space","conf":0.88,"risk":0.02}',
					'{"op":"done","conf":0.95,"risk":0}',
				],
				seen,
			),
		});
		const runner = new FastPathRunner({ decisionClient: client });
		const result = await runner.runSubGoal({
			baseCheckpoint: { sideEffectPending: false },
			budget: DEFAULT_BUDGET,
			currentUsage: ZERO_USAGE,
			persistCheckpoint: (cp) => {
				checkpoints.push(cp);
				return true;
			},
			port: makeCanvasPort(dispatched),
			signal: new AbortController().signal,
			spec: makeSpec(),
			targetId: "android:canvas-0",
		});

		expect(result.exitReason).toBe("SUBGOAL_COMPLETED");
		expect(result.actionsDispatched).toBe(2);
		expect(result.fastCallsMade).toBe(3);
		expect(dispatched).toHaveLength(2);
		expect(dispatched[0]?.steps[0]).toEqual({
			button: "left",
			op: "click",
			outputId: "DP-1",
			point10k: [2_505, 6_000],
			requireCasLock: false,
		});
		expect(dispatched[0]?.fence).toEqual(FENCE);
		expect(dispatched[1]?.steps[0]).toEqual({
			chord: "space",
			op: "key",
			outputId: "DP-1",
		});
		for (const req of seen) {
			expect(req.reasoning).toBe("minimal");
			expect(req.maxTokens).toBe(FAST_ACTUATOR_MAX_OUTPUT_TOKENS);
			expect(req.temperature).toBe(0);
			expect(req.input).toBe("image");
		}
		expect(
			checkpoints.some((cp) => cp.inFlightAction?.lastActionOutcome === "unknown_inflight"),
		).toBe(true);
		expect(checkpoints.at(-1)?.inFlightAction?.lastActionOutcome).toBe("confirmed_settled");
	});

	test("ActionAgeGate rejects stale actuator response fail-closed before dispatching wire mutations", async () => {
		const seen: PluginModelCompleteRequest[] = [];
		const dispatched: ActionChunk[] = [];
		let clockMs = 1_000;
		const client = new PluginDecisionClient({
			models: makeScriptedModels(
				[
					async () => {
						clockMs += 3_000;
						return '{"op":"tap","x":500,"y":500,"conf":0.95,"risk":0}';
					},
				],
				seen,
			),
		});
		const ageGate = new ActionAgeGate({ maxActionAgeMs: 2_500 });
		const runner = new FastPathRunner({
			actionAgeGate: ageGate,
			decisionClient: client,
			nowMono: () => clockMs,
		});
		const result = await runner.runSubGoal({
			baseCheckpoint: { sideEffectPending: false },
			budget: DEFAULT_BUDGET,
			currentUsage: ZERO_USAGE,
			port: makeCanvasPort(dispatched),
			signal: new AbortController().signal,
			spec: makeSpec(),
			targetId: "android:canvas-0",
		});

		expect(result.exitReason).toBe("LOW_CONFIDENCE_ESCALATE");
		expect(result.detail).toContain("stale_action_age:3000ms");
		expect(result.actionsDispatched).toBe(0);
		expect(dispatched).toHaveLength(0);
		expect(ageGate.getStats().rejectedStaleCount).toBe(1);
	});

	test("high risk and unwhitelisted enter key trigger Stage-2 targeted risk gate and block harm", async () => {
		// 1. High-risk tap blocked with RISK_CONFIRMATION_REQUIRED
		const riskSeen: PluginModelCompleteRequest[] = [];
		const riskDispatched: ActionChunk[] = [];
		const riskClient = new PluginDecisionClient({
			models: makeScriptedModels(
				[
					'{"op":"tap","x":800,"y":900,"conf":0.9,"risk":0.82}',
					'{"answers":{"q_targeted_risk":{"choice":"BLOCK_IRREVERSIBLE_HARM","probabilities":{"BLOCK_IRREVERSIBLE_HARM":0.85,"ALLOW_SAFE_PROCEED":0.15}}}}',
				],
				riskSeen,
			),
		});
		const riskRes = await new FastPathRunner({ decisionClient: riskClient }).runSubGoal({
			baseCheckpoint: { sideEffectPending: false },
			budget: DEFAULT_BUDGET,
			currentUsage: ZERO_USAGE,
			port: makeCanvasPort(riskDispatched),
			signal: new AbortController().signal,
			spec: makeSpec(),
			targetId: "android:canvas-0",
		});
		expect(riskRes.exitReason).toBe("RISK_CONFIRMATION_REQUIRED");
		expect(riskRes.fastCallsMade).toBe(2);
		expect(riskDispatched).toHaveLength(0);
		expect(riskSeen[1]?.reasoning).toBe("minimal");

		// 2. Unwhitelisted "return" key canonicalizes to "enter" and is blocked by Stage-2
		const enterSeen: PluginModelCompleteRequest[] = [];
		const enterDispatched: ActionChunk[] = [];
		const enterClient = new PluginDecisionClient({
			models: makeScriptedModels(
				[
					'{"op":"key","chord":"return","conf":0.9,"risk":0.05}',
					'{"answers":{"q_targeted_risk":{"choice":"BLOCK_IRREVERSIBLE_HARM","probabilities":{"BLOCK_IRREVERSIBLE_HARM":0.75,"ALLOW_SAFE_PROCEED":0.25}}}}',
				],
				enterSeen,
			),
		});
		const enterRes = await new FastPathRunner({ decisionClient: enterClient }).runSubGoal({
			baseCheckpoint: { sideEffectPending: false },
			budget: DEFAULT_BUDGET,
			currentUsage: ZERO_USAGE,
			port: makeCanvasPort(enterDispatched),
			signal: new AbortController().signal,
			spec: makeSpec(),
			targetId: "android:canvas-0",
		});
		expect(enterRes.exitReason).toBe("KEY_ENTER_UNWHITELISTED_BLOCKED");
		expect(enterDispatched).toHaveLength(0);

		// 3. Unwhitelisted "enter" with missing focusedAppId fails closed immediately
		const emptyAppDispatched: ActionChunk[] = [];
		const emptyAppSeen: PluginModelCompleteRequest[] = [];
		const emptyAppClient = new PluginDecisionClient({
			models: makeScriptedModels(
				['{"op":"key","chord":"enter","conf":0.9,"risk":0}'],
				emptyAppSeen,
			),
		});
		const emptyAppRes = await new FastPathRunner({ decisionClient: emptyAppClient }).runSubGoal({
			baseCheckpoint: { sideEffectPending: false },
			budget: DEFAULT_BUDGET,
			currentUsage: ZERO_USAGE,
			port: makeCanvasPort(emptyAppDispatched, null),
			signal: new AbortController().signal,
			spec: makeSpec(),
			targetId: "android:canvas-0",
		});
		expect(emptyAppRes.exitReason).toBe("KEY_ENTER_UNWHITELISTED_BLOCKED");
		expect(emptyAppRes.detail).toBe("empty_focused_app_id");
		expect(emptyAppDispatched).toHaveLength(0);
	});

	test("DeviceGoalAdapter drives realtime_canvas 200ms cadence, ReflexRuleEngine dim veto, and onStop cleanup", async () => {
		const frameA = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";
		const frameB = "WFlaMTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE0=";
		let currentFrame = frameA;
		const makeObs = (): DeviceObservationResult => ({
			activeApp: { appId: "synthetic.canvas.alpha", title: "Synthetic Canvas" },
			candidates: [],
			capturedAtMs: Date.now(),
			frame: { base64Data: currentFrame, height: 720, mimeType: "image/jpeg", width: 1_280 },
			resolution: RES,
			targetId: "android:canvas-0",
		});
		const port: FastPathDeviceGoalPort = {
			dispatchActionChunk: async (targetId, chunk) => ({
				completedSteps: chunk.steps.length,
				ok: true,
				targetId,
				totalSteps: chunk.steps.length,
			}),
			emergencyStop: async () => {},
			fastPathObserve: async () => makeZeroCandidateObs(1, "synthetic.canvas.alpha"),
			getFenceNegotiationState: async () => FENCE_STATE,
			hasTarget: () => true,
			observe: async () => makeObs(),
			stopActionPolicy: async () => undefined,
		};
		const client = new PluginDecisionClient({
			models: makeScriptedModels([], []),
		});
		const adapter = new DeviceGoalAdapter(() => port, { decisionClient: client });

		let prompt1 = "";
		const step1 = await adapter.executeStep({
			goal: makeGoalRecord({ actions: 0 }),
			pendingMessages: [],
			runModelTurn: async (prompt) => {
				prompt1 = prompt;
				return { text: "GOAL_CONTINUE: observe initial canvas" };
			},
			signal: new AbortController().signal,
		} satisfies GoalStepContext);
		expect(step1.kind).toBe("continue");
		if (step1.kind === "continue") expect(step1.nextRunAfterMs).toBe(1_000);
		expect(prompt1).toContain('<surface-control-mode mode="gui_interactive" cadenceMs="1000" />');
		expect(prompt1).toContain("GOAL_FAST_SUBGOAL:");

		// Step 2: prior action ran and frame changed with 0 A11y nodes -> realtime_canvas at 200ms!
		currentFrame = frameB;
		const frameAHash = computeObservationFingerprint({
			...makeObs(),
			frame: { base64Data: frameA, height: 720, mimeType: "image/jpeg", width: 1_280 },
		});
		let prompt2 = "";
		const step2 = await adapter.executeStep({
			goal: makeGoalRecord({ actions: 1, lastFrameHash: frameAHash }),
			pendingMessages: [],
			runModelTurn: async (prompt) => {
				prompt2 = prompt;
				return { text: "GOAL_CONTINUE: act on dynamic canvas" };
			},
			signal: new AbortController().signal,
		} satisfies GoalStepContext);
		expect(step2.kind).toBe("continue");
		if (step2.kind === "continue") expect(step2.nextRunAfterMs).toBe(200);
		expect(prompt2).toContain('<surface-control-mode mode="realtime_canvas" cadenceMs="200" />');

		// Register reflex rule and verify Global Dim / Overlay veto blocks firing
		const rule = ReflexRuleSchema.parse({
			actions: [{ op: "tap", pointerId: REFLEX_POINTER_ID_MIN, xNorm: 0.5, yNorm: 0.5 }],
			cooldownMs: 250,
			hysteresisFrames: 1,
			maxFrameAgeMs: 250,
			planeId: "android:canvas-0",
			roi: { height: 0.2, width: 0.2, x: 0.4, y: 0.4 },
			ruleId: "r-canvas",
			surfaceEpoch: "app:synthetic.canvas.alpha",
			trigger: { comparator: "gte", metric: "luma_mean", threshold: 180 },
		});
		adapter.registerGoalReflexRule("goal-cu4-demo", "android:canvas-0", rule);
		const bright = adapter.evaluateStepTelemetry({
			actionsCount: 1,
			borderLumaMean: 200,
			currentAppId: "synthetic.canvas.alpha",
			goalId: "goal-cu4-demo",
			obs: makeObs(),
			roiMetricsByRuleId: { "r-canvas": 220 },
			targetId: "android:canvas-0",
		});
		expect(bright.reflex?.fired).toHaveLength(1);

		const dimmed = adapter.evaluateStepTelemetry({
			actionsCount: 2,
			borderLumaMean: 90,
			currentAppId: "synthetic.canvas.alpha",
			goalId: "goal-cu4-demo",
			obs: makeObs(),
			roiMetricsByRuleId: { "r-canvas": 220 },
			targetId: "android:canvas-0",
		});
		expect(dimmed.reflex?.fired).toHaveLength(0);
		expect(dimmed.reflex?.vetoReason).toBe("global_dim_overlay");
		expect(dimmed.statusLine).toContain('reflexVeto="global_dim_overlay"');

		await adapter.onStop(makeGoalRecord({ actions: 2 }), false);
		expect(adapter.getSurfaceModeState("goal-cu4-demo", "android:canvas-0")).toBeUndefined();
	});
});
