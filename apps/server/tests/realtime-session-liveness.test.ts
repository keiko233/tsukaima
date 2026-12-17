import { describe, expect, test } from "bun:test";
import type { RealtimeSessionCreateParams } from "@tsukaima/contracts";
import { ModelUsageLedger } from "@tsukaima/core";
import {
	MODEL_CAPABILITIES,
	type AuditEntry,
	type PluginLiveCancelInteractionRequest,
	type PluginLiveCreateInteractionRequest,
	type PluginLiveMintEphemeralTokenRequest,
	type PluginLiveRevokeEphemeralTokenRequest,
	type PluginLiveServerWebSocket,
	type PluginModelInfo,
} from "@tsukaima/sdk";
import {
	REALTIME_REAPER_INTERVAL_MS,
	RealtimeSessionManager,
	type RealtimeLivenessScheduler,
	type RealtimeSessionModelBroker,
} from "../src/services/realtime/realtime-session-manager.ts";

const START_MS = 1_760_000_000_000;
const SESSION_A = "rtc_000000000000000000000001";

interface BrokerCalls {
	readonly cancel: PluginLiveCancelInteractionRequest[];
	readonly create: PluginLiveCreateInteractionRequest[];
	readonly mint: PluginLiveMintEphemeralTokenRequest[];
	readonly revoke: PluginLiveRevokeEphemeralTokenRequest[];
}

function liveModel(
	id: string,
	capabilities: readonly string[],
	providerId = "provider-a",
): PluginModelInfo {
	return {
		capabilities: [...capabilities],
		id,
		providerId,
	};
}

function defaultModels(): readonly PluginModelInfo[] {
	return [
		liveModel("gemini-live-duplex-1", [
			MODEL_CAPABILITIES.liveInteractive,
			MODEL_CAPABILITIES.liveDuplex,
		]),
		liveModel("gemini-live-1", [MODEL_CAPABILITIES.liveInteractive]),
	];
}

function fakeBroker(options: { readonly cancelResults?: readonly ("ok" | Error)[] } = {}): {
	readonly broker: RealtimeSessionModelBroker;
	readonly calls: BrokerCalls;
} {
	const calls: BrokerCalls = { cancel: [], create: [], mint: [], revoke: [] };
	let tokenCounter = 0;
	let cancelCounter = 0;
	const broker: RealtimeSessionModelBroker = {
		async listModels() {
			return defaultModels();
		},
		async createLiveInteraction(request) {
			calls.create.push(request);
			const modelId = request.modelId ?? "gemini-live-duplex-1";
			const isLive1 = modelId === "gemini-live-1";
			return {
				capabilities: {
					emitsOutputInterrupted: isLive1,
					supportsDiscreteTextInput: isLive1,
					supportsFullDuplex: !isLive1,
				},
				interactionId: `interaction-${calls.create.length}`,
				modelId,
				providerId: request.providerId ?? "provider-a",
			};
		},
		async mintLiveEphemeralToken(request) {
			calls.mint.push(request);
			tokenCounter += 1;
			const suffix = tokenCounter.toString(16).padStart(64, "0");
			return {
				authToken: `auth_tokens/${suffix}`,
				expiresAt: new Date(START_MS + 1_200_000).toISOString(),
			};
		},
		async revokeLiveEphemeralToken(request) {
			calls.revoke.push(request);
			return { revoked: true };
		},
		async cancelLiveInteraction(request) {
			calls.cancel.push(request);
			const configured = options.cancelResults?.[cancelCounter];
			cancelCounter += 1;
			if (configured instanceof Error) throw configured;
			return { cancelled: true, fallbackUsed: false };
		},
		async openLiveServerWebSocket(): Promise<PluginLiveServerWebSocket> {
			return { close() {}, send() {} };
		},
	};
	return { broker, calls };
}

interface FakeScheduler {
	readonly scheduler: RealtimeLivenessScheduler;
	active(): readonly { readonly callback: () => void; readonly intervalMs: number }[];
	tick(): void;
}

function fakeScheduler(): FakeScheduler {
	const intervals = new Map<number, { callback: () => void; intervalMs: number }>();
	let nextId = 0;
	const scheduler: RealtimeLivenessScheduler = {
		clearInterval(handle) {
			intervals.delete(handle as number);
		},
		setInterval(callback, intervalMs) {
			nextId += 1;
			intervals.set(nextId, { callback, intervalMs });
			return nextId;
		},
	};
	return {
		active: () => [...intervals.values()],
		scheduler,
		tick() {
			for (const entry of intervals.values()) entry.callback();
		},
	};
}

