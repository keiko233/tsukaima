import { describe, expect, test } from "bun:test";
import {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	deviceObservationResultSchema,
	type CandidateElement,
	type DeviceObservationResult,
	type GoalStatus,
	type RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import {
	RealtimeToolBridge,
	type RealtimeInspectToolPayload,
	type RealtimeToolBridgeTimer,
	type RealtimeToolFunctionResult,
} from "../src/services/realtime/realtime-tool-bridge.ts";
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

	fireAll(): void {
		const tasks = Array.from(this.active.values());
		this.active.clear();
		for (const task of tasks) task.callback();
	}
}

function candidates(count: number, label?: string): CandidateElement[] {
	return Array.from({ length: count }, (_, index) =>
		candidate({
			bbox10k: [100 + index, 200, 300 + index, 400],
			id: `e${String(index + 1).padStart(3, "0")}`,
			label: label ?? `Synthetic Button ${index + 1}`,
		}),
	);
}

function observation(
	candidateList: readonly CandidateElement[],
	overrides: Partial<DeviceObservationResult> = {},
): DeviceObservationResult {
	return deviceObservationResultSchema.parse({
		activeApp: { appId: "demo.app", title: "Demo App", windowId: "w1" },
		candidates: [...candidateList],
		capturedAtMs: START_MS - 10,
		frameSeq: 7,
		outputFrame: OUTPUT_FRAME,
		resolution: { height: 720, width: 1_280 },
		targetId: TARGET_ID,
		...overrides,
	});
}

function inspectInput(roi?: {
	readonly height: number;
	readonly width: number;
	readonly x: number;
	readonly y: number;
}): RealtimeToolInvokeInput {
	return {
		call: {
			arguments: roi === undefined ? {} : { roi },
			toolName: "realtime_device_inspect",
		},
		fence: fenceHint({ callId: "call_inspect" }),
		realtimeSessionId: REALTIME_SESSION_ID,
	};
}

function actInput(
	overrides: {
		readonly arguments?: Record<string, unknown>;
		readonly callId?: string;
	} = {},
): RealtimeToolInvokeInput {
	return {
		call: {
			arguments: {
				candidateIds: ["e001"],
				intentSummary: "Click synthetic button",
				referenceFrameSeq: 5,
				steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
				...overrides.arguments,
			},
			toolName: "realtime_device_act",
		},
		fence: fenceHint({ callId: overrides.callId ?? "call_act" }),
		realtimeSessionId: REALTIME_SESSION_ID,
	} as unknown as RealtimeToolInvokeInput;
}

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

const UNEXPECTED_RPC = async (): Promise<unknown> => {
	throw new Error("unexpected_rpc");
};

