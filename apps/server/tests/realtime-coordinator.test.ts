import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	deviceObservationResultSchema,
	type DeviceObservationResult,
	type DeviceTargetFenceState,
	type RealtimeSessionCreateParams,
	type RealtimeSessionTicket,
} from "@tsukaima/contracts";
import { ModelUsageLedger } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	MODEL_CAPABILITIES,
	type PluginLiveCancelInteractionRequest,
	type PluginLiveCreateInteractionRequest,
	type PluginLiveMintEphemeralTokenRequest,
	type PluginLiveRevokeEphemeralTokenRequest,
	type PluginModelInfo,
} from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import {
	createLifecycleRealtimeCoordinator,
	type RealtimeCoordinatorScheduler,
} from "../src/lifecycle/realtime-coordinator.ts";
import type {
	RealtimeControlServerEvent,
	RealtimeControlSocket,
} from "../src/services/realtime/realtime-runtime-port.ts";
import type { RealtimeSessionModelBroker } from "../src/services/realtime/realtime-session-core.ts";
import { TargetExecutionLeaseManager } from "../src/services/realtime/target-execution-lease.ts";
import { GoalAdapterRegistry, WorkflowGoalAdapter } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";

const START_MS = 1_770_000_000_000;
const TARGET_ID = "linux:demo:target";
const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0x11, 0x22, 0x33]);
const FENCE_NONCE = "0123456789abcdef";
const OUTPUT_FRAME = {
	logicalInjectSize: { height: 720, width: 1_280 },
	outputId: "output-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 2,
	transformRot: 0,
} as const;
const ADMIN: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	isSystem: false,
	platformId: "admin-synthetic-1",
	sessionId: "chat:parent-synthetic-1",
	userId: "user-synthetic-1",
};

interface BrokerCalls {
	readonly cancel: PluginLiveCancelInteractionRequest[];
	readonly create: PluginLiveCreateInteractionRequest[];
	readonly mint: PluginLiveMintEphemeralTokenRequest[];
	readonly revoke: PluginLiveRevokeEphemeralTokenRequest[];
}

class FakeScheduler implements RealtimeCoordinatorScheduler {
	readonly intervals = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	readonly timeouts = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	#nextHandle = 0;

	clearInterval(handle: unknown): void {
		this.intervals.delete(handle as number);
	}

	clearTimeout(handle: unknown): void {
		this.timeouts.delete(handle as number);
	}

	setInterval(callback: () => void, ms: number): unknown {
		const handle = ++this.#nextHandle;
		this.intervals.set(handle, { callback, ms });
		return handle;
	}

	setTimeout(callback: () => void, ms: number): unknown {
		const handle = ++this.#nextHandle;
		this.timeouts.set(handle, { callback, ms });
		return handle;
	}

	tick(ms: number): void {
		for (const entry of Array.from(this.intervals.values())) {
			if (entry.ms === ms) entry.callback();
		}
	}
}

function liveModel(id: string, capabilities: readonly string[]): PluginModelInfo {
	return { capabilities: [...capabilities], id, providerId: "provider-synthetic" };
}

function fakeBroker(): {
	readonly broker: RealtimeSessionModelBroker;
	readonly calls: BrokerCalls;
} {
	const calls: BrokerCalls = { cancel: [], create: [], mint: [], revoke: [] };
	let tokenCounter = 0;
	const broker: RealtimeSessionModelBroker = {
		async cancelLiveInteraction(request) {
			calls.cancel.push(request);
			return { cancelled: true, fallbackUsed: false };
		},
		async createLiveInteraction(request) {
			calls.create.push(request);
			return {
				capabilities: {
					emitsOutputInterrupted: false,
					supportsDiscreteTextInput: false,
					supportsFullDuplex: true,
				},
				interactionId: `interaction-synthetic-${calls.create.length}`,
				modelId: request.modelId ?? "gemini-live-duplex-1",
				providerId: request.providerId ?? "provider-synthetic",
			};
		},
		async listModels() {
			return [
				liveModel("gemini-live-duplex-1", [
					MODEL_CAPABILITIES.liveInteractive,
					MODEL_CAPABILITIES.liveDuplex,
				]),
			];
		},
		async mintLiveEphemeralToken() {
			tokenCounter += 1;
			return {
				authToken: `auth_tokens/${tokenCounter.toString(16).padStart(64, "0")}`,
				expiresAt: new Date(START_MS + 1_200_000).toISOString(),
			};
		},
		async openLiveServerWebSocket() {
			throw new Error("server_ws transport not configured in coordinator test");
		},
		async revokeLiveEphemeralToken(request) {
			calls.revoke.push(request);
			return { revoked: true };
		},
	};
	return { broker, calls };
}

