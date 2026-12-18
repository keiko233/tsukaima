import { describe, expect, test } from "bun:test";
import {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	type CandidateElement,
	type GoalStatus,
	type RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import { REALTIME_APPROVAL_TTL_MS } from "../src/services/realtime/realtime-approval-store.ts";
import {
	RealtimeToolBridge,
	type RealtimeToolBridgeTimer,
} from "../src/services/realtime/realtime-tool-bridge.ts";
import type { RealtimeLiveFence } from "../src/services/realtime/stale-call-gate.ts";
import {
	DUAL_FENCE,
	OUTPUT_FRAME,
	START_MS,
	TARGET_ID,
	candidate,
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

function riskyCandidate(): CandidateElement {
	return candidate({ id: "e001", suspectRiskTags: ["destructive_verb"] });
}

function riskyFrame(frameSeq: number, capturedAtMs = START_MS) {
	return frame({
		capturedAtMs,
		frameSeq,
		resolvedCandidates: [riskyCandidate()],
	});
}

function riskyActInput(options?: {
	readonly callId?: string;
	readonly referenceFrameSeq?: number;
}): RealtimeToolInvokeInput {
	const referenceFrameSeq = options?.referenceFrameSeq ?? 5;
	return {
		call: {
			arguments: {
				candidateIds: ["e001"],
				intentSummary: "Approve synthetic risky action",
				referenceFrameSeq,
				steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
			},
			toolName: "realtime_device_act",
		},
		fence: fenceHint({ callId: options?.callId ?? "call_risky" }),
		realtimeSessionId: REALTIME_SESSION_ID,
	};
}

function benignActInput(options?: {
	readonly callId?: string;
	readonly referenceFrameSeq?: number;
}): RealtimeToolInvokeInput {
	const referenceFrameSeq = options?.referenceFrameSeq ?? 5;
	return {
		call: {
			arguments: {
				candidateIds: ["e001"],
				intentSummary: "Click synthetic safe control",
				referenceFrameSeq,
				steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
			},
			toolName: "realtime_device_act",
		},
		fence: fenceHint({ callId: options?.callId ?? "call_benign" }),
		realtimeSessionId: REALTIME_SESSION_ID,
	};
}

const DEFAULT_ACTION_RESULT = async (): Promise<unknown> => ({
	completedSteps: 1,
	ok: true,
	targetId: TARGET_ID,
	totalSteps: 1,
});

function createApprovalFixture(options?: {
	readonly frame?: ReturnType<typeof frame>;
	readonly goalStatuses?: readonly GoalStatus[];
}) {
	const core = createFixture({
		...(options?.frame === undefined ? {} : { frame: options.frame }),
		...(options?.goalStatuses === undefined ? {} : { goalStatuses: options.goalStatuses }),
	});
	const audits: AuditEntry[] = [];
	const calls: Array<{ readonly input: unknown; readonly method: string }> = [];
	const timer = new FakeTimer();
	let nextApproval = 0;
	let handler: (method: string, input: unknown) => Promise<unknown> = DEFAULT_ACTION_RESULT;
	const bridge = new RealtimeToolBridge({
		audit: (entry) => {
			audits.push(entry);
		},
		createApprovalId: () => `approval_${++nextApproval}`,
		frameRing: core.ring,
		goalStatusesForTarget: core.ports.goalStatusesForTarget,
		invokeRpc: async (method, input) => {
			calls.push({ input, method });
			return await handler(method, input);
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
		calls,
		setRpcHandler: (next: (method: string, input: unknown) => Promise<unknown>) => {
			handler = next;
		},
		timer,
	};
}

describe("RealtimeToolBridge two-phase approval", () => {
	test("returns pendingConfirmation within 200 ms and freezes the approval snapshot", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		const startedAt = performance.now();

		const result = await fixture.bridge.invokeTool(riskyActInput());

		expect(performance.now() - startedAt).toBeLessThan(200);
		expect(result).toEqual({
			call_id: "call_risky",
			event_type: "function_result",
			is_error: false,
			name: "realtime_device_act",
			result: {
				ok: false,
				pendingConfirmation: true,
				approvalId: "approval_1",
				status: "awaiting_operator_ui_approval",
			},
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(true);
		expect(fixture.leaseManager.leaseFor(TARGET_ID)).toMatchObject({
			expiresAtMs: START_MS + 16_000,
			kind: "approval_hold",
		});
		const pending = fixture.bridge.pendingApproval();
		expect(pending).toMatchObject({
			approvalId: "approval_1",
			expiresAtMs: START_MS + REALTIME_APPROVAL_TTL_MS,
			targetId: TARGET_ID,
		});
		expect(Object.isFrozen(pending)).toBe(true);
		expect(Object.isFrozen(pending?.frameSnapshot)).toBe(true);
		expect(Object.isFrozen(pending?.frameSnapshot?.resolvedCandidates)).toBe(true);
		const execution = pending?.execution;
		expect(execution?.kind).toBe("device_act");
		if (execution?.kind !== "device_act") throw new Error("expected device action");
		expect(Object.isFrozen(execution.chunk.steps)).toBe(true);
		expect(Array.from(fixture.timer.active.values()).map((task) => task.ms)).toEqual([
			REALTIME_APPROVAL_TTL_MS,
		]);
		expect(fixture.audits).toEqual([]);
	});

	test("approves from the frozen ring snapshot and dispatches the exact server-built chunk", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		await fixture.bridge.invokeTool(riskyActInput());
		fixture.clock.current += 10_000;
		expect(fixture.ring.get(5)).toBeUndefined();

		const result = await fixture.bridge.resolveApproval("approval_1", "approve");

		expect(result).toMatchObject({
			call_id: "call_risky",
			event_type: "function_result",
			is_error: false,
			name: "realtime_device_act",
		});
		expect(fixture.calls).toHaveLength(1);
		expect(fixture.calls[0]).toEqual({
			input: {
				chunk: {
					abortOnStagnation: true,
					expectedFocusWindowHash: "abcdef0123456789",
					fence: DUAL_FENCE,
					outputFrame: OUTPUT_FRAME,
					referenceFrameSeq: 5,
					resolvedCandidates: [riskyCandidate()],
					resolvedTextSlots: {},
					steps: [
						{
							button: "left",
							op: "click",
							outputId: "output-1",
							requireCasLock: true,
							targetId: "e001",
						},
					],
				},
				targetId: TARGET_ID,
			},
			method: DEVICE_DISPATCH_ACTION_CHUNK_RPC,
		});
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.bridge.pendingApproval()).toBeUndefined();
		expect(fixture.timer.active.size).toBe(0);
		expect(fixture.audits).toHaveLength(1);
		expect(fixture.audits[0]).toMatchObject({
			action: "realtime.approval.resolve",
			actorKind: "user",
			payload: {
				approvalId: "approval_1",
				decision: "approve",
				outcome: "approved",
			},
			result: "ok",
			targetId: "approval_1",
			targetKind: "realtime_approval",
		});
	});

	test("denial releases the approval hold without dispatching and audits the decision", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		await fixture.bridge.invokeTool(riskyActInput());

		const result = await fixture.bridge.resolveApproval("approval_1", "deny");

		expect(result).toEqual({
			call_id: "call_risky",
			event_type: "function_result",
			is_error: true,
			name: "realtime_device_act",
			result: {
				aborted: true,
				code: "APPROVAL_DENIED",
				reason: "operator_denied",
			},
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.timer.active.size).toBe(0);
		expect(fixture.audits).toHaveLength(1);
		expect(fixture.audits[0]).toMatchObject({
			payload: { decision: "deny", outcome: "denied" },
			result: "denied",
		});
	});

	test("expiry releases the hold without dispatch and audits exactly one expiry decision", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		await fixture.bridge.invokeTool(riskyActInput());
		fixture.clock.current += REALTIME_APPROVAL_TTL_MS;

		await fixture.bridge.expirePendingApprovals();

		expect(fixture.calls).toEqual([]);
		expect(fixture.bridge.pendingApproval()).toBeUndefined();
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.audits).toHaveLength(1);
		expect(fixture.audits[0]).toMatchObject({
			action: "realtime.approval.resolve",
			payload: {
				code: "APPROVAL_EXPIRED",
				decision: "expired",
				outcome: "expired",
			},
			result: "denied",
		});

		const late = await fixture.bridge.resolveApproval("approval_1", "approve");
		expect(late).toMatchObject({
			call_id: "call_risky",
			is_error: true,
			result: { aborted: true, code: "APPROVAL_ALREADY_RESOLVED" },
		});
	});

	test("re-verifies all live fence fields and rejects drift on resolve", async () => {
		const cases: Array<[string, Partial<RealtimeLiveFence>]> = [
			["agentBootNonce", { dualFence: { ...DUAL_FENCE, agentBootNonce: "ffffffffffffffff" } }],
			["devicePreemptSeq", { dualFence: { ...DUAL_FENCE, devicePreemptSeq: 9 } }],
			["topologyVersion", { dualFence: { ...DUAL_FENCE, topologyVersion: 9 } }],
			["focusWindowHash", { focusWindowHash: "ffffffffffffffff" }],
		];
		for (const [name, overrides] of cases) {
			const fixture = createApprovalFixture({ frame: riskyFrame(5) });
			await fixture.bridge.invokeTool(riskyActInput({ callId: `call_drift_${name}` }));
			fixture.setLive(liveFence(overrides));

			const result = await fixture.bridge.resolveApproval("approval_1", "approve");

			expect(result).toMatchObject({
				call_id: `call_drift_${name}`,
				is_error: true,
				result: { aborted: true, code: "APP_DRIFT_OR_BLOCKED" },
			});
			expect(fixture.calls).toEqual([]);
			expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
			expect(fixture.audits[0]).toMatchObject({
				payload: { outcome: "drift_rejected" },
				result: "denied",
			});
		}
	});

	test("rejects approval when a Goal becomes blocking before resolve", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		await fixture.bridge.invokeTool(riskyActInput({ callId: "call_goal_drift" }));
		fixture.setGoalStatuses(["running"]);

		const result = await fixture.bridge.resolveApproval("approval_1", "approve");

		expect(result).toMatchObject({
			call_id: "call_goal_drift",
			is_error: true,
			result: { aborted: true, code: "GOAL_ACTIVELY_OWNING_TARGET" },
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
	});

	test("a second resolve is rejected without dispatching twice", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		await fixture.bridge.invokeTool(riskyActInput());
		const first = await fixture.bridge.resolveApproval("approval_1", "approve");
		const second = await fixture.bridge.resolveApproval("approval_1", "approve");

		expect(first.is_error).toBe(false);
		expect(second).toMatchObject({
			call_id: "call_risky",
			is_error: true,
			name: "realtime_device_act",
			result: { aborted: true, code: "APPROVAL_ALREADY_RESOLVED" },
		});
		expect(fixture.calls).toHaveLength(1);
		expect(fixture.audits).toHaveLength(2);
		expect(fixture.audits[1]).toMatchObject({
			payload: { code: "APPROVAL_ALREADY_RESOLVED", outcome: "already_resolved" },
			result: "denied",
		});
	});

	test("APPROVAL_PENDING_MUTEX blocks a second mutating call while approval is open", async () => {
		const fixture = createApprovalFixture({ frame: riskyFrame(5) });
		await fixture.bridge.invokeTool(riskyActInput());

		const blocked = await fixture.bridge.invokeTool(benignActInput({ callId: "call_blocked" }));

		expect(blocked).toMatchObject({
			call_id: "call_blocked",
			is_error: true,
			result: { aborted: true, code: "APPROVAL_PENDING_MUTEX" },
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.bridge.pendingApproval()?.approvalId).toBe("approval_1");
		expect(fixture.audits).toEqual([]);

		await fixture.bridge.resolveApproval("approval_1", "deny");
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
	});
});