function createInput(
	overrides: Partial<RealtimeSessionCreateParams> = {},
): RealtimeSessionCreateParams {
	return {
		conversationId: "conv-synthetic-liveness",
		modelId: "gemini-live-duplex-1",
		...overrides,
	};
}

function fixture(
	options: {
		readonly brokerOptions?: { readonly cancelResults?: readonly ("ok" | Error)[] };
		readonly maxConcurrentSessions?: number;
		readonly scheduler?: RealtimeLivenessScheduler;
		readonly zombieTimeoutMs?: number;
	} = {},
) {
	const clock = { current: START_MS };
	const { broker, calls } = fakeBroker(options.brokerOptions);
	const ledger = new ModelUsageLedger();
	const audits: AuditEntry[] = [];
	const releasedOwners: string[] = [];
	let releaseAllCalls = 0;
	let randomCounter = 0;
	const manager = new RealtimeSessionManager({
		audit: (entry) => {
			audits.push(entry);
		},
		broker,
		leaseManager: {
			releaseAll() {
				releaseAllCalls += 1;
				return 0;
			},
			releaseByOwner(ownerId) {
				releasedOwners.push(ownerId);
				return 1;
			},
		},
		ledger,
		...(options.maxConcurrentSessions === undefined
			? {}
			: { maxConcurrentSessions: options.maxConcurrentSessions }),
		now: () => clock.current,
		randomBytes: (size) => {
			randomCounter += 1;
			return new Uint8Array(size).fill(randomCounter);
		},
		...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
		...(options.zombieTimeoutMs === undefined ? {} : { zombieTimeoutMs: options.zombieTimeoutMs }),
	});
	return {
		audits,
		calls,
		clock,
		getReleaseAllCalls: () => releaseAllCalls,
		ledger,
		manager,
		releasedOwners,
	};
}