function createBridgeFixture(options?: {
	readonly frame?: ReturnType<typeof frame>;
	readonly goalStatuses?: readonly GoalStatus[];
}) {
	const core = createFixture({
		...(options?.frame === undefined ? {} : { frame: options.frame }),
		...(options?.goalStatuses === undefined ? {} : { goalStatuses: options.goalStatuses }),
	});
	const calls: Array<{ readonly input: unknown; readonly method: string }> = [];
	const timer = new FakeTimer();
	let handler: (method: string, input: unknown) => Promise<unknown> = UNEXPECTED_RPC;
	const bridge = new RealtimeToolBridge({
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
		bridge,
		calls,
		setRpcHandler: (next: (method: string, input: unknown) => Promise<unknown>) => {
			handler = next;
		},
		timer,
	};
}

describe("RealtimeToolBridge inspect", () => {
	test("uses the exact annotated observe payload, stores the fence, and returns a bounded top-25 payload", async () => {
		const fixture = createBridgeFixture();
		const roi = { height: 400, width: 300, x: 100, y: 200 };
		const nastyLabel = `"${"x".repeat(159)}`;
		fixture.setRpcHandler(async () => observation(candidates(40, nastyLabel), { frameSeq: 7 }));

		const result = await fixture.bridge.invokeTool(inspectInput(roi));

		expect(fixture.calls).toEqual([
			{
				input: {
					annotateSom: true,
					includeUiTree: true,
					privacyFailClosed: true,
					roi,
					targetId: TARGET_ID,
				},
				method: DEVICE_FAST_PATH_OBSERVE_RPC,
			},
		]);
		expect(Object.keys(fixture.calls[0]?.input as Record<string, unknown>).toSorted()).toEqual([
			"annotateSom",
			"includeUiTree",
			"privacyFailClosed",
			"roi",
			"targetId",
		]);
		expect(result).toMatchObject({
			call_id: "call_inspect",
			event_type: "function_result",
			is_error: false,
			name: "realtime_device_inspect",
		});
		const payload = result.result as RealtimeInspectToolPayload;
		expect(payload).toMatchObject({
			activeAppId: "demo.app",
			capturedAtMs: START_MS,
			focusWindowHash: "abcdef0123456789",
			frameSeq: 7,
			ok: true,
			targetId: TARGET_ID,
			zoom: { durationMs: 8_000, roi },
		});
		expect(payload.candidates).toHaveLength(25);
		expect(payload.candidates[0]?.id).toBe("e001");
		expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeLessThan(6 * 1024);
		expect(fixture.ring.get(7)).toMatchObject({
			activeAppId: "demo.app",
			capturedAtMs: START_MS,
			dualFence: DUAL_FENCE,
			focusWindowHash: "abcdef0123456789",
			frameSeq: 7,
			outputFrame: OUTPUT_FRAME,
		});
		expect(fixture.ring.get(7)?.resolvedCandidates).toHaveLength(40);
		expect(fixture.timer.active.size).toBe(0);
	});

	test("privacy-blocked inspect stores a blocked entry and returns no candidates", async () => {
		const fixture = createBridgeFixture();
		fixture.setRpcHandler(async () =>
			observation(candidates(3), {
				frameSeq: 11,
				privacyBlockedReason: "PRIVACY_TOPLEVEL_BLOCKED",
			}),
		);

		const result = await fixture.bridge.invokeTool(inspectInput());

		expect(result).toMatchObject({
			call_id: "call_inspect",
			is_error: true,
			name: "realtime_device_inspect",
			result: {
				aborted: true,
				code: "PRIVACY_BLOCKED",
				reason: "PRIVACY_TOPLEVEL_BLOCKED",
			},
		});
		expect(fixture.ring.size).toBe(2);
		expect(fixture.ring.get(11)).toBeUndefined();
		expect(fixture.ring.snapshot(11)).toBeUndefined();
	});
});

describe("RealtimeToolBridge act", () => {
	test("resolves candidates and fence values from the ring and ignores forged client fence data", async () => {
		const resolvedCandidates = candidates(2);
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates }),
		});
		fixture.setRpcHandler(async (_method, input) => {
			expect(input).toMatchObject({ targetId: TARGET_ID });
			return {
				completedSteps: 1,
				ok: true,
				settledFrameSeq: 6,
				targetId: TARGET_ID,
				totalSteps: 1,
			};
		});

		const forged = {
			expectedFocusWindowHash: "ffffffffffffffff",
			fence: {
				agentBootNonce: "ffffffffffffffff",
				devicePreemptSeq: 99,
				runnerRunEpoch: 99,
				topologyVersion: 99,
			},
			outputFrame: { ...OUTPUT_FRAME, outputId: "forged-output" },
			resolvedCandidates: [candidate({ id: "e009", label: "Forged" })],
		};
		const result = await fixture.bridge.invokeTool(
			actInput({ arguments: forged, callId: "call_act" }),
		);

		expect(fixture.calls).toHaveLength(1);
		expect(fixture.calls[0]?.method).toBe(DEVICE_DISPATCH_ACTION_CHUNK_RPC);
		expect(fixture.calls[0]?.input).toEqual({
			chunk: {
				abortOnStagnation: true,
				expectedFocusWindowHash: "abcdef0123456789",
				fence: DUAL_FENCE,
				outputFrame: OUTPUT_FRAME,
				referenceFrameSeq: 5,
				resolvedCandidates,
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
		});
		expect(result).toMatchObject({
			call_id: "call_act",
			event_type: "function_result",
			is_error: false,
			name: "realtime_device_act",
		});
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.leaseManager.isApprovalMutexHeld()).toBe(false);
		expect(fixture.timer.scheduled).toEqual([4_500]);
		expect(fixture.timer.active.size).toBe(0);
	});

	test("converts typed text into a bounded type_slot action", async () => {
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates: candidates(1) }),
		});
		fixture.setRpcHandler(async () => ({
			completedSteps: 1,
			ok: true,
			targetId: TARGET_ID,
			totalSteps: 1,
		}));

		await fixture.bridge.invokeTool(
			actInput({
				arguments: {
					candidateIds: [],
					steps: [{ action: "type_text", kind: "keyboard", text: "hello synthetic" }],
				},
			}),
		);

		expect(fixture.calls[0]?.input).toMatchObject({
			chunk: {
				resolvedTextSlots: { t0: "hello synthetic" },
				steps: [
					{
						clearFirst: false,
						method: "keystroke",
						op: "type_slot",
						outputId: "output-1",
						pasteChord: "auto",
						textSlotKey: "t0",
					},
				],
			},
		});
	});

	test("returns the mandatory stale function_result and does not dispatch", async () => {
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates: candidates(1) }),
		});
		fixture.setRpcHandler(async () => {
			throw new Error("dispatch_should_not_run");
		});

		const result = await fixture.bridge.invokeTool(
			actInput({
				arguments: { referenceFrameSeq: 404 },
				callId: "call_stale",
			}),
		);

		expect(result).toEqual({
			call_id: "call_stale",
			event_type: "function_result",
			is_error: true,
			name: "realtime_device_act",
			result: {
				aborted: true,
				code: "STALE_REFERENCE_FRAME",
				reason: "reference frame #404 is missing, expired, or privacy-blocked",
			},
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
	});

	test("rejects forged candidate ids and candidates missing from the ring", async () => {
		const fixture = createBridgeFixture({
			frame: frame({
				frameSeq: 5,
				resolvedCandidates: [
					candidate({ id: "e001" }),
					candidate({ bbox10k: [400, 200, 600, 400], id: "e002" }),
				],
			}),
		});

		const forgedCandidate = await fixture.bridge.invokeTool(
			actInput({ arguments: { candidateIds: ["e999"] } }),
		);
		expect(forgedCandidate).toMatchObject({
			is_error: true,
			result: { aborted: true, code: "STALE_REFERENCE_FRAME" },
		});

		const missingTarget = await fixture.bridge.invokeTool(
			actInput({
				arguments: {
					candidateIds: [],
					steps: [{ action: "click", kind: "pointer", targetRef: "#9" }],
				},
			}),
		);
		expect(missingTarget).toMatchObject({
			is_error: true,
			result: { aborted: true, code: "STALE_REFERENCE_FRAME" },
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
	});

	test("rejects an action chunk estimated above 3,500 ms without dispatching", async () => {
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates: candidates(1) }),
		});

		const result = await fixture.bridge.invokeTool(
			actInput({
				arguments: {
					candidateIds: [],
					steps: [{ action: "type_text", kind: "keyboard", text: "a".repeat(400) }],
				},
			}),
		);

		expect(result).toMatchObject({
			is_error: true,
			result: { aborted: true, code: "ACTION_CHUNK_DURATION_EXCEEDED" },
		});
		expect(fixture.calls).toEqual([]);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
	});

	test("releases the actuation lease when dispatch throws", async () => {
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates: candidates(1) }),
		});
		fixture.setRpcHandler(async () => {
			throw new Error("synthetic dispatch failure");
		});

		const result = await fixture.bridge.invokeTool(actInput());

		expect(result).toMatchObject({
			is_error: true,
			result: {
				aborted: true,
				code: "ACTION_DISPATCH_FAILED",
				reason: "synthetic dispatch failure",
			},
		});
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
	});

	test("closes a stalled call at the 4,500 ms hard ceiling and releases the lease", async () => {
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates: candidates(1) }),
		});
		fixture.setRpcHandler(async () => new Promise<never>(() => {}));

		const pending = fixture.bridge.invokeTool(actInput({ callId: "call_timeout" }));
		await flushMicrotasks();
		expect(fixture.timer.scheduled).toEqual([4_500]);
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(true);

		fixture.timer.fireAll();
		const result: RealtimeToolFunctionResult = await pending;

		expect(result).toMatchObject({
			call_id: "call_timeout",
			is_error: true,
			name: "realtime_device_act",
			result: {
				aborted: true,
				code: "TOOL_CALL_DEADLINE_EXCEEDED",
				reason: "tool_call_deadline_exceeded:4500ms",
			},
		});
		expect(fixture.leaseManager.isLockedByRealtime(TARGET_ID)).toBe(false);
		expect(fixture.timer.active.size).toBe(0);
	});

	test("ignores extra client fields while keeping ring lease semantics", async () => {
		const fixture = createBridgeFixture({
			frame: frame({ frameSeq: 5, resolvedCandidates: candidates(1) }),
		});
		fixture.setLive(liveFence({ activeAppId: "demo.app" }));
		fixture.setRpcHandler(async () => ({
			completedSteps: 1,
			ok: true,
			targetId: TARGET_ID,
			totalSteps: 1,
		}));

		const result = await fixture.bridge.invokeTool(
			actInput({
				arguments: {
					activeAppId: "forged.app",
					focusWindowHash: "0000000000000000",
				},
			}),
		);

		expect(result.is_error).toBe(false);
		expect(fixture.calls[0]?.input).toMatchObject({
			chunk: {
				expectedFocusWindowHash: "abcdef0123456789",
				fence: DUAL_FENCE,
			},
		});
	});
});