function fenceState(): DeviceTargetFenceState {
	return {
		activeApp: { appId: "demo.app", title: "Demo App", windowId: "w1" },
		agentBootNonce: FENCE_NONCE,
		allocatedRunnerRunEpoch: 4,
		devicePreemptSeq: 1,
		platform: "linux",
		resolution: { height: 720, width: 1_280 },
		supported: true,
		topologyVersion: 2,
		tskbExtFenceV1: false,
	};
}

function observation(
	frameSeq: number,
	capturedAtMs: number,
	risky: boolean,
	override: Partial<DeviceObservationResult> | undefined,
): DeviceObservationResult {
	return deviceObservationResultSchema.parse({
		activeApp: { appId: "demo.app", title: "Demo App", windowId: "w1" },
		candidates: [
			{
				bbox10k: [100, 200, 300, 400],
				id: "e001",
				label: "Synthetic Button",
				outputId: "output-1",
				patchDhash64: "abcdef0123456789",
				role: "button",
				source: "atspi",
				suspectRiskTags: risky ? ["destructive_verb"] : [],
			},
		],
		capturedAtMs,
		frame: {
			base64Data: Buffer.from(IMAGE_BYTES).toString("base64"),
			height: 720,
			mimeType: "image/jpeg",
			width: 1_280,
		},
		frameSeq,
		outputFrame: OUTPUT_FRAME,
		resolution: { height: 720, width: 1_280 },
		targetId: TARGET_ID,
		...override,
	});
}

interface RpcCall {
	readonly input: unknown;
	readonly method: string;
}

function createFixture(options: { readonly leaseManager?: TargetExecutionLeaseManager } = {}) {
	let nowMs = START_MS;
	let frameSeq = 0;
	let randomFill = 0;
	let risky = false;
	let observationOverride: Partial<DeviceObservationResult> | undefined;
	const scheduler = new FakeScheduler();
	const logs = createLogger({
		capacity: 400,
		level: "info",
		sink: () => {},
		target: "tsukaima::test::realtime",
	});
	const brokerHarness = fakeBroker();
	const rpcCalls: RpcCall[] = [];
	const coordinator = createLifecycleRealtimeCoordinator({
		audit: () => {},
		broker: brokerHarness.broker,
		domainDatabase: () => undefined,
		goalStatusesForTarget: () => [],
		goals: () => undefined,
		invokeRpc: async (method, input) => {
			rpcCalls.push({ input, method });
			if (method === DEVICE_FENCE_STATE_RPC) return fenceState();
			if (method === DEVICE_FAST_PATH_OBSERVE_RPC) {
				frameSeq += 1;
				return observation(frameSeq, nowMs, risky, observationOverride);
			}
			if (method === DEVICE_DISPATCH_ACTION_CHUNK_RPC) {
				return { completedSteps: 1, ok: true, targetId: TARGET_ID, totalSteps: 1 };
			}
			throw new Error(`Unexpected RPC: ${method}`);
		},
		...(options.leaseManager === undefined ? {} : { leaseManager: options.leaseManager }),
		ledger: new ModelUsageLedger(),
		now: () => nowMs,
		randomBytes: (size) => {
			randomFill += 1;
			return new Uint8Array(size).fill(randomFill);
		},
		runtimeLog: logs,
		scheduler,
	});
	return {
		brokerHarness,
		coordinator,
		logs,
		rpcCalls,
		scheduler,
		setObservationOverride: (next: Partial<DeviceObservationResult> | undefined) => {
			observationOverride = next;
		},
		setRisky: (next: boolean) => {
			risky = next;
		},
	};
}

