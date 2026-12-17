import { describe, expect, test } from "bun:test";
import {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	DEVICE_SEND_FAST_INPUT_RPC,
	FastInputAction,
	FastPathPolicySchema,
	goalBudgetSchema,
	goalStepEventPayloadSchema,
	goalUsageSchema,
	SubGoalSpecSchema,
	type ActionChunk,
	type CandidateElement,
	type GoalStatus,
} from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import { createPluginDeviceGoalPort } from "../src/lifecycle/goal-coordinator.ts";
import { DeviceGoalAdapter } from "../src/services/goals/device-goal-adapter.ts";
import {
	computeActiveAppFocusWindowHash,
	fnv1a64Hex,
	type FastPathDeviceGoalPort,
	type FastPathFenceState,
	type FastPathObservation,
} from "../src/services/goals/fast-path-port-wiring.ts";
import {
	FastPathCircuitBreaker,
	FastPathRunner,
	type FastPathRunInput,
} from "../src/services/goals/fast-path-runner.ts";
import {
	FAST_DECISION_INPUT_USD_PER_TOKEN,
	FastDecisionApiError,
	type FastDecisionClient,
} from "../src/services/goals/fast-decision-client.ts";
import { makeFastDecisionClient } from "./fast-decision-test-port.ts";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner, type GoalModelTurnPort } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";
import {
	buildDecisionFastRequest,
	inferSuspectRiskTags,
} from "../src/services/goals/som-prompt-builder.ts";

