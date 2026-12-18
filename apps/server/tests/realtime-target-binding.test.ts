import { describe, expect, test } from "bun:test";
import {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	deviceObservationResultSchema,
	type DeviceObservationResult,
	type DeviceTargetFenceState,
	type RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import { ModelUsageLedger } from "@tsukaima/core";
import {
	MODEL_CAPABILITIES,
	type AuditEntry,
	type PluginLiveCancelInteractionRequest,
	type PluginLiveCreateInteractionRequest,
	type PluginLiveMintEphemeralTokenRequest,
	type PluginLiveRevokeEphemeralTokenRequest,
} from "@tsukaima/sdk";
import {
	createLifecycleRealtimeCoordinator,
	type RealtimeCoordinatorScheduler,
} from "../src/lifecycle/realtime-coordinator.ts";
import { REALTIME_FENCE_REFRESH_TIMEOUT_MS } from "../src/lifecycle/realtime-tool-wire.ts";
import { createLogger } from "../src/logging.ts";
import type {
	RealtimeControlServerEvent,
	RealtimeControlSocket,
} from "../src/services/realtime/realtime-runtime-port.ts";
import {
	REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION,
	RealtimeSessionError,
	type RealtimeSessionModelBroker,
} from "../src/services/realtime/realtime-session-core.ts";
import { TargetExecutionLeaseManager } from "../src/services/realtime/target-execution-lease.ts";

const START_MS = 1_770_000_000_000;
const TARGET_A = "linux:synthetic-alpha:0";
const TARGET_B = "android:synthetic-beta:5555";
const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb]);
const OUTPUT_FRAME = {
	logicalInjectSize: { height: 720, width: 1_280 },
	outputId: "output-synthetic-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 1,
	transformRot: 0,
} as const;

class FakeScheduler implements RealtimeCoordinatorScheduler {
	readonly intervals = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	readonly timeouts = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	#next = 0;
	clearInterval(handle: unknown): void {
		this.intervals.delete(handle as number);
	}
	clearTimeout(handle: unknown): void {
		this.timeouts.delete(handle as number);
	}
	setInterval(callback: () => void, ms: number): unknown {
		const id = ++this.#next;
		this.intervals.set(id, { callback, ms });
		return id;
	}
	setTimeout(callback: () => void, ms: number): unknown {
		const id = ++this.#next;
		this.timeouts.set(id, { callback, ms });
		return id;
	}
	tickInterval(ms: number): void {
		for (const entry of Array.from(this.intervals.values())) {
			if (entry.ms === ms) entry.callback();
		}
	}
	fireTimeoutsAtOrBelow(maxMs: number): void {
		for (const [id, entry] of Array.from(this.timeouts.entries())) {
			if (entry.ms <= maxMs) {
				this.timeouts.delete(id);
				entry.callback();
			}
		}
	}
}

function makeFence(supported = true): DeviceTargetFenceState {
	return {
		activeApp: { appId: "synthetic.app", title: "Synthetic App", windowId: "w-syn" },
		agentBootNonce: "0123456789abcdef",
		allocatedRunnerRunEpoch: 1,
		devicePreemptSeq: 0,
		platform: "linux",
		resolution: { height: 720, width: 1_280 },
		supported,
		topologyVersion: 1,
		tskbExtFenceV1: true,
	};
}

function makeObservation(targetId: string, frameSeq: number): DeviceObservationResult {
	return deviceObservationResultSchema.parse({
		activeApp: { appId: "synthetic.app", title: "Synthetic App", windowId: "w-syn" },
		candidates: [
			{
				bbox10k: [100, 100, 300, 300],
				id: "e001",
				label: "Synthetic Action",
				outputId: "output-synthetic-1",
				patchDhash64: "abcdef0123456789",
				role: "button",
				source: "atspi",
				suspectRiskTags: [],
			},
		],
		capturedAtMs: START_MS,
		frame: {
			base64Data: Buffer.from(IMAGE_BYTES).toString("base64"),
			height: 720,
			mimeType: "image/jpeg",
			width: 1_280,
		},
		frameSeq,
		outputFrame: OUTPUT_FRAME,
		resolution: { height: 720, width: 1_280 },
		targetId,
	});
}

