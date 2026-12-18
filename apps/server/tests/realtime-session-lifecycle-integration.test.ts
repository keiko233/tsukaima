import { describe, expect, test } from "bun:test";
import type { RealtimeSessionCreateParams } from "@tsukaima/contracts";
import { ModelUsageLedger } from "@tsukaima/core";
import {
	MODEL_CAPABILITIES,
	type AuditEntry,
	type PluginLiveCancelInteractionRequest,
	type PluginLiveCreateInteractionRequest,
	type PluginLiveMintEphemeralTokenRequest,
	type PluginLiveOpenServerWebSocketRequest,
	type PluginLiveRevokeEphemeralTokenRequest,
	type PluginLiveServerWebSocket,
	type PluginModelInfo,
} from "@tsukaima/sdk";
import { aggregateRoleUsage } from "../src/rpc/model-routing-view.ts";
import {
	REALTIME_WS_AUDIO_CHUNK_BYTES,
	REALTIME_WS_TICK_INTERVAL_MS,
	RealtimeWsBridge,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsOutputInterrupted,
} from "../src/services/realtime/realtime-ws-bridge.ts";
import {
	RealtimeSessionManager,
	type RealtimeSessionModelBroker,
} from "../src/services/realtime/realtime-session-manager.ts";
import { TargetExecutionLeaseManager } from "../src/services/realtime/target-execution-lease.ts";

const START_MS = 1_760_000_000_000;
type Dict = Record<string, unknown>;

interface BrokerCalls {
	readonly cancel: PluginLiveCancelInteractionRequest[];
	readonly create: PluginLiveCreateInteractionRequest[];
	readonly mint: PluginLiveMintEphemeralTokenRequest[];
	readonly open: PluginLiveOpenServerWebSocketRequest[];
	readonly revoke: PluginLiveRevokeEphemeralTokenRequest[];
}

interface FakeSocket extends PluginLiveServerWebSocket {
	readonly interactionId: string;
	readonly sent: Dict[];
	closed: boolean;
	emitMessage(payload: unknown): void;
}

interface FakeTimers {
	readonly intervals: Map<number, { callback: () => void; intervalMs: number }>;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly timeouts: Map<number, { callback: () => void; delayMs: number }>;
	tick(intervalMs: number): void;
}

function fakeTimers(): FakeTimers {
	const intervals = new Map<number, { callback: () => void; intervalMs: number }>();
	const timeouts = new Map<number, { callback: () => void; delayMs: number }>();
	let nextId = 0;
	const scheduler: RealtimeWsBridgeScheduler = {
		clearInterval(handle) {
			intervals.delete(handle as number);
		},
		clearTimeout(handle) {
			timeouts.delete(handle as number);
		},
		setInterval(callback, intervalMs) {
			nextId += 1;
			intervals.set(nextId, { callback, intervalMs });
			return nextId;
		},
		setTimeout(callback, delayMs) {
			nextId += 1;
			timeouts.set(nextId, { callback, delayMs });
			return nextId;
		},
	};
	return {
		intervals,
		scheduler,
		tick(intervalMs) {
			for (const entry of intervals.values()) {
				if (entry.intervalMs === intervalMs) entry.callback();
			}
		},
		timeouts,
	};
}

function liveModel(
	id: string,
	capabilities: readonly string[],
	providerId = "provider-a",
): PluginModelInfo {
	return { capabilities: [...capabilities], id, providerId };
}

