import { describe, expect, test } from "bun:test";
import type {
	GoalActionInput,
	GoalCreateInput,
	GoalEvent,
	GoalListInput,
	GoalRecord,
	GoalSendInput,
	GoalStartResult,
	GoalStatus,
	RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import type { AgentCapability, AuthChain } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import {
	type RealtimeGoalControlArgs,
	type RealtimeGoalControlPort,
	type RealtimeGoalControlSession,
} from "../src/services/realtime/realtime-goal-control.ts";
import {
	RealtimeToolBridge,
	type RealtimeToolBridgeTimer,
} from "../src/services/realtime/realtime-tool-bridge.ts";
import {
	START_MS,
	TARGET_ID,
	createFixture,
	fenceHint,
	frame,
	liveFence,
} from "./realtime-stale-call-harness.ts";

const REALTIME_SESSION_ID = "rtc_0123456789abcdef01234567";

class FakeTimer implements RealtimeToolBridgeTimer {
	readonly active = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	readonly scheduled: number[] = [];
	#nextHandle = 0;

	setTimeout(callback: () => void, ms: number): unknown {
		const handle = ++this.#nextHandle;
		this.active.set(handle, { callback, ms });
		this.scheduled.push(ms);
		return handle;
	}

	clearTimeout(handle: unknown): void {
		this.active.delete(handle as number);
	}
}

function goalRecord(overrides: Partial<GoalRecord> = {}): GoalRecord {
	return {
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "device",
		allowedCapabilities: ["device.observe", "device.act"],
		budget: {
			maxActions: 60,
			maxConsecutiveFailures: 3,
			maxIdleMs: 600_000,
			maxModelTurns: 24,
			maxWallTimeMs: 1_800_000,
		},
		checklist: [],
		checkpoint: { sideEffectPending: false },
		constraints: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		durableConversationId: "conv_synthetic_goal",
		failureReason: null,
		id: "goal_1",
		lastHeartbeatAt: null,
		nextRunAt: null,
		notebookKey: "goal-synthetic",
		notificationState: { lastNotifiedEventSeq: 0, terminalNotified: false },
		objective: "Synthetic objective",
		originChatKind: "webui",
		ownerDisplayName: "Synthetic Operator",
		ownerIsAdmin: true,
		ownerPlatformId: null,
		ownerUserId: "synthetic-user",
		parentChatObjectId: null,
		parentSessionId: "conv_synthetic_parent",
		sessionId: "conv_synthetic_goal",
		stage: "initializing",
		status: "waiting",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		summary: "Synthetic progress summary",
		targetId: TARGET_ID,
		title: "Synthetic Goal",
		updatedAt: "2026-01-01T00:00:00.000Z",
		usage: {
			actions: 0,
			consecutiveFailures: 0,
			estimatedCostUsd: 0,
			fastPathSteps: 0,
			fastPathTurns: 0,
			modelTurns: 0,
			stagnantObservations: 0,
			toolCalls: 0,
			wallTimeMs: 0,
		},
		version: 1,
		...overrides,
	};
}

function goalEvent(): GoalEvent {
	return {
		actorId: "synthetic-user",
		actorKind: "admin",
		createdAt: "2026-01-01T00:00:01.000Z",
		eventType: "steer_received",
		goalId: "goal_1",
		id: "event_1",
		idempotencyKey: null,
		payload: { message: "Synthetic steer", mode: "steer" },
		seq: 1,
	};
}

function syntheticAuthChain(): AuthChain {
	return {
		chainId: "chain_realtime_synthetic",
		deniedCapabilities: new Set<AgentCapability>(["device.shell"]),
		deniedTools: new Set<string>(["device_exec"]),
		effectiveCapabilities: new Set<AgentCapability>([
			"device.act",
			"device.observe",
			"goal.control",
			"goal.create",
		]),
		inheritedHooks: [],
		lineage: [],
		principal: {
			chatKind: "webui",
			id: "synthetic-user",
			isAdmin: true,
			kind: "web",
		},
		rootConversationId: "conv_synthetic_realtime",
		surface: "realtime",
		tainted: false,
	};
}

type PortCall = { readonly args: readonly unknown[]; readonly method: string };

function createFakeGoalPort() {
	const calls: PortCall[] = [];
	let currentGoal = goalRecord();
	const port: RealtimeGoalControlPort = {
		getGoal(caller: GoalCallerIdentity, goalId: string): GoalRecord {
			calls.push({ args: [caller, goalId], method: "getGoal" });
			if (goalId !== currentGoal.id) {
				throw Object.assign(new Error(`Goal not found: ${goalId}`), { code: "NOT_FOUND" });
			}
			return currentGoal;
		},
		listGoals(caller: GoalCallerIdentity, input?: GoalListInput): readonly GoalRecord[] {
			calls.push({ args: [caller, input], method: "listGoals" });
			return [currentGoal];
		},
		async pauseGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
			calls.push({ args: [caller, input], method: "pauseGoal" });
			currentGoal = goalRecord({ id: input.goalId, status: "paused" });
			return currentGoal;
		},
		async resumeGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
			calls.push({ args: [caller, input], method: "resumeGoal" });
			currentGoal = goalRecord({ id: input.goalId, status: "waiting" });
			return currentGoal;
		},
		async sendToGoal(
			caller: GoalCallerIdentity,
			input: GoalSendInput,
		): Promise<{
			readonly duplicate: boolean;
			readonly event: GoalEvent;
			readonly goal: GoalRecord;
		}> {
			calls.push({ args: [caller, input], method: "sendToGoal" });
			return { duplicate: false, event: goalEvent(), goal: currentGoal };
		},
		async startGoal(
			caller: GoalCallerIdentity,
			input: GoalCreateInput,
			options: { readonly parentAuthChain: AuthChain },
		): Promise<GoalStartResult> {
			calls.push({ args: [caller, input, options], method: "startGoal" });
			return {
				created: true,
				goalId: currentGoal.id,
				notebookKey: "goal-synthetic",
				sessionId: currentGoal.sessionId,
				status: "pending",
			};
		},
		async stopGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord> {
			calls.push({ args: [caller, input], method: "stopGoal" });
			currentGoal = goalRecord({ id: input.goalId, status: "cancelled" });
			return currentGoal;
		},
	};
	return {
		calls,
		callsFor: (method: string) => calls.filter((call) => call.method === method),
		port,
	};
}