describe("RealtimeSessionManager liveness and reaper", () => {
	test("reaps a session that misses the 25s heartbeat window and retries cancellation once", async () => {
		const retryable = Object.assign(new Error("transient"), { code: "LIVE_NETWORK_ERROR" });
		const { audits, calls, clock, ledger, manager, releasedOwners } = fixture({
			brokerOptions: { cancelResults: [retryable] },
		});
		const ticket = await manager.createSession(createInput());
		const id = ticket.realtimeSessionId;
		const authToken = ticket.authToken ?? "";
		expect(manager.sessionLiveness(id)).toEqual({
			controlAttached: false,
			createdAtMs: START_MS,
			hardDeadlineAtMs: START_MS + 900_000,
			lastActivityAtMs: START_MS,
			realtimeSessionId: id,
		});

		expect(manager.attachControlSocket(id)).toBe(true);
		expect(manager.sessionLiveness(id)?.controlAttached).toBe(true);
		clock.current += 10_000;
		expect(manager.heartbeat(id)).toBe(true);
		clock.current += 10_000;
		expect(manager.heartbeat(id)).toBe(true);

		clock.current = START_MS + 44_999;
		expect(await manager.reap()).toEqual([]);
		expect(manager.activeSessionCount).toBe(1);

		clock.current = START_MS + 45_000;
		expect(await manager.reap()).toEqual([{ reason: "zombie_reaper", realtimeSessionId: id }]);
		expect(manager.activeSessionCount).toBe(0);
		expect(manager.session(id)).toBeUndefined();
		expect(manager.heartbeat(id)).toBe(false);
		expect(calls.revoke).toEqual([
			{
				authToken,
				interactionId: ticket.interactionId,
				providerId: ticket.providerId,
			},
		]);
		expect(calls.cancel.map((call) => call.interactionId)).toEqual([
			ticket.interactionId,
			ticket.interactionId,
		]);
		expect(releasedOwners).toEqual([id]);
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]?.count).toBe(1);
		const stop = audits.find((entry) => entry.action === "realtime.session.stop");
		expect(stop).toMatchObject({
			payload: {
				cancelAttempts: 2,
				cancelled: true,
				leaseCount: 1,
				orphaned: true,
				reason: "zombie_reaper",
				revokedTokens: 1,
			},
			result: "ok",
			targetId: id,
		});

		expect(await manager.reap()).toEqual([]);
		expect(calls.cancel).toHaveLength(2);
		expect(ledger.records).toHaveLength(1);
		expect(audits.filter((entry) => entry.action === "realtime.session.stop")).toHaveLength(1);
	});

	test("reaps a session that never attaches a control socket after 25s", async () => {
		const { calls, clock, ledger, manager, releasedOwners } = fixture();
		const ticket = await manager.createSession(createInput());
		expect(manager.attachControlSocket(SESSION_A)).toBe(false);
		expect(manager.heartbeat(SESSION_A)).toBe(false);
		expect(manager.sessionLiveness(SESSION_A)).toBeUndefined();

		clock.current += 24_999;
		expect(await manager.reap()).toEqual([]);
		clock.current += 1;
		expect(await manager.reap()).toEqual([
			{ reason: "zombie_reaper", realtimeSessionId: ticket.realtimeSessionId },
		]);
		expect(calls.revoke).toHaveLength(1);
		expect(calls.cancel).toHaveLength(1);
		expect(releasedOwners).toEqual([ticket.realtimeSessionId]);
		expect(ledger.records).toHaveLength(1);
	});

	test("reaps an attached session at its hard deadline even while heartbeats continue", async () => {
		const { audits, clock, ledger, manager } = fixture();
		const ticket = await manager.createSession(createInput({ maxDurationSeconds: 60 }));
		const id = ticket.realtimeSessionId;
		manager.attachControlSocket(id);
		for (let elapsed = 10_000; elapsed < 60_000; elapsed += 10_000) {
			clock.current = START_MS + elapsed;
			expect(manager.heartbeat(id)).toBe(true);
			expect(await manager.reap()).toEqual([]);
		}
		clock.current = START_MS + 60_000;
		expect(manager.heartbeat(id)).toBe(true);
		expect(await manager.reap()).toEqual([{ reason: "hard_deadline", realtimeSessionId: id }]);
		expect(manager.activeSessionCount).toBe(0);
		expect(ledger.records).toHaveLength(1);
		const stop = audits.find((entry) => entry.action === "realtime.session.stop");
		expect(stop?.payload).toMatchObject({ reason: "hard_deadline", cancelled: true });
	});

	test("teardownByToken requires the exact 256-bit session teardown token", async () => {
		const { audits, calls, ledger, manager, releasedOwners } = fixture({
			maxConcurrentSessions: 2,
		});
		const first = await manager.createSession(createInput({ conversationId: "conv-beacon-a" }));
		const second = await manager.createSession(createInput({ conversationId: "conv-beacon-b" }));
		const id = first.realtimeSessionId;
		const firstAuthToken = first.authToken ?? "";
		expect(first.teardownToken).toMatch(/^[0-9a-f]{64}$/u);
		const lastChar = first.teardownToken.endsWith("0") ? "1" : "0";
		const sameLengthWrong = `${first.teardownToken.slice(0, 63)}${lastChar}`;

		expect(await manager.teardownByToken(SESSION_A, first.teardownToken)).toEqual({
			stopped: false,
		});
		expect(await manager.teardownByToken(id, sameLengthWrong)).toEqual({ stopped: false });
		expect(await manager.teardownByToken(id, first.teardownToken.slice(0, 63))).toEqual({
			stopped: false,
		});
		expect(await manager.teardownByToken(id, `${first.teardownToken}00`)).toEqual({
			stopped: false,
		});
		expect(await manager.teardownByToken(id, "A".repeat(64))).toEqual({
			stopped: false,
		});
		expect(await manager.teardownByToken(id, second.teardownToken)).toEqual({ stopped: false });
		expect(manager.activeSessionCount).toBe(2);
		expect(calls.revoke).toHaveLength(0);
		expect(calls.cancel).toHaveLength(0);

		expect(await manager.teardownByToken(id, first.teardownToken)).toMatchObject({ stopped: true });
		expect(manager.session(id)).toBeUndefined();
		expect(manager.session(second.realtimeSessionId)).toBeDefined();
		expect(calls.revoke.map((call) => call.authToken)).toEqual([firstAuthToken]);
		expect(calls.cancel.map((call) => call.interactionId)).toEqual([first.interactionId]);
		expect(releasedOwners).toEqual([id]);
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]?.count).toBe(1);
		expect(audits.find((entry) => entry.action === "realtime.session.stop")?.payload).toMatchObject(
			{
				orphaned: true,
				reason: "beacon",
			},
		);

		expect(await manager.teardownByToken(id, first.teardownToken)).toEqual({ stopped: false });
		expect(calls.cancel).toHaveLength(1);
		expect(ledger.records).toHaveLength(1);
	});

	test("detachControlSocket tears the session down with ws_disconnect", async () => {
		const { audits, calls, clock, ledger, manager, releasedOwners } = fixture();
		const ticket = await manager.createSession(createInput());
		const id = ticket.realtimeSessionId;
		expect(manager.attachControlSocket(id)).toBe(true);
		clock.current += 4_321;
		expect(manager.heartbeat(id)).toBe(true);
		expect(manager.sessionLiveness(id)?.lastActivityAtMs).toBe(START_MS + 4_321);

		const stopped = await manager.detachControlSocket(id);
		expect(stopped.stopped).toBe(true);
		expect(manager.session(id)).toBeUndefined();
		expect(manager.heartbeat(id)).toBe(false);
		expect(calls.revoke).toHaveLength(1);
		expect(calls.cancel).toHaveLength(1);
		expect(releasedOwners).toEqual([id]);
		expect(ledger.records).toHaveLength(1);
		expect(audits.find((entry) => entry.action === "realtime.session.stop")?.payload).toMatchObject(
			{
				orphaned: true,
				reason: "ws_disconnect",
			},
		);
		expect(await manager.detachControlSocket(id)).toEqual({ stopped: false });
	});

	test("server shutdown tears down every session, releases all leases, and stops the reaper", async () => {
		const sched = fakeScheduler();
		const { audits, calls, ledger, manager, releasedOwners } = fixture({
			maxConcurrentSessions: 2,
			scheduler: sched.scheduler,
		});
		const first = await manager.createSession(createInput({ conversationId: "conv-shutdown-a" }));
		const second = await manager.createSession(createInput({ conversationId: "conv-shutdown-b" }));
		const firstAuthToken = first.authToken ?? "";
		const secondAuthToken = second.authToken ?? "";
		expect(sched.active()).toHaveLength(1);

		expect(await manager.shutdown()).toBe(2);
		expect(manager.activeSessionCount).toBe(0);
		expect(sched.active()).toHaveLength(0);
		expect(calls.revoke.map((call) => call.authToken).toSorted()).toEqual(
			[firstAuthToken, secondAuthToken].toSorted(),
		);
		expect(calls.cancel.map((call) => call.interactionId).toSorted()).toEqual(
			[first.interactionId, second.interactionId].toSorted(),
		);
		expect(releasedOwners.toSorted()).toEqual(
			[first.realtimeSessionId, second.realtimeSessionId].toSorted(),
		);
		expect(ledger.records).toHaveLength(2);
		expect(ledger.records.every((record) => record.count === 1)).toBe(true);
		expect(
			audits
				.filter((entry) => entry.action === "realtime.session.stop")
				.every((entry) => (entry.payload as { reason?: string }).reason === "shutdown"),
		).toBe(true);

		const revokeCount = calls.revoke.length;
		const cancelCount = calls.cancel.length;
		expect(await manager.shutdown()).toBe(0);
		expect(calls.revoke).toHaveLength(revokeCount);
		expect(calls.cancel).toHaveLength(cancelCount);
		expect(ledger.records).toHaveLength(2);
	});

	test("starts and stops the reaper timer around active sessions and reaps on a tick", async () => {
		const sched = fakeScheduler();
		const { calls, clock, ledger, manager } = fixture({
			maxConcurrentSessions: 2,
			scheduler: sched.scheduler,
		});
		expect(sched.active()).toHaveLength(0);

		const first = await manager.createSession(createInput({ conversationId: "conv-timer-a" }));
		expect(sched.active()).toHaveLength(1);
		expect(sched.active()[0]?.intervalMs).toBe(REALTIME_REAPER_INTERVAL_MS);
		await manager.stopSession(first.realtimeSessionId, { orphaned: false });
		expect(sched.active()).toHaveLength(0);

		const second = await manager.createSession(createInput({ conversationId: "conv-timer-b" }));
		expect(sched.active()).toHaveLength(1);
		expect(manager.attachControlSocket(second.realtimeSessionId)).toBe(true);
		clock.current += 25_000;
		sched.tick();
		expect(await manager.reap()).toEqual([
			{ reason: "zombie_reaper", realtimeSessionId: second.realtimeSessionId },
		]);
		expect(sched.active()).toHaveLength(0);
		expect(manager.activeSessionCount).toBe(0);
		expect(calls.cancel).toHaveLength(1);
		expect(ledger.records).toHaveLength(2);
	});
});