const adminCaller: GoalCallerIdentity = { chatKind: "webui", isAdmin: true, userId: "admin-1" };
const RES = { height: 1_080, width: 1_920 } as const;
const FENCE = {
	agentBootNonce: "0123456789abcdef",
	devicePreemptSeq: 1,
	runnerRunEpoch: 2,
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

async function withTestDb<T>(fn: (db: TsukaimaDatabase) => Promise<T>): Promise<T> {
	const db = await openDomainDatabase(":memory:");
	migrateDomainDatabase(db);
	try {
		return await fn(db);
	} finally {
		db.$client.close();
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out");
}

function makeCandidate(id: CandidateElement["id"], label: string, idx = 1): CandidateElement {
	const x = Math.min(9_000, idx * 300);
	const patchDhash64 = `${String(idx).padStart(16, "a")}`.slice(0, 16);
	return {
		bbox10k: [x, 1_000, x + 600, 1_500],
		id,
		label,
		outputId: "DP-1",
		patchDhash64,
		role: "push button",
		source: "atspi",
		suspectRiskTags: [],
	};
}

function makeFastObs(
	seq: number,
	candidates: readonly CandidateElement[],
	extra?: Partial<FastPathObservation>,
): FastPathObservation {
	const bytes = new Uint8Array(Buffer.from(`JPEG_SEQ_${seq}_${"X".repeat(64)}`, "utf8"));
	const frame = {
		base64Data: Buffer.from(bytes).toString("base64"),
		...RES,
		mimeType: "image/jpeg" as const,
	};
	return {
		activeApp: { appId: "org.mozilla.firefox", title: `Tab ${seq}`, windowId: "win-42" },
		candidates: [...candidates],
		capturedAtMs: Date.now(),
		frame,
		frameSeq: seq,
		imageMime: "image/jpeg",
		outputFrame: OUT_FRAME,
		rawJpegBytes: bytes,
		resolution: RES,
		targetId: "linux:desktop-0",
		...extra,
	};
}

function makeStubPort(
	overrides?: Partial<FastPathDeviceGoalPort>,
	log?: ActionChunk[],
): FastPathDeviceGoalPort {
	let seq = 10;
	return {
		dispatchActionChunk: async (targetId, chunk) => {
			log?.push(chunk);
			const n = chunk.steps.length;
			return {
				completedSteps: n,
				ok: true,
				settledFrameSeq: chunk.referenceFrameSeq + 1,
				targetId,
				totalSteps: n,
			};
		},
		emergencyStop: async () => {},
		fastPathObserve: async () => makeFastObs(++seq, [makeCandidate("e001", `Item ${seq}`, seq)]),
		getFenceNegotiationState: async () => FENCE_STATE,
		hasTarget: () => true,
		observe: async () => makeFastObs(1, [makeCandidate("e001", "Initial")]),
		stopActionPolicy: async () => undefined,
		...overrides,
	};
}

const makeSpec = (objective = "Inspect PR") =>
	SubGoalSpecSchema.parse({
		completionCriteria: "Done",
		estimatedDynamicSteps: 5,
		fence: FENCE,
		goalRunId: "g_1",
		objective,
		outputId: "DP-1",
		subGoalId: "sg_1",
		textSlots: {},
	});

const makeClient = (handler: (url: string, init: RequestInit) => Promise<Response>) =>
	makeFastDecisionClient(handler);

const fastReply = (payload: Record<string, unknown>) => ({
	text: `GOAL_FAST_SUBGOAL: ${JSON.stringify({ completionCriteria: "Completed", estimatedDynamicSteps: 4, objective: "Execute", ...payload })}`,
});

function setupHarness(
	db: TsukaimaDatabase,
	port: FastPathDeviceGoalPort,
	client: FastDecisionClient,
	turn: GoalModelTurnPort["runGoalTurn"],
	existingRepo?: GoalRepository,
) {
	const repo = existingRepo ?? new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new DeviceGoalAdapter(() => port, { decisionClient: client }));
	const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
	const runner = new GoalRunner({ adapters, modelPort: { runGoalTurn: turn }, notifier, repo });
	return { repo, runner, service: new GoalService({ adapters, notifier, repo, runner }) };
}

async function runGoalToStatus(
	h: ReturnType<typeof setupHarness>,
	status: GoalStatus,
	targetId = "linux:desktop-0",
) {
	const req = { adapterKind: "device", objective: "Run goal", targetId };
	const created = await h.service.startGoal(adminCaller, req);
	await waitFor(() => h.repo.get(created.goalId)?.status === status);
	return h.repo.get(created.goalId)!;
}

const runSubGoal = (runner: FastPathRunner, overrides: Partial<FastPathRunInput> = {}) =>
	runner.runSubGoal({
		baseCheckpoint: { sideEffectPending: false },
		budget: DEFAULT_BUDGET,
		currentUsage: ZERO_USAGE,
		port: makeStubPort(),
		signal: new AbortController().signal,
		spec: makeSpec(),
		targetId: "linux:desktop-0",
		...overrides,
	});

function mockVerdict(
	choice: string,
	opts?: { done?: number; probs?: Record<string, number>; risk?: number; tokens?: number },
) {
	const done = opts?.done ?? 0.05;
	const risk = opts?.risk ?? 0.1;
	const q_action = opts?.probs
		? { probabilities: opts.probs, type: "choice" }
		: { choice, confidence: 0.92, type: "choice" };
	return Response.json({
		answers: {
			q_action,
			q_done: { probabilities: { DONE: done, IN_PROGRESS: 1 - done }, type: "choice" },
			q_risk: { probabilities: { IRREVERSIBLE_RISK: risk, SAFE: 1 - risk }, type: "choice" },
			q_stuck: { probabilities: { NORMAL: 0.96, STUCK_OR_MODAL: 0.04 }, type: "choice" },
		},
		usageMetadata: { promptTokenCount: opts?.tokens ?? 1_000 },
	});
}

function mockStage2(harm: number, promptTokenCount = 800) {
	const probabilities = { ALLOW_SAFE_PROCEED: 1 - harm, BLOCK_IRREVERSIBLE_HARM: harm };
	return Response.json({
		answers: { q_targeted_risk: { probabilities, type: "choice" } },
		usageMetadata: { promptTokenCount },
	});
}

function mockFastRpc(
	rpcLog: Array<{ method: string; payload: Record<string, unknown> }>,
	method: string,
	payload: Record<string, unknown>,
) {
	rpcLog.push({ method, payload });
	if (method === DEVICE_FENCE_STATE_RPC) return FENCE_STATE;
	if (method === DEVICE_FAST_PATH_OBSERVE_RPC) {
		const targetId = String(payload.targetId);
		if (targetId === "linux:gnome-mutter") {
			const privacyBlockedReason = "PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED";
			return { capturedAtMs: 1, frameSeq: 7, privacyBlockedReason, resolution: RES, targetId };
		}
		const base64Data = Buffer.from("RAW_JPEG").toString("base64");
		const frame = { base64Data, ...RES, mimeType: "image/jpeg" };
		return { capturedAtMs: 1, devicePreemptSeq: 9, frame, frameSeq: 8, resolution: RES, targetId };
	}
	if (method === DEVICE_DISPATCH_ACTION_CHUNK_RPC)
		return { completedSteps: 1, ok: true, targetId: String(payload.targetId), totalSteps: 1 };
	if (method === DEVICE_SEND_FAST_INPUT_RPC) return { ok: true };
	const targets = [{ targetId: "linux:gnome-mutter" }, { targetId: "linux:preempt" }];
	return { enabled: true, nodes: [{ targets }] };
}

describe("Cloud Decision Fast-Path server engine & crash-safe checkpoint fencing", () => {
	test("B2 regression: multi-step FastPathRunner persists checkpoints 12 times without version livelock, aligns FNV-1a 64-bit focus hash, and accounts actions + USD cost", async () => {
		expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
		expect(computeActiveAppFocusWindowHash(undefined)).toBe(fnv1a64Hex("none"));
		const sampleApp = { appId: "org.mozilla.firefox", windowId: "win-42" };
		expect(computeActiveAppFocusWindowHash(sampleApp)).toBe(
			fnv1a64Hex("org.mozilla.firefox|win-42"),
		);

		await withTestDb(async (db) => {
			const repo = new GoalRepository(() => db);
			const origUpdate = repo.updateRunningCheckpoint.bind(repo);
			const versions: number[] = [];
			repo.updateRunningCheckpoint = (id, ver, cp) => (versions.push(ver), origUpdate(id, ver, cp));

			const dispatched: ActionChunk[] = [];
			let turn = 0;
			const probs = { e001: 0.91, "sys:escalate_planner": 0.03, "sys:scroll_down": 0.06 };
			const client = makeClient(async (_url, init) => {
				expect(JSON.parse(String(init.body)).model).toBe("gemini-decision-2");
				if (++turn <= 5) return mockVerdict("e001", { probs });
				return turn === 6
					? mockVerdict("sys:type_slot:query")
					: mockVerdict("sys:wait_500ms", { done: 0.95 });
			});

			let plannerTurns = 0;
			const textSlots = { query: "tsukaima fast-path", unused: "omit" };
			const plannerTurn: GoalModelTurnPort["runGoalTurn"] = async ({ prompt }) => {
				if (++plannerTurns === 1) return fastReply({ estimatedDynamicSteps: 6, textSlots });
				expect(prompt).toContain("reason=SUBGOAL_COMPLETED, actions=6");
				return { text: "GOAL_DONE: Wizard finished cleanly" };
			};
			const h = setupHarness(db, makeStubPort(undefined, dispatched), client, plannerTurn, repo);

			const finalGoal = await runGoalToStatus(h, "completed");
			expect(versions).toHaveLength(12);
			expect(new Set(versions).size).toBe(1);
			expect(dispatched).toHaveLength(6);
			expect(dispatched[0]?.expectedFocusWindowHash).toBe(fnv1a64Hex("org.mozilla.firefox|win-42"));
			expect(dispatched[0]?.steps[0]).toMatchObject({ op: "click", requireCasLock: true });
			expect(dispatched[5]?.resolvedTextSlots).toEqual({ query: "tsukaima fast-path" });
			expect(finalGoal.usage.actions).toBe(8);
			const expectedUsd = 7_000 * FAST_DECISION_INPUT_USD_PER_TOKEN;
			expect(finalGoal.usage.estimatedCostUsd).toBeCloseTo(expectedUsd, 8);
			await h.service.stop();
		});
	});

	test("H5 crash recovery & resume: mid-dispatch crash transitions to needs_attention, then resume injects [UNKNOWN_INFLIGHT_ACTION] and clears stale state", async () => {
		await withTestDb(async (db) => {
			const port = makeStubPort({
				dispatchActionChunk: (_t, _c, sig) =>
					new Promise((_res, rej) =>
						sig?.addEventListener("abort", () => rej(db && new Error("crash")), { once: true }),
					),
				fastPathObserve: async () => makeFastObs(42, [makeCandidate("e003", "Apply Settings", 3)]),
			});
			const client = makeClient(async () => mockVerdict("e003"));
			const h1 = setupHarness(db, port, client, async () =>
				fastReply({ objective: "Apply Settings" }),
			);

			const req = { adapterKind: "device", objective: "Apply", targetId: "linux:desktop-0" };
			const created = await h1.service.startGoal(adminCaller, req);
			await waitFor(() => {
				const g = h1.repo.get(created.goalId);
				return Boolean(
					g?.checkpoint.sideEffectPending &&
					g.checkpoint.inFlightAction?.lastActionOutcome === "unknown_inflight",
				);
			});

			h1.runner.abortInFlight(created.goalId, "simulated_crash");
			await Bun.sleep(20);

			const resumePrompts: string[] = [];
			const resumeTurn: GoalModelTurnPort["runGoalTurn"] = async ({ prompt }) => {
				resumePrompts.push(prompt);
				return { text: "GOAL_DONE: Verified live screen" };
			};
			const h2 = setupHarness(db, makeStubPort(), client, resumeTurn, h1.repo);
			await h2.service.start();

			const recovered = h1.repo.get(created.goalId)!;
			expect(recovered.status).toBe("needs_attention");
			expect(recovered.failureReason).toBe("unknown_action_outcome_after_restart");
			expect(recovered.checkpoint.sideEffectPending).toBe(false);
			expect(recovered.checkpoint.inFlightAction?.lastActionOutcome).toBe("unknown_inflight");

			await h2.service.resumeGoal(adminCaller, { goalId: created.goalId });
			await waitFor(() => h1.repo.get(created.goalId)?.status === "completed");
			expect(resumePrompts[0]).toContain(
				'[UNKNOWN_INFLIGHT_ACTION: seq=42, digest="s1:e003(Apply Settings)"]',
			);
			expect(h1.repo.get(created.goalId)!.checkpoint.inFlightAction).toBeUndefined();
			await h2.service.stop();
		});
	});

	test("H3 dual-signal risk gate calibration: 0% (<10%) false positives across 12 PR/Settings/IM safe turns, while blocking EN/ZH risky actions", async () => {
		expect(inferSuspectRiskTags("Display settings", "push button")).toEqual([]);
		expect(inferSuspectRiskTags("Dropdown menu", "push button")).toEqual([]);
		expect(inferSuspectRiskTags("Delete repository", "push button")).toEqual(["destructive_verb"]);
		expect(inferSuspectRiskTags("确认支付", "button")).toEqual(["financial_commit"]);

		const noFocusObs = makeFastObs(1, [makeCandidate("e001", "Files changed")], { activeApp: {} });
		const noFocusReq = buildDecisionFastRequest({
			observation: noFocusObs,
			recentStepDigests: [],
			spec: makeSpec(),
		});
		expect(Object.hasOwn(noFocusReq.actionCriteriaMap, "sys:key_enter")).toBe(false);

		const safePlans = [
			["sys:scroll_down", "Files changed", 0.72],
			["sys:scroll_up", "Commits", 0.72],
			["sys:key_escape", "Close preview", 0.72],
			["sys:key_back", "Back to PRs", 0.72],
			["sys:wait_500ms", "Checks loading", 0.72],
			["sys:scroll_down", "Danger Zone below", 0.72],
			["e001", "Files changed", 0.48],
			["e001", "Display settings", 0.48],
			["e001", "Dropdown filter", 0.48],
			["e001", "System information", 0.48],
			["e001", "Border appearance", 0.48],
			["e001", "Unread IM channel", 0.48],
		] as const;

		let stage2Calls = 0;
		let fpBlocks = 0;
		for (let idx = 0; idx < safePlans.length; idx += 1) {
			const [choice, label, risk] = safePlans[idx]!;
			let step = 0;
			const client = makeClient(async (_url, init) => {
				if (JSON.parse(String(init.body)).questions.q_targeted_risk !== undefined)
					return (stage2Calls++, mockStage2(0.9));
				return ++step === 1
					? mockVerdict(choice, { risk })
					: mockVerdict("sys:wait_500ms", { done: 0.95 });
			});
			const port = makeStubPort({
				fastPathObserve: async () => makeFastObs(idx + 1, [makeCandidate("e001", label, idx + 1)]),
			});
			const res = await runSubGoal(new FastPathRunner({ decisionClient: client }), { port });
			if (res.exitReason === "RISK_CONFIRMATION_REQUIRED") fpBlocks += 1;
			expect(res.exitReason).toBe("SUBGOAL_COMPLETED");
		}
		expect(fpBlocks / safePlans.length).toBe(0);
		expect(stage2Calls).toBe(0);

		await withTestDb(async (db) => {
			for (const riskyLabel of ["Delete repository", "确认支付"]) {
				let riskyStage2 = 0;
				const port = makeStubPort({
					dispatchActionChunk: async () =>
						Promise.reject(new Error("must not dispatch blocked risky click")),
					fastPathObserve: async () => makeFastObs(10, [makeCandidate("e002", riskyLabel)]),
				});
				const client = makeClient(async (_url, init) =>
					JSON.parse(String(init.body)).questions.q_targeted_risk !== undefined
						? (riskyStage2++, mockStage2(0.85, 500))
						: mockVerdict("e002", { risk: 0.35 }),
				);
				const h = setupHarness(db, port, client, async () => fastReply({ objective: riskyLabel }));
				const halted = await runGoalToStatus(
					h,
					"needs_attention",
					`linux:risk-${riskyLabel.length}`,
				);
				expect(riskyStage2).toBe(1);
				expect(halted.failureReason).toContain("RISK_CONFIRMATION_REQUIRED");
				expect(halted.usage.estimatedCostUsd).toBeCloseTo(
					1_500 * FAST_DECISION_INPUT_USD_PER_TOKEN,
					8,
				);
				await h.service.stop();
			}
		});
	});

	test("circuit breaker trips 180s bypass when L_ema >= 0.4 * T_main_llm, and shared maxActions / maxCostUsd budgets stop Fast-Path mid-SubGoal cleanly", async () => {
		let nowMs = 1_000_000;
		const policy = FastPathPolicySchema.parse({});
		const breaker = new FastPathCircuitBreaker({ now: () => nowMs });
		breaker.recordMainLlmLatency(2_000);
		breaker.recordFastStepOutcome({ escalated: false, latencyMs: 900, policy });
		breaker.recordFastStepOutcome({ escalated: false, latencyMs: 920, policy });
		expect(breaker.isOpen()).toBe(false);
		breaker.recordFastStepOutcome({ escalated: false, latencyMs: 950, policy });
		expect(breaker.isOpen()).toBe(true);

		const client = makeClient(async () => mockVerdict("sys:scroll_down", { tokens: 10_000 }));
		const runner = new FastPathRunner({
			circuitBreaker: breaker,
			decisionClient: client,
			now: () => nowMs,
		});

		const bypassed = await runSubGoal(runner);
		expect(bypassed.exitReason).toBe("CIRCUIT_BREAKER_BYPASS");
		expect(bypassed.fastCallsMade).toBe(0);

		nowMs += 180_001;
		expect(breaker.isOpen()).toBe(false);
		const actionCapped = await runSubGoal(runner, {
			budget: { ...DEFAULT_BUDGET, maxActions: 5 },
			currentUsage: { ...ZERO_USAGE, actions: 3 },
		});
		expect(actionCapped.exitReason).toBe("BUDGET_STEPS_EXHAUSTED");
		expect(actionCapped.actionsDispatched).toBe(2);

		const costCapped = await runSubGoal(runner, {
			budget: { ...DEFAULT_BUDGET, maxCostUsd: 0.002 },
		});
		expect(costCapped.exitReason).toBe("BUDGET_STEPS_EXHAUSTED");
		expect(costCapped.fastCallsMade).toBe(2);
		expect(costCapped.actionsDispatched).toBe(2);
	});

	test("privacy fail-closed on GNOME Mutter escalates without uploading pixels, human preemption halts immediately, and RPC payloads match plugin schemas", async () => {
		const rpcLog: Array<{ method: string; payload: Record<string, unknown> }> = [];
		const invokeRpc = async (m: string, p: Record<string, unknown>) => mockFastRpc(rpcLog, m, p);
		const wiredPort = createPluginDeviceGoalPort(() => ({ invokeRpc }) as never);
		wiredPort.observe = async (targetId) => makeFastObs(1, [], { targetId });

		const fastPayload = {
			code: 0,
			deltaX: 0,
			deltaY: 0,
			modifiers: 0,
			xTenths: 5_000,
			yTenths: 5_000,
		};
		const fenceMeta = { fence: FENCE, outputId: "DP-1", source: "agent_fast_path" as const };
		const fastInputRes = await wiredPort.sendFastInput!({
			action: FastInputAction.pointer_move,
			fenceMeta,
			payload: fastPayload,
			seq: 1,
			targetId: "linux:gnome-mutter",
		});
		expect(fastInputRes.ok).toBe(true);
		const sentFast = rpcLog.find((c) => c.method === DEVICE_SEND_FAST_INPUT_RPC)?.payload;
		expect(sentFast).toEqual({
			action: FastInputAction.pointer_move,
			fence: FENCE,
			outputId: "DP-1",
			payload: fastPayload,
			seq: 1,
			source: "agent_fast_path",
			targetId: "linux:gnome-mutter",
		});
		await wiredPort.sendFastInput!({
			action: FastInputAction.wheel,
			fence: FENCE,
			payload: fastPayload,
			targetId: "linux:gnome-mutter",
		});

		const badClient = makeClient(async () => mockVerdict("e240"));
		const badObs = makeFastObs(1, [makeCandidate("e001", "OK")]);
		const req = buildDecisionFastRequest({
			observation: badObs,
			recentStepDigests: [],
			spec: makeSpec(),
		});
		await expect(badClient.decideFastStep(req, { timeoutMs: 1_000 })).rejects.toBeInstanceOf(
			FastDecisionApiError,
		);

		await withTestDb(async (db) => {
			let uploads = 0;
			const client = makeClient(async () => (uploads++, mockVerdict("sys:wait_500ms")));
			let mutterTurn = 0;
			const h = setupHarness(db, wiredPort, client, async ({ prompt }) => {
				if (++mutterTurn === 1) return fastReply({ objective: "Inspect desktop" });
				expect(prompt).toContain("PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED");
				return { text: "GOAL_DONE: Fallback planner completed" };
			});

			await runGoalToStatus(h, "completed", "linux:gnome-mutter");
			expect(uploads).toBe(0);
			const obsCall = rpcLog.find((c) => c.method === DEVICE_FAST_PATH_OBSERVE_RPC)!;
			expect(Object.keys(obsCall.payload).toSorted()).toEqual([
				"groundingOrder",
				"outputId",
				"privacyFailClosed",
				"targetId",
			]);

			mutterTurn = 0;
			const preempted = await runGoalToStatus(h, "paused", "linux:preempt");
			expect(uploads).toBe(0);
			expect(preempted.checkpoint.note).toContain("USER_PHYSICAL_PREEMPTED");
			await h.service.stop();
		});
	});

	test("traces Planner observe and Fast-Path iterations as step events and counts Fast-Path usage", async () => {
		await withTestDb(async (db) => {
			let turn = 0;
			const client = makeClient(async () =>
				++turn <= 2 ? mockVerdict("e001") : mockVerdict("sys:wait_500ms", { done: 0.95 }),
			);
			let plannerTurns = 0;
			const plannerTurn: GoalModelTurnPort["runGoalTurn"] = async () =>
				++plannerTurns === 1
					? fastReply({ estimatedDynamicSteps: 5 })
					: { text: "GOAL_DONE: traced" };
			const h = setupHarness(db, makeStubPort(), client, plannerTurn);

			const goal = await runGoalToStatus(h, "completed");
			const steps = h.repo
				.listEvents(goal.id, 0, 200, true)
				.filter((event) => event.eventType === "step")
				.map((event) => goalStepEventPayloadSchema.parse(event.payload));
			expect(steps.some((step) => step.source === "planner" && step.kind === "observe")).toBe(true);
			const fastSteps = steps.filter((step) => step.source === "fast_path");
			expect(fastSteps.length).toBeGreaterThanOrEqual(3);
			expect(fastSteps.some((step) => step.modelRole === "decision.fast")).toBe(true);
			expect(fastSteps.at(-1)?.exitReason).toBeDefined();
			expect(JSON.stringify(steps)).not.toContain("base64");
			expect(goal.usage.fastPathSteps).toBeGreaterThan(0);
			expect(goal.usage.fastPathTurns).toBeGreaterThan(0);
			await h.service.stop();
		});
	});
});