function makeFenceHint(callId: string) {
	return {
		callId,
		clientBargeInDetected: false,
		clientSpeechEpochAtCall: 0,
		clientSpeechEpochNow: 0,
	};
}

function createHarness(
	options: {
		readonly maxConcurrentSessions?: number;
		readonly onFence?: (targetId: string, callIndex: number) => Promise<DeviceTargetFenceState>;
		readonly onObserve?: (targetId: string, seq: number) => Promise<DeviceObservationResult>;
		readonly onRevoke?: (req: PluginLiveRevokeEphemeralTokenRequest) => Promise<void>;
	} = {},
) {
	const audits: AuditEntry[] = [];
	const scheduler = new FakeScheduler();
	const createCalls: PluginLiveCreateInteractionRequest[] = [];
	const mintCalls: PluginLiveMintEphemeralTokenRequest[] = [];
	const revokeCalls: PluginLiveRevokeEphemeralTokenRequest[] = [];
	const cancelCalls: PluginLiveCancelInteractionRequest[] = [];
	let fenceCallCount = 0;
	let observeSeq = 0;
	let randomSeed = 0;

	const broker: RealtimeSessionModelBroker = {
		async cancelLiveInteraction(req) {
			cancelCalls.push(req);
			return { cancelled: true, fallbackUsed: false };
		},
		async createLiveInteraction(req) {
			createCalls.push(req);
			return {
				capabilities: {
					emitsOutputInterrupted: false,
					supportsDiscreteTextInput: false,
					supportsFullDuplex: true,
				},
				interactionId: `interaction-syn-${createCalls.length}`,
				modelId: req.modelId ?? "gemini-live-duplex-1",
				providerId: req.providerId ?? "provider-synthetic",
			};
		},
		async listModels() {
			return [
				{
					capabilities: [MODEL_CAPABILITIES.liveInteractive, MODEL_CAPABILITIES.liveDuplex],
					id: "gemini-live-duplex-1",
					providerId: "provider-synthetic",
				},
			];
		},
		async mintLiveEphemeralToken(req) {
			mintCalls.push(req);
			return {
				authToken: `auth_tokens/${mintCalls.length.toString(16).padStart(64, "0")}`,
				expiresAt: new Date(START_MS + 600_000).toISOString(),
			};
		},
		async openLiveServerWebSocket() {
			throw new Error("unused");
		},
		async revokeLiveEphemeralToken(req) {
			revokeCalls.push(req);
			await options.onRevoke?.(req);
			return { revoked: true };
		},
	};

	const coordinator = createLifecycleRealtimeCoordinator({
		audit: (entry) => void audits.push(entry),
		broker,
		domainDatabase: () => undefined,
		goalStatusesForTarget: () => [],
		goals: () => undefined,
		invokeRpc: async (method, input) => {
			const targetId = (input as { readonly targetId?: string })?.targetId ?? "";
			if (method === DEVICE_FENCE_STATE_RPC) {
				fenceCallCount += 1;
				return options.onFence ? await options.onFence(targetId, fenceCallCount) : makeFence(true);
			}
			if (method === DEVICE_FAST_PATH_OBSERVE_RPC) {
				observeSeq += 1;
				return options.onObserve
					? await options.onObserve(targetId, observeSeq)
					: makeObservation(targetId, observeSeq);
			}
			if (method === DEVICE_DISPATCH_ACTION_CHUNK_RPC) {
				return { completedSteps: 1, ok: true, targetId, totalSteps: 1 };
			}
			throw new Error(`Unexpected RPC: ${method}`);
		},
		leaseManager: new TargetExecutionLeaseManager({ now: () => START_MS }),
		ledger: new ModelUsageLedger(),
		...(options.maxConcurrentSessions === undefined
			? {}
			: { maxConcurrentSessions: options.maxConcurrentSessions }),
		now: () => START_MS,
		randomBytes: (size) => new Uint8Array(size).fill(++randomSeed),
		runtimeLog: createLogger({
			capacity: 100,
			level: "error",
			sink: () => {},
			target: "tsukaima::test::target-binding",
		}),
		scheduler,
	});

	return { audits, cancelCalls, coordinator, createCalls, mintCalls, revokeCalls, scheduler };
}