function createGoalControlFixture(options?: { readonly goalStatuses?: readonly GoalStatus[] }) {
	const core = createFixture({
		frame: frame({ frameSeq: 5 }),
		...(options?.goalStatuses === undefined ? {} : { goalStatuses: options.goalStatuses }),
	});
	const audits: AuditEntry[] = [];
	const fakeGoalPort = createFakeGoalPort();
	const session: RealtimeGoalControlSession = {
		authChain: syntheticAuthChain(),
		caller: {
			chatKind: "webui",
			displayName: "Synthetic Operator",
			isAdmin: true,
			sessionId: REALTIME_SESSION_ID,
			userId: "synthetic-user",
		},
	};
	const timer = new FakeTimer();
	let nextApproval = 0;
	const bridge = new RealtimeToolBridge({
		audit: (entry) => {
			audits.push(entry);
		},
		createApprovalId: () => `approval_${++nextApproval}`,
		frameRing: core.ring,
		goalControl: fakeGoalPort.port,
		goalSessionFor: (sessionId) => (sessionId === REALTIME_SESSION_ID ? session : undefined),
		goalStatusesForTarget: core.ports.goalStatusesForTarget,
		invokeRpc: async () => {
			throw new Error("goal_control_should_not_call_rpc");
		},
		leaseManager: core.leaseManager,
		liveFenceReader: core.ports.liveFenceReader,
		now: () => core.clock.current,
		targetId: TARGET_ID,
		timer,
	});
	return {
		...core,
		audits,
		bridge,
		goalPort: fakeGoalPort,
		session,
		timer,
	};
}

function goalInput(args: RealtimeGoalControlArgs, callId: string): RealtimeToolInvokeInput {
	return {
		call: { arguments: args, toolName: "realtime_goal_control" },
		fence: fenceHint({ callId }),
		realtimeSessionId: REALTIME_SESSION_ID,
	};
}