function controlSocket(): {
	readonly closed: Array<{ readonly code?: number; readonly reason?: string }>;
	readonly events: RealtimeControlServerEvent[];
	readonly socket: RealtimeControlSocket;
} {
	const closed: Array<{ readonly code?: number; readonly reason?: string }> = [];
	const events: RealtimeControlServerEvent[] = [];
	const socket: RealtimeControlSocket = {
		close(code, reason) {
			closed.push({
				...(code === undefined ? {} : { code }),
				...(reason === undefined ? {} : { reason }),
			});
		},
		send(event) {
			events.push(event);
		},
	};
	return { closed, events, socket };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error("Timed out waiting for condition");
}

function createInput(
	overrides: Partial<RealtimeSessionCreateParams> = {},
): RealtimeSessionCreateParams {
	return {
		conversationId: "conv-synthetic-coordinator",
		targetId: TARGET_ID,
		transport: "webrtc",
		...overrides,
	};
}

async function createSession(
	fixture: ReturnType<typeof createFixture>,
): Promise<RealtimeSessionTicket> {
	return await fixture.coordinator.createSession(createInput(), {
		isAdmin: true,
		operatorId: "admin:synthetic",
	});
}

async function openRiskyApproval(
	fixture: ReturnType<typeof createFixture>,
	ticket: RealtimeSessionTicket,
	tracked: ReturnType<typeof trackSocket>,
): Promise<{ readonly approvalId: string; readonly frameSeq: number }> {
	fixture.setRisky(true);
	fixture.coordinator.subscribeControlSocket(ticket.realtimeSessionId, tracked.socket);
	fixture.scheduler.tick(1_000);
	let frameSeq = 0;
	await waitFor(() => {
		const frame = tracked.events.find((event) => event.type === "realtime.frame");
		if (frame?.type !== "realtime.frame") return false;
		frameSeq = frame.frameSeq;
		return true;
	});
	const result = await fixture.coordinator.invokeTool({
		call: {
			arguments: {
				candidateIds: ["e001"],
				intentSummary: "Approve synthetic risky action",
				referenceFrameSeq: frameSeq,
				steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
			},
			toolName: "realtime_device_act",
		},
		fence: {
			callId: "call-risky-synthetic",
			clientBargeInDetected: false,
			clientSpeechEpochAtCall: 0,
			clientSpeechEpochNow: 0,
			referenceFrameSeq: frameSeq,
		},
		realtimeSessionId: ticket.realtimeSessionId,
	});
	expect(result.isError).toBe(false);
	const payload = result.result as Record<string, unknown>;
	expect(payload).toMatchObject({
		pendingConfirmation: true,
		status: "awaiting_operator_ui_approval",
	});
	return { approvalId: String(payload.approvalId), frameSeq };
}

function trackSocket() {
	const tracked = controlSocket();
	return tracked;
}

async function createGoalDatabase(): Promise<{
	readonly db: TsukaimaDatabase;
	readonly dir: string;
}> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-realtime-coordinator-"));
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-parent-synthetic-1",
			kind: "webui",
			platformConversationId: "parent-synthetic-1",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-parent-synthetic-1",
			createdAt: now,
			durableConversationId: "chat:parent-synthetic-1",
			id: "chat:parent-synthetic-1",
			isReceiving: 1,
			kind: "webui",
			platformConversationId: "parent-synthetic-1",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	return { db, dir };
}

