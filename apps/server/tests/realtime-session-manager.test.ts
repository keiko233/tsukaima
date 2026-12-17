import { describe, expect, test } from "bun:test";
import { realtimeSessionTicketSchema, type RealtimeSessionCreateParams } from "@tsukaima/contracts";
import { ModelUsageLedger, type AgentCapability, type AuthChain } from "@tsukaima/core";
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
import {
	RealtimeSessionError,
	RealtimeSessionManager,
	type RealtimeSessionModelBroker,
	type RealtimeSessionManagerOptions,
} from "../src/services/realtime/realtime-session-manager.ts";

const START_MS = 1_760_000_000_000;

interface BrokerCalls {
	readonly cancel: PluginLiveCancelInteractionRequest[];
	readonly create: PluginLiveCreateInteractionRequest[];
	readonly list: unknown[];
	readonly mint: PluginLiveMintEphemeralTokenRequest[];
	readonly open: PluginLiveOpenServerWebSocketRequest[];
	readonly revoke: PluginLiveRevokeEphemeralTokenRequest[];
}

interface BrokerOptions {
	readonly cancelResults?: readonly ("ok" | "false" | Error)[];
	readonly createError?: unknown;
	readonly createForModel?: (modelId: string) => unknown;
	readonly mintError?: unknown;
	readonly models?: (query?: { readonly providerId?: string }) => readonly PluginModelInfo[];
	readonly tokenPrefix?: boolean;
}

function liveModel(id: string, providerId = "provider-a"): PluginModelInfo {
	return {
		id,
		providerId,
		capabilities: [
			MODEL_CAPABILITIES.liveInteractive,
			...(id === "gemini-live-duplex-1" ? [MODEL_CAPABILITIES.liveDuplex] : []),
		],
	};
}

function defaultModels(): PluginModelInfo[] {
	return [liveModel("gemini-live-duplex-1"), liveModel("gemini-live-1")];
}

function fakeBroker(options: BrokerOptions = {}): {
	readonly broker: RealtimeSessionModelBroker;
	readonly calls: BrokerCalls;
} {
	const calls: BrokerCalls = {
		cancel: [],
		create: [],
		list: [],
		mint: [],
		open: [],
		revoke: [],
	};
	let tokenCounter = 0;
	let cancelCounter = 0;
	const broker: RealtimeSessionModelBroker = {
		async listModels(query) {
			calls.list.push(query);
			const models = (options.models ?? defaultModels)(query);
			if (query?.providerId === undefined) return models;
			return models.filter((model) => model.providerId === query.providerId);
		},
		async createLiveInteraction(request) {
			calls.create.push(request);
			if (options.createError !== undefined) throw options.createError;
			const modelId = request.modelId ?? "gemini-live-duplex-1";
			const customError = options.createForModel?.(modelId);
			if (customError !== undefined) throw customError;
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
				...(request.transport === "webrtc"
					? { webrtcEndpointUrl: "https://live.invalid/interaction:webrtc" }
					: {}),
			};
		},
		async mintLiveEphemeralToken(request) {
			calls.mint.push(request);
			if (options.mintError !== undefined) throw options.mintError;
			tokenCounter += 1;
			const raw = tokenCounter.toString(16).padStart(64, "0");
			return {
				authToken: options.tokenPrefix === false ? raw : `auth_tokens/${raw}`,
				expiresAt: new Date(START_MS + 1_200_000).toISOString(),
			};
		},
		async revokeLiveEphemeralToken(request) {
			calls.revoke.push(request);
			return { revoked: true };
		},
		async cancelLiveInteraction(request) {
			calls.cancel.push(request);
			const configured = options.cancelResults;
			const result =
				configured === undefined
					? "ok"
					: (configured[Math.min(cancelCounter, configured.length - 1)] ?? "ok");
			cancelCounter += 1;
			if (result instanceof Error) throw result;
			if (result === "false") return { cancelled: false, fallbackUsed: true };
			return { cancelled: true, fallbackUsed: false };
		},
		async openLiveServerWebSocket(request): Promise<PluginLiveServerWebSocket> {
			calls.open.push(request);
			return { close() {}, send() {} };
		},
	};
	return { broker, calls };
}