function trackControlSocket(): {
	readonly events: RealtimeControlServerEvent[];
	readonly socket: RealtimeControlSocket;
} {
	const events: RealtimeControlServerEvent[] = [];
	return { events, socket: { close: () => {}, send: (ev) => void events.push(ev) } };
}

describe("realtime target binding, TOCTOU rollback, disconnect clearing, and stop ordering", () => {
	test("rejects missing or unsupported targets in Stage A before minting tokens or creating interactions", async () => {
		const missing = createHarness({
			onFence: async (tid) => {
				throw new Error(`target_not_found:${tid}`);
			},
		});
		try {
			await expect(
				missing.coordinator.createSession(
					{ conversationId: "conv-synthetic-1", targetId: "linux:synthetic-missing:0" },
					{ isAdmin: true, operatorId: "admin:synthetic" },
				),
			).rejects.toMatchObject({ code: "TARGET_UNAVAILABLE" });
			expect(missing.createCalls).toHaveLength(0);
			expect(missing.mintCalls).toHaveLength(0);
			expect(missing.audits).toEqual([
				expect.objectContaining({
					action: "realtime.session.create",
					payload: expect.objectContaining({
						code: "TARGET_UNAVAILABLE",
						targetId: "linux:synthetic-missing:0",
					}),
					reason: "TARGET_UNAVAILABLE",
					result: "denied",
				}),
			]);
		} finally {
			await missing.coordinator.shutdown();
		}

		const unsupported = createHarness({ onFence: async () => makeFence(false) });
		try {
			await expect(
				unsupported.coordinator.createSession(
					{ conversationId: "conv-synthetic-2", targetId: TARGET_A },
					{ isAdmin: true, operatorId: "admin:synthetic" },
				),
			).rejects.toBeInstanceOf(RealtimeSessionError);
			expect(unsupported.createCalls).toHaveLength(0);
			expect(unsupported.mintCalls).toHaveLength(0);
		} finally {
			await unsupported.coordinator.shutdown();
		}
	});

	test("rolls back interaction, revokes token, and writes post_handshake_fence denied audit on Stage B TOCTOU disconnect", async () => {
		const h = createHarness({
			onFence: async (tid, callIndex) => {
				if (callIndex === 1) return makeFence(true);
				throw new Error(`target_not_found:${tid}`);
			},
		});
		try {
			await expect(
				h.coordinator.createSession(
					{ conversationId: "conv-synthetic-toctou", targetId: TARGET_A },
					{ isAdmin: true, operatorId: "admin:synthetic" },
				),
			).rejects.toMatchObject({ code: "TARGET_UNAVAILABLE" });

			expect(h.createCalls).toHaveLength(1);
			expect(h.revokeCalls).toHaveLength(1);
			expect(h.cancelCalls).toHaveLength(1);
			expect(h.coordinator.listSessions()).toEqual([]);
			expect(
				h.audits.some(
					(entry) =>
						entry.action === "realtime.session.create" &&
						entry.result === "denied" &&
						entry.reason === "TARGET_UNAVAILABLE" &&
						(entry.payload as Record<string, unknown>)?.stage === "post_handshake_fence",
				),
			).toBe(true);
		} finally {
			await h.coordinator.shutdown();
		}
	});

	test("isolates voice-only sessions with empty tools, voice-only instruction, and fail-closed tool invocation", async () => {
		const h = createHarness();
		try {
			const ticket = await h.coordinator.createSession(
				{ conversationId: "conv-synthetic-voice" },
				{ isAdmin: true, operatorId: "admin:synthetic" },
			);
			expect(ticket.targetId).toBeNull();
			expect(h.createCalls[0]?.tools).toBeUndefined();
			expect(h.createCalls[0]?.systemInstruction).toContain(REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION);
			expect(
				Array.from(h.scheduler.intervals.values()).filter((entry) => entry.ms === 1_000),
			).toHaveLength(0);

			const calls: readonly RealtimeToolInvokeInput["call"][] = [
				{ arguments: {}, toolName: "realtime_device_inspect" },
				{
					arguments: {
						intentSummary: "Tap synthetic",
						referenceFrameSeq: 1,
						steps: [{ action: "click", kind: "pointer", x: 500, y: 500 }],
					},
					toolName: "realtime_device_act",
				},
				{ arguments: { action: "status" }, toolName: "realtime_goal_control" },
			];
			for (const call of calls) {
				const out = await h.coordinator.invokeTool({
					call,
					fence: makeFenceHint(`call-${call.toolName}`),
					realtimeSessionId: ticket.realtimeSessionId,
				});
				expect(out).toMatchObject({
					isError: true,
					result: {
						aborted: true,
						code: "TARGET_UNAVAILABLE",
						reason: "realtime_session_has_no_target",
					},
				});
			}
		} finally {
			await h.coordinator.shutdown();
		}
	});

	test("clears FrameFenceRing on mid-session disconnect, deduplicates TARGET_UNAVAILABLE block events, and fences hung refreshLiveFence calls", async () => {
		let offline = false;
		let hangFence = false;
		let lateResolveFence: ((state: DeviceTargetFenceState) => void) | undefined;

		const h = createHarness({
			onFence: async (tid) => {
				if (hangFence) {
					return await new Promise<DeviceTargetFenceState>((resolve) => {
						lateResolveFence = resolve;
					});
				}
				if (offline) throw new Error(`target_not_found:${tid}`);
				return makeFence(true);
			},
			onObserve: async (tid, seq) => {
				if (offline) throw new Error(`target_not_found:${tid}`);
				return makeObservation(tid, seq);
			},
		});

		try {
			const ticket = await h.coordinator.createSession(
				{ conversationId: "conv-synthetic-live", targetId: TARGET_A },
				{ isAdmin: true, operatorId: "admin:synthetic" },
			);
			const tracked = trackControlSocket();
			expect(h.coordinator.subscribeControlSocket(ticket.realtimeSessionId, tracked.socket)).toBe(
				true,
			);

			h.scheduler.tickInterval(1_000);
			for (let i = 0; i < 10; i += 1) await Promise.resolve();
			expect(tracked.events.some((e) => e.type === "realtime.frame")).toBe(true);

			offline = true;
			h.scheduler.tickInterval(1_000);
			for (let i = 0; i < 15; i += 1) await Promise.resolve();
			h.scheduler.tickInterval(1_000);
			for (let i = 0; i < 15; i += 1) await Promise.resolve();

			const blocks = tracked.events.filter((e) => e.type === "realtime.frame.privacy_blocked");
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				frameSeq: 1,
				reason: "TARGET_UNAVAILABLE",
				targetId: TARGET_A,
			});

			const staleActOut = await h.coordinator.invokeTool({
				call: {
					arguments: {
						intentSummary: "Tap synthetic",
						referenceFrameSeq: 1,
						steps: [{ action: "click", kind: "pointer", x: 500, y: 500 }],
					},
					toolName: "realtime_device_act",
				},
				fence: makeFenceHint("call-stale-after-disconnect"),
				realtimeSessionId: ticket.realtimeSessionId,
			});
			expect(staleActOut).toMatchObject({
				isError: true,
				result: { aborted: true, code: "STALE_REFERENCE_FRAME" },
			});

			offline = false;
			h.scheduler.tickInterval(1_000);
			for (let i = 0; i < 15; i += 1) await Promise.resolve();
			const latestFrameEvent = tracked.events
				.filter(
					(e): e is Extract<RealtimeControlServerEvent, { type: "realtime.frame" }> =>
						e.type === "realtime.frame",
				)
				.at(-1);
			expect(latestFrameEvent).toBeDefined();
			const freshSeq = latestFrameEvent!.frameSeq;

			hangFence = true;
			const actHungPromise = h.coordinator.invokeTool({
				call: {
					arguments: {
						intentSummary: "Tap synthetic fresh",
						referenceFrameSeq: freshSeq,
						steps: [{ action: "click", kind: "pointer", x: 500, y: 500 }],
					},
					toolName: "realtime_device_act",
				},
				fence: makeFenceHint("call-hung-fence"),
				realtimeSessionId: ticket.realtimeSessionId,
			});
			for (let i = 0; i < 6; i += 1) await Promise.resolve();
			h.scheduler.fireTimeoutsAtOrBelow(REALTIME_FENCE_REFRESH_TIMEOUT_MS);
			expect(await actHungPromise).toMatchObject({
				isError: true,
				result: {
					aborted: true,
					code: "APP_DRIFT_OR_BLOCKED",
					reason: "live_fence_unavailable",
				},
			});
			expect(h.scheduler.timeouts.size).toBe(0);

			lateResolveFence?.(makeFence(true));
			for (let i = 0; i < 6; i += 1) await Promise.resolve();
			hangFence = false;
			offline = true;
			const actOfflineOut = await h.coordinator.invokeTool({
				call: {
					arguments: {
						intentSummary: "Tap synthetic while offline",
						referenceFrameSeq: freshSeq,
						steps: [{ action: "click", kind: "pointer", x: 500, y: 500 }],
					},
					toolName: "realtime_device_act",
				},
				fence: makeFenceHint("call-still-offline"),
				realtimeSessionId: ticket.realtimeSessionId,
			});
			expect(actOfflineOut).toMatchObject({
				isError: true,
				result: {
					aborted: true,
					code: "APP_DRIFT_OR_BLOCKED",
					reason: "live_fence_unavailable",
				},
			});
		} finally {
			hangFence = false;
			lateResolveFence?.(makeFence(true));
			await h.coordinator.shutdown();
		}
	});

	test("releases leases and stops poller immediately before slow upstream revocation and preserves shared target fences", async () => {
		let unblockRevoke: (() => void) | undefined;
		const h = createHarness({
			maxConcurrentSessions: 2,
			onRevoke: async () => {
				if (unblockRevoke === undefined) {
					await new Promise<void>((resolve) => {
						unblockRevoke = resolve;
					});
				}
			},
		});

		try {
			const first = await h.coordinator.createSession(
				{ conversationId: "conv-syn-a", supersedeExisting: false, targetId: TARGET_A },
				{ isAdmin: true, operatorId: "admin:synthetic" },
			);
			const second = await h.coordinator.createSession(
				{ conversationId: "conv-syn-b", supersedeExisting: false, targetId: TARGET_A },
				{ isAdmin: true, operatorId: "admin:synthetic" },
			);
			expect(
				h.coordinator.leaseManager.acquire({
					kind: "approval_hold",
					ownerId: first.realtimeSessionId,
					targetId: TARGET_A,
				}).ok,
			).toBe(true);
			expect(h.coordinator.leaseManager.isApprovalMutexHeld()).toBe(true);

			const stopFirstPromise = h.coordinator.stopSession(first.realtimeSessionId);
			for (let i = 0; i < 6; i += 1) await Promise.resolve();

			expect(h.coordinator.leaseManager.isApprovalMutexHeld()).toBe(false);
			expect(
				h.coordinator.leaseManager.acquire({
					ownerId: second.realtimeSessionId,
					targetId: TARGET_B,
				}).ok,
			).toBe(true);

			unblockRevoke?.();
			await stopFirstPromise;
			await h.coordinator.stopSession(second.realtimeSessionId);
			expect(h.coordinator.listSessions()).toEqual([]);
		} finally {
			unblockRevoke?.();
			await h.coordinator.shutdown();
		}
	});
});