describe("LifecycleRealtimeCoordinator", () => {
	test("creates a session, exposes summaries, and registers exactly the three realtime tools", async () => {
		const sharedLease = new TargetExecutionLeaseManager({ now: () => START_MS });
		const fixture = createFixture({ leaseManager: sharedLease });
		const ticket = await createSession(fixture);

		expect(ticket.realtimeSessionId).toMatch(/^rtc_[0-9a-f]{24}$/u);
		expect(ticket.controlWsPath).toBe("/ws/realtime/session");
		expect(ticket.targetId).toBe(TARGET_ID);
		expect(ticket.transport).toBe("webrtc");
		expect(fixture.coordinator.leaseManager).toBe(sharedLease);
		expect(fixture.coordinator.listSessions()).toEqual([
			expect.objectContaining({
				realtimeSessionId: ticket.realtimeSessionId,
				targetId: TARGET_ID,
				transport: "webrtc",
			}),
		]);
		expect(fixture.coordinator.status(ticket.realtimeSessionId)?.modelId).toBe(
			"gemini-live-duplex-1",
		);
		expect(fixture.coordinator.status("rtc_ffffffffffffffffffffffff")).toBeNull();

		const createCall = fixture.brokerHarness.calls.create[0];
		expect(createCall?.tools?.map((tool) => tool.name)).toEqual([
			"realtime_device_inspect",
			"realtime_device_act",
			"realtime_goal_control",
		]);
		for (const tool of createCall?.tools ?? []) {
			expect(tool.parameters).toMatchObject({ type: "object" });
			expect(tool.description.length).toBeGreaterThan(0);
		}

		await fixture.coordinator.shutdown();
		expect(fixture.coordinator.listSessions()).toEqual([]);
	});

	test("polls redacted frames, refreshes the live fence once per inspect, and never forwards blocked frames", async () => {
		const fixture = createFixture();
		const ticket = await createSession(fixture);
		const tracked = trackSocket();
		expect(
			fixture.coordinator.subscribeControlSocket(ticket.realtimeSessionId, tracked.socket),
		).toBe(true);

		const pollStart = fixture.rpcCalls.length;
		fixture.scheduler.tick(1_000);
		await waitFor(() => tracked.events.some((event) => event.type === "realtime.frame"));
		const frameEvent = tracked.events.find((event) => event.type === "realtime.frame");
		expect(frameEvent).toMatchObject({
			activeAppId: "demo.app",
			frameSeq: 1,
			imageBase64: Buffer.from(IMAGE_BYTES).toString("base64"),
			imageMime: "image/jpeg",
			realtimeSessionId: ticket.realtimeSessionId,
			targetId: TARGET_ID,
			type: "realtime.frame",
		});
		expect(fixture.rpcCalls.slice(pollStart).map((call) => call.method)).toEqual([
			DEVICE_FENCE_STATE_RPC,
			DEVICE_FAST_PATH_OBSERVE_RPC,
		]);
		expect(fixture.rpcCalls[pollStart + 1]?.input).toEqual({
			annotateSom: false,
			includeUiTree: false,
			privacyFailClosed: true,
			targetId: TARGET_ID,
		});

		const inspectStart = fixture.rpcCalls.length;
		const inspected = await fixture.coordinator.invokeTool({
			call: { arguments: { resetZoom: true }, toolName: "realtime_device_inspect" },
			fence: {
				callId: "call-inspect-synthetic",
				clientBargeInDetected: false,
				clientSpeechEpochAtCall: 0,
				clientSpeechEpochNow: 0,
			},
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(inspected.isError).toBe(false);
		expect(fixture.rpcCalls.slice(inspectStart).map((call) => call.method)).toEqual([
			DEVICE_FENCE_STATE_RPC,
			DEVICE_FAST_PATH_OBSERVE_RPC,
		]);

		const frameCountBeforeBlock = tracked.events.filter(
			(event) => event.type === "realtime.frame",
		).length;
		fixture.setObservationOverride({ privacyBlockedReason: "PRIVACY_TOPLEVEL_BLOCKED" });
		fixture.scheduler.tick(1_000);
		await waitFor(() =>
			tracked.events.some((event) => event.type === "realtime.frame.privacy_blocked"),
		);
		const blocked = tracked.events.find((event) => event.type === "realtime.frame.privacy_blocked");
		expect(blocked).toMatchObject({
			reason: "PRIVACY_TOPLEVEL_BLOCKED",
			realtimeSessionId: ticket.realtimeSessionId,
			targetId: TARGET_ID,
		});
		expect(blocked === undefined ? undefined : "imageBase64" in blocked).toBe(false);
		expect(tracked.events.filter((event) => event.type === "realtime.frame").length).toBe(
			frameCountBeforeBlock,
		);

		await fixture.coordinator.shutdown();
	});

	test("shutdown revokes tokens, cancels interactions, releases leases, and closes sessions", async () => {
		const fixture = createFixture();
		const ticket = await createSession(fixture);
		const tracked = trackSocket();
		await openRiskyApproval(fixture, ticket, tracked);
		expect(fixture.coordinator.leaseManager.leaseFor(TARGET_ID)).toMatchObject({
			kind: "approval_hold",
			ownerId: ticket.realtimeSessionId,
		});
		expect(fixture.scheduler.timeouts.size).toBe(1);

		await fixture.coordinator.shutdown();

		expect(fixture.brokerHarness.calls.revoke).toEqual([
			expect.objectContaining({
				authToken: ticket.authToken,
				interactionId: ticket.interactionId,
			}),
		]);
		expect(fixture.brokerHarness.calls.cancel).toEqual([
			expect.objectContaining({ interactionId: ticket.interactionId }),
		]);
		expect(fixture.coordinator.leaseManager.leaseFor(TARGET_ID)).toBeUndefined();
		expect(tracked.events.some((event) => event.type === "realtime.session.closed")).toBe(true);
		expect(tracked.events.find((event) => event.type === "realtime.session.closed")).toMatchObject({
			reason: "shutdown",
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(tracked.closed).toEqual([{ code: 1000, reason: "session_closed" }]);
		expect(fixture.scheduler.intervals.size).toBe(0);
		expect(fixture.scheduler.timeouts.size).toBe(0);
		expect(fixture.coordinator.listSessions()).toEqual([]);
		const messages = fixture.logs.buffer.snapshot().entries.map((entry) => entry.message);
		expect(messages).toContain("realtime session stopped");
		expect(messages).toContain("realtime coordinator stopped");

		await fixture.coordinator.shutdown();
		expect(fixture.brokerHarness.calls.revoke).toHaveLength(1);
		expect(fixture.brokerHarness.calls.cancel).toHaveLength(1);
	});

	test("defers GoalRunner steps while a realtime approval hold owns the shared lease", async () => {
		const { db, dir } = await createGoalDatabase();
		const sharedLease = new TargetExecutionLeaseManager({ now: () => START_MS });
		const fixture = createFixture({ leaseManager: sharedLease });
		const repo = new GoalRepository(() => db);
		const adapters = new GoalAdapterRegistry();
		adapters.register(new WorkflowGoalAdapter());
		const modelTurns: string[] = [];
		const runner = new GoalRunner({
			adapters,
			modelPort: {
				async runGoalTurn({ goal }) {
					modelTurns.push(goal.id);
					return { text: "GOAL_DONE: synthetic completion after realtime release" };
				},
			},
			notifier: new GoalNotifier({ repo }),
			repo,
			targetLease: sharedLease,
		});
		const service = new GoalService({
			adapters,
			notifier: new GoalNotifier({ repo }),
			repo,
			runner,
		});
		try {
			const ticket = await createSession(fixture);
			const tracked = trackSocket();
			await openRiskyApproval(fixture, ticket, tracked);
			expect(sharedLease.isLockedByRealtime(TARGET_ID)).toBe(true);

			const started = await service.startGoal(ADMIN, {
				adapterKind: "workflow",
				budget: { maxIdleMs: 60_000 },
				objective: "Synthetic target-bound realtime deferral",
				targetId: TARGET_ID,
			});
			await Bun.sleep(120);
			expect(modelTurns).toEqual([]);
			expect(repo.get(started.goalId)?.status).toBe("pending");

			await fixture.coordinator.shutdown();
			expect(sharedLease.isLockedByRealtime(TARGET_ID)).toBe(false);
			await waitFor(
				() => modelTurns.length === 1 && repo.get(started.goalId)?.status === "completed",
			);
			expect(modelTurns).toEqual([started.goalId]);
		} finally {
			await fixture.coordinator.shutdown();
			await service.stop();
			db.$client.close();
			await rm(dir, { force: true, recursive: true });
		}
	});
});