function fixture(
	options: {
		readonly brokerOptions?: BrokerOptions;
		readonly maxConcurrentSessions?: number;
		readonly maxTokenMintsPerMinute?: number;
		readonly promptContext?: RealtimeSessionManagerOptions["promptContext"];
		readonly tokenMintWindowMs?: number;
	} = {},
) {
	const clock = { current: START_MS };
	const { broker, calls } = fakeBroker(options.brokerOptions);
	const ledger = new ModelUsageLedger();
	const audits: AuditEntry[] = [];
	const releasedOwners: string[] = [];
	const manager = new RealtimeSessionManager({
		audit: (entry) => {
			audits.push(entry);
		},
		broker,
		ledger,
		leaseManager: {
			releaseByOwner(ownerId) {
				releasedOwners.push(ownerId);
				return 1;
			},
		},
		...(options.maxConcurrentSessions === undefined
			? {}
			: { maxConcurrentSessions: options.maxConcurrentSessions }),
		...(options.maxTokenMintsPerMinute === undefined
			? {}
			: { maxTokenMintsPerMinute: options.maxTokenMintsPerMinute }),
		now: () => clock.current,
		...(options.promptContext === undefined ? {} : { promptContext: options.promptContext }),
		...(options.tokenMintWindowMs === undefined
			? {}
			: { tokenMintWindowMs: options.tokenMintWindowMs }),
	});
	return { audits, calls, clock, ledger, manager, releasedOwners };
}

function createInput(
	overrides: Partial<RealtimeSessionCreateParams> = {},
): RealtimeSessionCreateParams {
	return {
		conversationId: "conv-synthetic-realtime",
		...overrides,
	};
}