function fakeBroker(options: { readonly quotaFallback?: boolean | undefined } = {}) {
	const calls: BrokerCalls = { cancel: [], create: [], mint: [], open: [], revoke: [] };
	const sockets: FakeSocket[] = [];
	let tokenCounter = 0;
	const broker: RealtimeSessionModelBroker = {
		async listModels(query) {
			const models = [
				liveModel("gemini-live-duplex-1", [
					MODEL_CAPABILITIES.liveInteractive,
					MODEL_CAPABILITIES.liveDuplex,
				]),
				liveModel("gemini-live-1", [MODEL_CAPABILITIES.liveInteractive]),
			];
			return query?.providerId === undefined
				? models
				: models.filter((model) => model.providerId === query.providerId);
		},
		async createLiveInteraction(request) {
			calls.create.push(request);
			const requestedModel = request.modelId ?? "gemini-live-duplex-1";
			if (options.quotaFallback === true && requestedModel === "gemini-live-duplex-1") {
				throw Object.assign(new Error("quota"), {
					code: "LIVE_QUOTA_EXHAUSTED",
					fallbackModelId: "gemini-live-1",
				});
			}
			const isLive1 = requestedModel === "gemini-live-1";
			return {
				capabilities: {
					emitsOutputInterrupted: isLive1,
					supportsDiscreteTextInput: isLive1,
					supportsFullDuplex: !isLive1,
				},
				interactionId: `interaction-${calls.create.length}`,
				modelId: requestedModel,
				providerId: request.providerId ?? "provider-a",
			};
		},
		async mintLiveEphemeralToken(request) {
			calls.mint.push(request);
			tokenCounter += 1;
			return {
				authToken: `auth_tokens/${tokenCounter.toString(16).padStart(64, "0")}`,
				expiresAt: new Date(START_MS + 1_200_000).toISOString(),
			};
		},
		async revokeLiveEphemeralToken(request) {
			calls.revoke.push(request);
			return { revoked: true };
		},
		async cancelLiveInteraction(request) {
			calls.cancel.push(request);
			return { cancelled: true, fallbackUsed: false };
		},
		async openLiveServerWebSocket(request): Promise<PluginLiveServerWebSocket> {
			calls.open.push(request);
			const sent: Dict[] = [];
			const socket: FakeSocket = {
				closed: false,
				interactionId: request.interactionId,
				sent,
				close() {
					socket.closed = true;
				},
				emitMessage(payload) {
					request.onMessage(JSON.stringify(payload));
				},
				send(data) {
					sent.push(JSON.parse(String(data)) as Dict);
				},
			};
			sockets.push(socket);
			return socket;
		},
	};
	return { broker, calls, sockets };
}