describe("RealtimeToolBridge realtime_goal_control", () => {
	test("runs status, pause, and non-emergency stop immediately without approval", async () => {
		const fixture = createGoalControlFixture();

		const statusStartedAt = performance.now();
		const status = await fixture.bridge.invokeTool(goalInput({ action: "status" }, "call_status"));
		expect(performance.now() - statusStartedAt).toBeLessThan(150);
		expect(status).toMatchObject({
			call_id: "call_status",
			is_error: false,
			name: "realtime_goal_control",
			result: {
				action: "status",
				goals: [{ goalId: "goal_1", status: "waiting" }],
				ok: true,
			},
		});
		expect(fixture.goalPort.callsFor("listGoals")).toHaveLength(1);

		const pauseStartedAt = performance.now();
		const paused = await fixture.bridge.invokeTool(
			goalInput({ action: "pause", goalId: "goal_1" }, "call_pause"),
		);
		expect(performance.now() - pauseStartedAt).toBeLessThan(150);
		expect(paused).toMatchObject({
			call_id: "call_pause",
			is_error: false,
			result: { action: "pause", goalId: "goal_1", ok: true },
		});

		const stopStartedAt = performance.now();
		const stopped = await fixture.bridge.invokeTool(
			goalInput({ action: "stop", emergency: false, goalId: "goal_1" }, "call_stop"),
		);
		expect(performance.now() - stopStartedAt).toBeLessThan(150);
		expect(stopped).toMatchObject({
			call_id: "call_stop",
			is_error: false,
			result: { action: "stop", goalId: "goal_1", ok: true },
		});
		expect(fixture.goalPort.callsFor("stopGoal")[0]?.args).toEqual([
			fixture.session.caller,
			{ emergency: false, goalId: "goal_1" },
		]);
		expect(fixture.bridge.pendingApproval()).toBeUndefined();
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.timer.active.size).toBe(0);
	});

	test("requires approval for start and passes the realtime AuthChain as parentAuthChain", async () => {
		const fixture = createGoalControlFixture();

		const pending = await fixture.bridge.invokeTool(
			goalInput({ action: "start", objective: "Synthetic delegated objective" }, "call_start"),
		);

		expect(pending).toEqual({
			call_id: "call_start",
			event_type: "function_result",
			is_error: false,
			name: "realtime_goal_control",
			result: {
				ok: false,
				pendingConfirmation: true,
				approvalId: "approval_1",
				status: "awaiting_operator_ui_approval",
			},
		});
		expect(fixture.goalPort.calls).toEqual([]);
		expect(fixture.leaseManager.leaseFor(TARGET_ID)).toMatchObject({
			expiresAtMs: START_MS + 16_000,
			kind: "approval_hold",
		});
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(true);

		const resolved = await fixture.bridge.resolveApproval("approval_1", "approve");

		expect(resolved).toMatchObject({
			call_id: "call_start",
			is_error: false,
			name: "realtime_goal_control",
			result: {
				action: "start",
				created: true,
				goalId: "goal_1",
				ok: true,
				targetId: TARGET_ID,
			},
		});
		const startCalls = fixture.goalPort.callsFor("startGoal");
		expect(startCalls).toHaveLength(1);
		expect(startCalls[0]?.args.slice(0, 2)).toEqual([
			fixture.session.caller,
			{
				adapterKind: "device",
				objective: "Synthetic delegated objective",
				targetId: TARGET_ID,
			},
		]);
		const startOptions = startCalls[0]?.args[2] as {
			readonly parentAuthChain: AuthChain;
		};
		expect(startOptions.parentAuthChain).toBe(fixture.session.authChain);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.audits.map((entry) => entry.action)).toEqual([
			"realtime.goal_control",
			"realtime.approval.resolve",
		]);
		expect(fixture.audits.every((entry) => entry.result === "ok")).toBe(true);
	});

	test("requires approval for resume and emergency stop before executing them", async () => {
		const scenarios: Array<{
			readonly args: RealtimeGoalControlArgs;
			readonly expectedInput: GoalActionInput;
			readonly method: "resumeGoal" | "stopGoal";
		}> = [
			{
				args: { action: "resume", goalId: "goal_1" },
				expectedInput: { goalId: "goal_1" },
				method: "resumeGoal",
			},
			{
				args: { action: "stop", emergency: true, goalId: "goal_1" },
				expectedInput: { emergency: true, goalId: "goal_1" },
				method: "stopGoal",
			},
		];
		for (const scenario of scenarios) {
			const fixture = createGoalControlFixture();
			const callId = `call_${scenario.args.action}`;

			const pending = await fixture.bridge.invokeTool(goalInput(scenario.args, callId));

			expect(pending).toMatchObject({
				call_id: callId,
				is_error: false,
				result: {
					approvalId: "approval_1",
					pendingConfirmation: true,
					status: "awaiting_operator_ui_approval",
				},
			});
			expect(fixture.goalPort.calls).toEqual([]);

			const resolved = await fixture.bridge.resolveApproval("approval_1", "approve");

			expect(resolved).toMatchObject({
				call_id: callId,
				is_error: false,
				result: { action: scenario.args.action, goalId: "goal_1", ok: true },
			});
			expect(fixture.goalPort.callsFor(scenario.method)[0]?.args).toEqual([
				fixture.session.caller,
				scenario.expectedInput,
			]);
		}
	});

	test("requires approval for every steer mode and forwards the exact mode", async () => {
		const cases: Array<{
			readonly mode?: "steer" | "follow_up" | "update_objective";
			readonly expectedMode: string;
		}> = [
			{ expectedMode: "steer" },
			{ expectedMode: "steer", mode: "steer" },
			{ expectedMode: "follow_up", mode: "follow_up" },
			{ expectedMode: "update_objective", mode: "update_objective" },
		];
		for (const testCase of cases) {
			const fixture = createGoalControlFixture();
			const args: RealtimeGoalControlArgs = {
				action: "steer",
				goalId: "goal_1",
				message: "Synthetic steer message",
				...(testCase.mode === undefined ? {} : { mode: testCase.mode }),
			};
			const callId = `call_steer_${testCase.expectedMode}_${testCase.mode === undefined ? "default" : "explicit"}`;

			const pending = await fixture.bridge.invokeTool(goalInput(args, callId));

			expect(pending).toMatchObject({
				call_id: callId,
				is_error: false,
				result: { pendingConfirmation: true },
			});
			expect(fixture.goalPort.calls).toEqual([]);

			const resolved = await fixture.bridge.resolveApproval("approval_1", "approve");

			expect(resolved).toMatchObject({
				call_id: callId,
				is_error: false,
				result: {
					action: "steer",
					goalId: "goal_1",
					mode: testCase.expectedMode,
					ok: true,
				},
			});
			expect(fixture.goalPort.callsFor("sendToGoal")[0]?.args).toEqual([
				fixture.session.caller,
				{
					goalId: "goal_1",
					message: "Synthetic steer message",
					mode: testCase.expectedMode,
				},
			]);
		}
	});

	test("allows an approved steer while the target Goal is running", async () => {
		const fixture = createGoalControlFixture({ goalStatuses: ["running"] });
		const pending = await fixture.bridge.invokeTool(
			goalInput(
				{ action: "steer", goalId: "goal_1", message: "Synthetic running steer" },
				"call_steer_running",
			),
		);
		expect(pending).toMatchObject({
			call_id: "call_steer_running",
			is_error: false,
			result: { pendingConfirmation: true },
		});

		const resolved = await fixture.bridge.resolveApproval("approval_1", "approve");

		expect(resolved).toMatchObject({
			call_id: "call_steer_running",
			is_error: false,
			result: { action: "steer", goalId: "goal_1", mode: "steer", ok: true },
		});
		expect(fixture.goalPort.callsFor("sendToGoal")).toHaveLength(1);
	});

	test("deny releases a Goal-control approval without executing it", async () => {
		const fixture = createGoalControlFixture();
		await fixture.bridge.invokeTool(
			goalInput({ action: "resume", goalId: "goal_1" }, "call_resume_denied"),
		);

		const result = await fixture.bridge.resolveApproval("approval_1", "deny");

		expect(result).toMatchObject({
			call_id: "call_resume_denied",
			is_error: true,
			result: { aborted: true, code: "APPROVAL_DENIED" },
		});
		expect(fixture.goalPort.calls).toEqual([]);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
	});

	test("rejects Goal-control approval on live fence drift", async () => {
		const fixture = createGoalControlFixture();
		await fixture.bridge.invokeTool(
			goalInput({ action: "start", objective: "Synthetic drifted objective" }, "call_drift"),
		);
		fixture.setLive(liveFence({ focusWindowHash: "ffffffffffffffff" }));

		const result = await fixture.bridge.resolveApproval("approval_1", "approve");

		expect(result).toMatchObject({
			call_id: "call_drift",
			is_error: true,
			result: { aborted: true, code: "APP_DRIFT_OR_BLOCKED" },
		});
		expect(fixture.goalPort.calls).toEqual([]);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
	});

	test("APPROVAL_PENDING_MUTEX blocks immediate mutations but allows read-only status", async () => {
		const fixture = createGoalControlFixture();
		await fixture.bridge.invokeTool(
			goalInput({ action: "start", objective: "Synthetic mutex objective" }, "call_start"),
		);

		const blockedPause = await fixture.bridge.invokeTool(
			goalInput({ action: "pause", goalId: "goal_1" }, "call_pause_blocked"),
		);
		const allowedStatus = await fixture.bridge.invokeTool(
			goalInput({ action: "status" }, "call_status_allowed"),
		);

		expect(blockedPause).toMatchObject({
			call_id: "call_pause_blocked",
			is_error: true,
			result: { aborted: true, code: "APPROVAL_PENDING_MUTEX" },
		});
		expect(allowedStatus).toMatchObject({
			call_id: "call_status_allowed",
			is_error: false,
			result: { action: "status", ok: true },
		});
		expect(fixture.goalPort.callsFor("pauseGoal")).toEqual([]);
		expect(fixture.goalPort.callsFor("listGoals")).toHaveLength(1);

		await fixture.bridge.resolveApproval("approval_1", "deny");
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
	});
});