describe("RealtimeSessionManager core", () => {
	test("validates input and creates an interaction-scoped ticket with a frozen realtime AuthChain", async () => {
		const prompts: unknown[] = [];
		const { audits, calls, clock, manager } = fixture({
			promptContext: (input) => {
				prompts.push(input);
				return { baseInstruction: "You are a synthetic persona.", personaName: "Synthetic" };
			},
		});

		await expect(
			manager.createSession({ conversationId: "" } as RealtimeSessionCreateParams),
		).rejects.toBeDefined();

		const ticket = await manager.createSession(
			createInput({
				enableVideo: true,
				greetFirst: true,
				languageCode: "en-US",
				maxDurationSeconds: 600,
				preset: "live_coach",
				targetId: "target-synthetic",
				transport: "webrtc",
				voiceName: "Fola",
			}),
			{ isAdmin: true, operatorId: "operator-7" },
		);

		expect(realtimeSessionTicketSchema.parse(ticket)).toEqual(ticket);
		expect(ticket.realtimeSessionId).toMatch(/^rtc_[0-9a-f]{24}$/u);
		expect(ticket.teardownToken).toMatch(/^[0-9a-f]{64}$/u);
		expect(ticket.controlWsPath).toBe("/ws/realtime/session");
		expect(ticket.modelId).toBe("gemini-live-duplex-1");
		expect(ticket.providerId).toBe("provider-a");
		expect(ticket.personaName).toBe("Synthetic");
		expect(ticket.targetId).toBe("target-synthetic");
		expect(ticket.hardDeadlineAt).toBe(new Date(START_MS + 600_000).toISOString());
		expect(ticket.authToken).toMatch(/^auth_tokens\/[0-9a-f]{64}$/u);
		expect(ticket.webrtcEndpointUrl).toBe("https://live.invalid/interaction:webrtc");

		expect(prompts).toEqual([
			{
				conversationId: "conv-synthetic-realtime",
				modelId: "gemini-live-duplex-1",
				providerId: "provider-a",
				targetId: "target-synthetic",
			},
		]);
		expect(calls.create).toHaveLength(1);
		expect(calls.create[0]).toMatchObject({
			actionReliabilityMode: "auto",
			enableVideo: true,
			modelId: "gemini-live-duplex-1",
			providerId: "provider-a",
			transport: "webrtc",
			voiceName: "Fola",
		});
		expect(calls.create[0]?.systemInstruction).toContain("You are a synthetic persona.");
		expect(calls.create[0]?.systemInstruction).toContain("Greet the user first:");
		expect(calls.create[0]?.systemInstruction).toContain("Model backchannel frequency: HIGH.");
		expect(calls.create[0]?.systemInstruction).toContain("Model interruption frequency: HIGH.");
		expect(calls.mint).toHaveLength(1);
		expect(calls.mint[0]).toMatchObject({
			interactionId: "interaction-1",
			maxDurationSeconds: 600,
			providerId: "provider-a",
		});

		const session = manager.session(ticket.realtimeSessionId);
		expect(session).toBeDefined();
		const chain = session!.authChain;
		expect(chain.surface).toBe("realtime");
		expect(chain.expiresAtMs).toBe(START_MS + 600_000);
		expect(chain.principal).toMatchObject({ id: "operator-7", isAdmin: true });
		expect(Object.isFrozen(chain)).toBe(true);
		expect(Object.isFrozen(chain.principal)).toBe(true);
		expect(Object.isFrozen(chain.effectiveCapabilities)).toBe(true);
		expect(chain.effectiveCapabilities.has("device.observe")).toBe(true);
		expect(chain.deniedCapabilities.has("device.shell")).toBe(true);
		expect(chain.deniedTools.has("device_exec")).toBe(true);
		expect(() =>
			(chain.effectiveCapabilities as unknown as Set<string>).add("device.shell"),
		).toThrow();
		expect(Object.isFrozen(manager.listSessions()[0])).toBe(true);
		expect(manager.listSessions()).toEqual([
			{
				hardDeadlineAt: new Date(START_MS + 600_000).toISOString(),
				interactionId: "interaction-1",
				modelId: "gemini-live-duplex-1",
				pendingApproval: null,
				providerId: "provider-a",
				realtimeSessionId: ticket.realtimeSessionId,
				targetId: "target-synthetic",
				transport: "webrtc",
			},
		]);
		expect(audits.map((entry) => entry.action)).toEqual(["realtime.session.create"]);
		expect(audits[0]).toMatchObject({
			action: "realtime.session.create",
			actorId: "operator-7",
			result: "ok",
			targetId: ticket.realtimeSessionId,
			targetKind: "realtime-session",
		});
		expect(JSON.stringify(audits)).not.toContain(ticket.teardownToken);
		expect(JSON.stringify(audits)).not.toContain(ticket.authToken);
		clock.current += 1;
		expect(manager.session(ticket.realtimeSessionId)?.hardDeadlineAtMs).toBe(START_MS + 600_000);
	});

	test("routes model selection by reliability/language and applies the prompt harness per model", async () => {
		const { calls, manager } = fixture();
		const deterministic = await manager.createSession(
			createInput({
				actionReliabilityMode: "deterministic_agent",
				preset: "custom",
				backchannelLevel: "high",
				interruptionLevel: "low",
				languageCode: "en-US",
			}),
		);
		expect(deterministic.modelId).toBe("gemini-live-1");
		expect(deterministic.capabilities).toEqual({
			emitsOutputInterrupted: true,
			supportsDiscreteTextInput: true,
			supportsFullDuplex: false,
		});
		expect(calls.create[0]?.systemInstruction).not.toContain("Model backchannel frequency:");

		const chinese = await manager.createSession(createInput({ languageCode: "zh-CN" }));
		expect(chinese.modelId).toBe("gemini-live-1");
		const pinned = await manager.createSession(
			createInput({ modelId: "gemini-live-duplex-1", languageCode: "zh-CN" }),
		);
		expect(pinned.modelId).toBe("gemini-live-duplex-1");
	});

	test("returns MODEL_UNAVAILABLE when no enabled live model exists", async () => {
		const { manager } = fixture({ brokerOptions: { models: () => [] } });
		const error = await manager.createSession(createInput()).catch((caught) => caught);
		expect(error).toBeInstanceOf(RealtimeSessionError);
		expect((error as RealtimeSessionError).code).toBe("MODEL_UNAVAILABLE");
	});

	test("falls back to gemini-live-1 once when Duplex 1 quota is exhausted", async () => {
		const quotaError = Object.assign(new Error("quota"), {
			code: "LIVE_QUOTA_EXHAUSTED",
			fallbackModelId: "gemini-live-1",
		});
		const { audits, calls, manager } = fixture({
			brokerOptions: {
				createForModel: (modelId) => (modelId === "gemini-live-duplex-1" ? quotaError : undefined),
			},
		});
		const ticket = await manager.createSession(
			createInput({ preset: "live_coach", languageCode: "en-US" }),
		);
		expect(ticket.modelId).toBe("gemini-live-1");
		expect(ticket.capabilities.emitsOutputInterrupted).toBe(true);
		expect(calls.create.map((call) => call.modelId)).toEqual([
			"gemini-live-duplex-1",
			"gemini-live-1",
		]);
		expect(calls.create[1]?.systemInstruction).toContain("Model backchannel frequency: HIGH.");
		expect(
			audits.find((entry) => entry.action === "realtime.session.create")?.payload,
		).toMatchObject({
			fallbackFromModelId: "gemini-live-duplex-1",
			modelId: "gemini-live-1",
		});
	});

	test("enforces max concurrent sessions and supersedes the oldest active session", async () => {
		const { audits, calls, ledger, manager, releasedOwners } = fixture();
		const first = await manager.createSession(createInput({ conversationId: "conv-a" }));
		await expect(
			manager.createSession(
				createInput({
					conversationId: "conv-b",
					supersedeExisting: false,
				}),
			),
		).rejects.toMatchObject({ code: "MAX_CONCURRENT_SESSIONS" });
		expect(calls.create).toHaveLength(1);
		expect(manager.session(first.realtimeSessionId)).toBeDefined();

		const second = await manager.createSession(
			createInput({ conversationId: "conv-b", supersedeExisting: true }),
		);
		expect(second.realtimeSessionId).not.toBe(first.realtimeSessionId);
		expect(manager.session(first.realtimeSessionId)).toBeUndefined();
		expect(manager.session(second.realtimeSessionId)).toBeDefined();
		expect(manager.listSessions().map((entry) => entry.realtimeSessionId)).toEqual([
			second.realtimeSessionId,
		]);
		expect(releasedOwners).toEqual([first.realtimeSessionId]);
		expect(calls.revoke.map((call) => call.interactionId)).toEqual(["interaction-1"]);
		expect(calls.cancel.map((call) => call.interactionId)).toEqual(["interaction-1"]);
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]?.count).toBe(1);
		expect(audits.map((entry) => entry.action)).toEqual([
			"realtime.session.create",
			"realtime.session.create",
			"realtime.session.stop",
			"realtime.session.supersede",
			"realtime.session.create",
		]);
	});

	test("rate-limits token mints to 5 per minute per operator and recurs after the window", async () => {
		const { calls, clock, manager } = fixture({
			maxConcurrentSessions: 2,
			maxTokenMintsPerMinute: 5,
		});
		const ticket = await manager.createSession(createInput(), "operator-a");
		for (let index = 0; index < 4; index += 1) {
			const refreshed = await manager.refreshToken(ticket.realtimeSessionId);
			expect(refreshed.authToken).toMatch(/^auth_tokens\/[0-9a-f]{64}$/u);
		}
		const blocked = await manager.refreshToken(ticket.realtimeSessionId).catch((caught) => caught);
		expect(blocked).toBeInstanceOf(RealtimeSessionError);
		expect((blocked as RealtimeSessionError).code).toBe("TOKEN_RATE_LIMITED");
		expect(calls.mint).toHaveLength(5);

		const other = await manager.createSession(
			createInput({ conversationId: "conv-other" }),
			"operator-b",
		);
		expect(other.realtimeSessionId).not.toBe(ticket.realtimeSessionId);

		clock.current += 60_001;
		const afterWindow = await manager.refreshToken(ticket.realtimeSessionId);
		expect(afterWindow.authToken).toMatch(/^auth_tokens\/[0-9a-f]{64}$/u);
		expect(calls.mint).toHaveLength(7);
	});

	test("a failed session create does not consume token-mint quota", async () => {
		const failure = Object.assign(new Error("upstream"), { code: "LIVE_UPSTREAM_ERROR" });
		const { calls, manager } = fixture({
			brokerOptions: { createError: failure },
			maxTokenMintsPerMinute: 1,
		});
		for (let index = 0; index < 3; index += 1) {
			const error = await manager.createSession(createInput()).catch((caught) => caught);
			expect(error).toBeInstanceOf(RealtimeSessionError);
		}
		expect(calls.create).toHaveLength(3);
	});

	test("cancels a created interaction and releases quota when the initial token mint fails", async () => {
		const mintError = Object.assign(new Error("mint"), { code: "LIVE_UPSTREAM_ERROR" });
		const { calls, manager } = fixture({
			brokerOptions: { mintError },
			maxTokenMintsPerMinute: 1,
		});
		await expect(manager.createSession(createInput())).rejects.toMatchObject({
			code: "TOKEN_MINT_FAILED",
		});
		expect(calls.create).toHaveLength(1);
		expect(calls.cancel).toHaveLength(1);
		expect(manager.activeSessionCount).toBe(0);

		// The failed mint released its reservation, so a retry is still allowed within the window.
		const broker2 = fakeBroker();
		const manager2 = new RealtimeSessionManager({
			broker: broker2.broker,
			maxTokenMintsPerMinute: 1,
			now: () => START_MS,
		});
		await expect(manager2.createSession(createInput())).resolves.toBeDefined();
	});

	test("stops a session idempotently: revokes every minted token, skips cancel when not orphaned, and finalizes usage once", async () => {
		const { audits, calls, ledger, manager, releasedOwners } = fixture({
			brokerOptions: { tokenPrefix: true },
		});
		const ticket = await manager.createSession(
			createInput({ transport: "webrtc" }),
			"operator-stop",
		);
		await manager.refreshToken(ticket.realtimeSessionId);
		const session = manager.session(ticket.realtimeSessionId)!;
		session.usageTracker.recordEvent({
			event_type: "status_update",
			usage: { total_audio_seconds: 30, total_input_tokens: 100 },
		});

		const stopped = await manager.stopSession(ticket.realtimeSessionId, {
			orphaned: false,
			reason: "stop",
		});
		expect(stopped.stopped).toBe(true);
		expect(stopped.usage?.totalAudioSeconds).toBe(30);
		expect(manager.session(ticket.realtimeSessionId)).toBeUndefined();
		expect(releasedOwners).toEqual([ticket.realtimeSessionId]);
		expect(calls.revoke.map((call) => call.authToken)).toEqual([
			`auth_tokens/${"1".padStart(64, "0")}`,
			`auth_tokens/${"2".padStart(64, "0")}`,
		]);
		expect(calls.revoke.every((call) => call.interactionId === "interaction-1")).toBe(true);
		expect(calls.cancel).toHaveLength(0);
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]).toMatchObject({
			audioSeconds: 30,
			capability: MODEL_CAPABILITIES.liveInteractive,
			count: 1,
			inputTokens: 100,
			modelId: "gemini-live-duplex-1",
		});

		const again = await manager.stopSession(ticket.realtimeSessionId);
		expect(again).toEqual({ stopped: false });
		expect(calls.revoke).toHaveLength(2);
		expect(ledger.records).toHaveLength(1);
		expect(audits.filter((entry) => entry.action === "realtime.session.stop")).toHaveLength(1);
	});

	test("cancels orphaned interactions with a single retry", async () => {
		const retryable = Object.assign(new Error("transient"), { code: "LIVE_NETWORK_ERROR" });
		const { calls, manager } = fixture({
			brokerOptions: { cancelResults: [retryable, "false", "ok"] },
		});
		const first = await manager.createSession(createInput({ conversationId: "conv-retry-1" }));
		const stopped = await manager.stopSession(first.realtimeSessionId);
		expect(stopped.stopped).toBe(true);
		expect(calls.cancel).toHaveLength(2);

		const { calls: calls2, manager: manager2 } = fixture({
			brokerOptions: { cancelResults: ["false", "ok"] },
		});
		const second = await manager2.createSession(createInput());
		await manager2.stopSession(second.realtimeSessionId);
		expect(calls2.cancel).toHaveLength(2);
	});

	test("refreshToken rejects stopped sessions and expires at the hard deadline", async () => {
		const { clock, manager } = fixture();
		const ticket = await manager.createSession(createInput({ maxDurationSeconds: 60 }));
		await manager.stopSession(ticket.realtimeSessionId);
		await expect(manager.refreshToken(ticket.realtimeSessionId)).rejects.toMatchObject({
			code: "SESSION_NOT_FOUND",
		});

		const second = await manager.createSession(
			createInput({ conversationId: "conv-deadline", maxDurationSeconds: 60 }),
		);
		clock.current += 60_000;
		await expect(manager.refreshToken(second.realtimeSessionId)).rejects.toMatchObject({
			code: "SESSION_EXPIRED",
		});
		expect(manager.session(second.realtimeSessionId)).toBeUndefined();
	});

	test("freezes an immutable realtime AuthChain with permanent denials per session", async () => {
		const { manager } = fixture();
		const ticket = await manager.createSession(createInput());
		const chain = manager.session(ticket.realtimeSessionId)!.authChain as AuthChain;
		expect([...chain.effectiveCapabilities].toSorted()).toEqual(
			(
				[
					"chat.reply",
					"device.act",
					"device.observe",
					"goal.control",
					"goal.create",
					"memory.read",
				] satisfies AgentCapability[]
			).toSorted(),
		);
		expect(chain.deniedCapabilities.has("device.shell")).toBe(true);
		expect(chain.deniedCapabilities.has("plugin.invoke")).toBe(true);
		expect(chain.deniedTools.has("device_exec")).toBe(true);
		expect(chain.deniedTools.has("device-control.exec")).toBe(true);
	});
});