function createInput(
	overrides: Partial<RealtimeSessionCreateParams> = {},
): RealtimeSessionCreateParams {
	return {
		conversationId: "conv-synthetic-integration",
		transport: "server_ws",
		...overrides,
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function fixture(options: { readonly quotaFallback?: boolean | undefined } = {}) {
	const clock = { current: START_MS };
	const timers = fakeTimers();
	const brokerHarness = fakeBroker(options);
	const ledger = new ModelUsageLedger();
	const leases = new TargetExecutionLeaseManager({ now: () => clock.current });
	const audits: AuditEntry[] = [];
	const bridges = new Map<string, RealtimeWsBridge>();
	let randomCounter = 0;
	const manager = new RealtimeSessionManager({
		audit: (entry) => {
			audits.push(entry);
			if (entry.action === "realtime.session.stop" && entry.targetId !== undefined) {
				const bridge = bridges.get(entry.targetId);
				if (bridge !== undefined) void bridge.detach();
			}
		},
		broker: brokerHarness.broker,
		ledger,
		leaseManager: leases,
		now: () => clock.current,
		randomBytes: (size) => {
			randomCounter += 1;
			return new Uint8Array(size).fill(randomCounter);
		},
		scheduler: timers.scheduler,
	});

	async function openBridge(
		ticket: Awaited<ReturnType<RealtimeSessionManager["createSession"]>>,
		bridgeOptions: {
			readonly onOutputInterrupted?: ((info: RealtimeWsOutputInterrupted) => void) | undefined;
		} = {},
	) {
		const session = manager.session(ticket.realtimeSessionId);
		if (session === undefined) throw new Error("session missing before bridge open");
		const bridge = new RealtimeWsBridge({
			broker: brokerHarness.broker,
			interactionId: ticket.interactionId,
			modelId: ticket.modelId,
			...(bridgeOptions.onOutputInterrupted === undefined
				? {}
				: { onOutputInterrupted: bridgeOptions.onOutputInterrupted }),
			providerId: ticket.providerId,
			scheduler: timers.scheduler,
			usageTracker: session.usageTracker,
		});
		bridges.set(ticket.realtimeSessionId, bridge);
		const connecting = bridge.connect();
		await flushMicrotasks();
		const socket = [...brokerHarness.sockets]
			.toReversed()
			.find((entry) => entry.interactionId === ticket.interactionId);
		if (socket === undefined) throw new Error("socket missing after bridge open");
		socket.emitMessage({ event_type: "interaction.connected" });
		await connecting;
		return { bridge, socket };
	}

	return { ...brokerHarness, audits, clock, leases, ledger, manager, openBridge, timers };
}

describe("Realtime session lifecycle integration", () => {
	test("superseding an active session revokes its token, cancels the interaction, releases its lease, and finalizes usage once", async () => {
		const { audits, calls, clock, leases, ledger, manager, openBridge } = fixture();
		const first = await manager.createSession(
			createInput({ conversationId: "conv-supersede-a", targetId: "linux:demo:a" }),
		);
		manager.attachControlSocket(first.realtimeSessionId);
		const firstBridge = await openBridge(first);
		const firstSession = manager.session(first.realtimeSessionId)!;
		const lease = leases.acquire({
			ownerId: first.realtimeSessionId,
			targetId: "linux:demo:a",
		});
		expect(lease.ok).toBe(true);
		expect(leases.isLockedByRealtime("linux:demo:a")).toBe(true);

		firstBridge.socket.emitMessage({
			event_type: "status_update",
			usage: { total_audio_seconds: 8, total_input_tokens: 100 },
		});
		firstSession.usageTracker.flush();
		clock.current += 1_000;
		firstBridge.socket.emitMessage({
			event_type: "status_update",
			usage: { total_audio_seconds: 15, total_input_tokens: 150 },
		});
		expect(aggregateRoleUsage(ledger.records).calls).toBe(1);

		const second = await manager.createSession(
			createInput({ conversationId: "conv-supersede-b", targetId: "linux:demo:b" }),
		);
		expect(second.realtimeSessionId).not.toBe(first.realtimeSessionId);
		expect(manager.session(first.realtimeSessionId)).toBeUndefined();
		expect(manager.session(second.realtimeSessionId)).toBeDefined();
		expect(calls.revoke.map((call) => call.authToken)).toEqual([first.authToken ?? ""]);
		expect(calls.cancel.map((call) => call.interactionId)).toEqual([first.interactionId]);
		expect(leases.isLockedByRealtime("linux:demo:a")).toBe(false);
		expect(firstBridge.bridge.closed).toBe(true);
		expect(firstBridge.socket.closed).toBe(true);

		const firstUsage = aggregateRoleUsage(ledger.records);
		expect(firstUsage).toMatchObject({ audioSeconds: 15, calls: 1, inputTokens: 150 });
		expect(
			audits.find(
				(entry) =>
					entry.action === "realtime.session.supersede" &&
					entry.targetId === first.realtimeSessionId,
			),
		).toBeDefined();
		expect(
			audits.find(
				(entry) =>
					entry.action === "realtime.session.stop" && entry.targetId === first.realtimeSessionId,
			)?.payload,
		).toMatchObject({ cancelled: true, leaseCount: 1, reason: "supersede", revokedTokens: 1 });

		await manager.shutdown();
	});

	test("the liveness reaper tears down a crashed session with its lease, bridge, token, interaction, and usage", async () => {
		const { audits, calls, clock, leases, ledger, manager, openBridge, timers } = fixture();
		const ticket = await manager.createSession(createInput({ targetId: "linux:demo:crash" }));
		const id = ticket.realtimeSessionId;
		expect(manager.attachControlSocket(id)).toBe(true);
		const { bridge, socket } = await openBridge(ticket);
		expect(leases.acquire({ ownerId: id, targetId: "linux:demo:crash" }).ok).toBe(true);
		socket.emitMessage({
			event_type: "status_update",
			usage: { total_audio_seconds: 4, total_input_tokens: 25 },
		});

		clock.current = START_MS + 10_000;
		expect(manager.heartbeat(id)).toBe(true);
		clock.current = START_MS + 34_999;
		expect(await manager.reap()).toEqual([]);
		expect(manager.activeSessionCount).toBe(1);

		clock.current = START_MS + 35_000;
		expect(await manager.reap()).toEqual([{ reason: "zombie_reaper", realtimeSessionId: id }]);
		expect(manager.activeSessionCount).toBe(0);
		expect(calls.revoke.map((call) => call.interactionId)).toEqual([ticket.interactionId]);
		expect(calls.cancel.map((call) => call.interactionId)).toEqual([ticket.interactionId]);
		expect(leases.isLockedByRealtime("linux:demo:crash")).toBe(false);
		expect(bridge.closed).toBe(true);
		expect(socket.closed).toBe(true);
		expect(timers.intervals.size).toBe(0);
		expect(aggregateRoleUsage(ledger.records)).toMatchObject({
			audioSeconds: 4,
			calls: 1,
			inputTokens: 25,
		});
		expect(
			audits.find((entry) => entry.action === "realtime.session.stop" && entry.targetId === id)
				?.payload,
		).toMatchObject({ orphaned: true, reason: "zombie_reaper" });
	});

	test("beacon teardown requires the exact teardown token and releases leases and usage", async () => {
		const { audits, calls, leases, ledger, manager, openBridge, timers } = fixture();
		const ticket = await manager.createSession(createInput({ targetId: "linux:demo:beacon" }));
		const id = ticket.realtimeSessionId;
		manager.attachControlSocket(id);
		const { bridge, socket } = await openBridge(ticket);
		expect(leases.acquire({ ownerId: id, targetId: "linux:demo:beacon" }).ok).toBe(true);
		socket.emitMessage({
			event_type: "status_update",
			usage: { total_audio_seconds: 2, total_input_tokens: 10 },
		});

		const lastChar = ticket.teardownToken.endsWith("0") ? "1" : "0";
		const wrongToken = `${ticket.teardownToken.slice(0, 63)}${lastChar}`;
		expect(await manager.teardownByToken(id, wrongToken)).toEqual({ stopped: false });
		expect(manager.session(id)).toBeDefined();
		expect(leases.isLockedByRealtime("linux:demo:beacon")).toBe(true);
		expect(bridge.closed).toBe(false);

		expect(await manager.teardownByToken(id, ticket.teardownToken)).toMatchObject({
			stopped: true,
		});
		expect(manager.session(id)).toBeUndefined();
		expect(calls.revoke.map((call) => call.authToken)).toEqual([ticket.authToken ?? ""]);
		expect(calls.cancel.map((call) => call.interactionId)).toEqual([ticket.interactionId]);
		expect(leases.isLockedByRealtime("linux:demo:beacon")).toBe(false);
		expect(bridge.closed).toBe(true);
		expect(socket.closed).toBe(true);
		expect(timers.intervals.size).toBe(0);
		expect(aggregateRoleUsage(ledger.records)).toMatchObject({
			audioSeconds: 2,
			calls: 1,
			inputTokens: 10,
		});
		expect(
			audits.find((entry) => entry.action === "realtime.session.stop" && entry.targetId === id)
				?.payload,
		).toMatchObject({ orphaned: true, reason: "beacon" });
	});

	test("quota fallback to gemini-live-1 drives the live-1 bridge path and records usage calls exactly once", async () => {
		const flushes: RealtimeWsOutputInterrupted[] = [];
		const { audits, calls, clock, ledger, manager, openBridge, timers } = fixture({
			quotaFallback: true,
		});
		const ticket = await manager.createSession(
			createInput({
				conversationId: "conv-fallback",
				languageCode: "en-US",
				maxDurationSeconds: 300,
				modelId: "gemini-live-duplex-1",
				targetId: "linux:demo:fallback",
			}),
		);
		expect(ticket.modelId).toBe("gemini-live-1");
		expect(ticket.capabilities.emitsOutputInterrupted).toBe(true);
		expect(calls.create.map((call) => call.modelId)).toEqual([
			"gemini-live-duplex-1",
			"gemini-live-1",
		]);
		expect(
			audits.find((entry) => entry.action === "realtime.session.create")?.payload,
		).toMatchObject({ fallbackFromModelId: "gemini-live-duplex-1", modelId: "gemini-live-1" });

		const id = ticket.realtimeSessionId;
		manager.attachControlSocket(id);
		const { bridge, socket } = await openBridge(ticket, {
			onOutputInterrupted: (info) => flushes.push(info),
		});

		bridge.pushClientAudio(new Uint8Array(3_200).fill(0x33));
		timers.tick(REALTIME_WS_TICK_INTERVAL_MS);
		const audioEvents = socket.sent.filter((event) => event.event_type === "input.audio.append");
		expect(audioEvents).toHaveLength(1);
		expect(Buffer.from(String(audioEvents[0]?.data), "base64")).toHaveLength(
			REALTIME_WS_AUDIO_CHUNK_BYTES,
		);
		expect(socket.sent.some((event) => event.event_type === "input.audio.stop")).toBe(false);

		const outputAudio = Buffer.alloc(8_000, 0x44).toString("base64");
		socket.emitMessage({ event_type: "output.audio.append", data: outputAudio });
		expect(bridge.outputAudioState).toEqual({
			bufferedBytes: 8_000,
			format: "s16le",
			initialized: true,
			sampleRateHz: 24_000,
		});
		socket.emitMessage({
			event_type: "usage_update",
			usage: { total_audio_seconds: 5, total_input_tokens: 100, total_output_tokens: 50 },
		});
		socket.emitMessage({ event_type: "output.interrupted" });
		expect(flushes).toEqual([{ flushedBytes: 8_000, modelId: "gemini-live-1" }]);
		expect(bridge.outputAudioState.bufferedBytes).toBe(0);
		socket.emitMessage({
			event_type: "usage_update",
			usage: { total_audio_seconds: 2, total_input_tokens: 20, total_output_tokens: 10 },
		});

		const completing = bridge.complete();
		await flushMicrotasks();
		socket.emitMessage({ event_type: "interaction.completed" });
		await expect(completing).resolves.toEqual({ cancelled: false, completed: true });
		clock.current += 1_000;
		await manager.stopSession(id, { orphaned: false });

		expect(calls.cancel).toHaveLength(0);
		expect(aggregateRoleUsage(ledger.records)).toMatchObject({
			audioSeconds: 7,
			calls: 1,
			inputTokens: 120,
			outputTokens: 60,
		});
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]).toMatchObject({
			capability: MODEL_CAPABILITIES.liveInteractive,
			count: 1,
			modelId: "gemini-live-1",
		});
		expect(timers.intervals.size).toBe(0);
	});
});
