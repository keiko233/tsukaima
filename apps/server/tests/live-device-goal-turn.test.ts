import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyTool, ContentPart } from "@tanstack/ai";
import {
	goalStepEventPayloadSchema,
	runtimeSettingsPatchSchema,
	settingsViewSchema,
	type GoalRecord,
} from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import type {
	PluginLiveCancelInteractionRequest,
	PluginLiveCreateInteractionRequest,
	PluginLiveOpenServerWebSocketRequest,
	PluginLiveServerSocketCloseEvent,
	PluginLiveServerSocketData,
	PluginLiveServerWebSocket,
	PluginModelInfo,
} from "@tsukaima/sdk";
import { z } from "zod";
import {
	patchRuntimeSettings,
	publicRuntimeSettings,
	readRuntimeSettings,
	readRuntimeSettingsSync,
} from "../src/runtime-settings.ts";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_DUPLEX_MODEL,
} from "../src/services/ai-provider-live-gemini.ts";
import {
	fastPathModelTraceFields,
	goalStepModelTraceFields,
	type GoalStepTraceInput,
} from "../src/services/goals/goal-step-trace.ts";
import {
	runLiveDeviceGoalTurn,
	type LiveDeviceGoalToolHost,
} from "../src/services/goals/live-device-goal-turn.ts";
import type { ResolvedModelRole } from "../src/services/model-role-routing.ts";
import type { RealtimeSessionModelBroker } from "../src/services/realtime/realtime-session-core.ts";
import type { RealtimeWsBridgeScheduler } from "../src/services/realtime/realtime-ws-bridge.ts";

type Dict = Record<string, unknown>;

interface FakeSocket extends PluginLiveServerWebSocket {
	readonly closeCalls: { readonly code: number | undefined; readonly reason: string | undefined }[];
	readonly sent: PluginLiveServerSocketData[];
	emitClose(code: number, reason: string): void;
	emitError(error: Error): void;
	emitMessage(payload: unknown): void;
}

interface FakeScheduler {
	readonly intervals: Map<number, { callback: () => void; intervalMs: number }>;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly timeouts: Map<number, { callback: () => void; delayMs: number }>;
	runTimeouts(): void;
	tick(): void;
}

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop()!, { force: true, recursive: true });
	}
});

function createFakeScheduler(): FakeScheduler {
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
		runTimeouts() {
			for (const handle of timeouts.keys()) {
				const entry = timeouts.get(handle);
				if (entry === undefined) continue;
				timeouts.delete(handle);
				entry.callback();
			}
		},
		scheduler,
		tick() {
			for (const entry of intervals.values()) entry.callback();
		},
		timeouts,
	};
}

function createFakeSocket(request: PluginLiveOpenServerWebSocketRequest): FakeSocket {
	const closeCalls: { readonly code: number | undefined; readonly reason: string | undefined }[] =
		[];
	const sent: PluginLiveServerSocketData[] = [];
	return {
		closeCalls,
		sent,
		close(code, reason) {
			closeCalls.push({ code, reason });
		},
		emitClose(code, reason) {
			request.onClose?.({ code, reason } satisfies PluginLiveServerSocketCloseEvent);
		},
		emitError(error) {
			request.onError?.(error);
		},
		emitMessage(payload) {
			request.onMessage(JSON.stringify(payload));
		},
		send(data) {
			sent.push(data);
		},
	};
}

function sentMessages(socket: FakeSocket): Dict[] {
	return socket.sent.map((item) => JSON.parse(String(item)) as Dict);
}

async function flushMicrotasks(rounds = 12): Promise<void> {
	for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function makeGoal(overrides: Partial<GoalRecord> = {}): GoalRecord {
	const now = new Date("2026-12-18T12:00:00.000Z").toISOString();
	return {
		adapterKind: "device",
		allowedCapabilities: ["device.control"],
		authChain: null,
		budget: {
			maxActions: 10,
			maxConsecutiveFailures: 3,
			maxCostUsd: 1,
			maxIdleMs: 60_000,
			maxModelTurns: 10,
			maxWallTimeMs: 60_000,
		},
		checklist: [],
		checkpoint: {
			consecutiveFailures: 0,
			frameUnavailableStreak: 0,
			lastReason: null,
			lastSummary: null,
			sideEffectPending: false,
			updatedAt: now,
		},
		constraints: [],
		createdAt: now,
		durableConversationId: "goal-conv-synthetic",
		id: "goal-synthetic-1",
		nextRunAt: null,
		objective: "Open synthetic settings",
		ownership: {
			originChatKind: "webui",
			ownerDisplayName: "Admin",
			ownerIsAdmin: true,
			ownerPlatformId: "admin-1",
			ownerUserId: "user-admin-1",
		},
		parentChatObjectId: null,
		parentSessionId: null,
		recovery: {
			attempts: 0,
			enabled: false,
			lastErrorCode: null,
			maxAttempts: 3,
			windowStartedAt: null,
		},
		stage: "operating",
		status: "running",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		targetId: "linux:synthetic",
		title: "Synthetic device goal",
		updatedAt: now,
		usage: {
			actions: 0,
			costUsd: 0,
			modelTurns: 0,
			wallTimeMs: 0,
		},
		version: 1,
		...overrides,
	} as unknown as GoalRecord;
}

function makeResolved(
	modelId = GEMINI_LIVE_DUPLEX_MODEL,
	providerId = "gemini",
	source: ResolvedModelRole["source"] = "policy",
): ResolvedModelRole {
	return {
		source,
		target: { modelId, providerId },
	};
}

function makeModelInfo(id: string, providerId = "gemini"): PluginModelInfo {
	return {
		capabilities: ["audio.live_interactive"],
		id,
		providerId,
	};
}

function makeBrokerFixture(options?: {
	readonly createImpl?: (
		req: PluginLiveCreateInteractionRequest,
	) => Promise<{ interactionId: string; modelId: string; providerId: string }>;
	readonly models?: readonly PluginModelInfo[];
	readonly openError?: Error;
}) {
	const createRequests: PluginLiveCreateInteractionRequest[] = [];
	const cancelRequests: PluginLiveCancelInteractionRequest[] = [];
	const sockets: FakeSocket[] = [];
	const openRequests: PluginLiveOpenServerWebSocketRequest[] = [];
	let seq = 0;

	const broker: RealtimeSessionModelBroker = {
		async cancelLiveInteraction(req) {
			cancelRequests.push(req);
			return { cancelled: true, fallbackUsed: false };
		},
		async createLiveInteraction(req) {
			createRequests.push(req);
			const capabilities = {
				emitsOutputInterrupted: false,
				supportsDiscreteTextInput: true,
				supportsFullDuplex: true,
			};
			if (options?.createImpl !== undefined) {
				const res = await options.createImpl(req);
				return {
					capabilities,
					interactionId: res.interactionId,
					modelId: res.modelId,
					providerId: res.providerId,
				};
			}
			seq += 1;
			return {
				capabilities,
				interactionId: `interaction-synthetic-${seq}`,
				modelId: req.modelId ?? GEMINI_LIVE_DUPLEX_MODEL,
				providerId: req.providerId ?? "gemini",
			};
		},
		async listModels() {
			return options?.models ?? [];
		},
		async mintLiveEphemeralToken() {
			throw new Error("not used");
		},
		async openLiveServerWebSocket(req) {
			openRequests.push(req);
			if (options?.openError !== undefined) throw options.openError;
			const socket = createFakeSocket(req);
			sockets.push(socket);
			return socket;
		},
		async revokeLiveEphemeralToken() {
			throw new Error("not used");
		},
	};

	return { broker, cancelRequests, createRequests, openRequests, sockets };
}

function makeTool(
	name: string,
	execute: (args: unknown) => Promise<unknown>,
	description = `Synthetic ${name}`,
): AnyTool {
	return {
		description,
		execute,
		inputSchema: z.object({ action: z.string().optional() }),
		name,
	} as unknown as AnyTool;
}

describe("deviceGoalLiveEnabled runtime setting", () => {
	test("defaults to unset/off, persists across reads, and clears on null", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-live-goal-settings-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		migrateDomainDatabase(db);

		const initial = await readRuntimeSettings(db);
		expect(initial.deviceGoalLiveEnabled).toBeUndefined();
		expect(readRuntimeSettingsSync(db).deviceGoalLiveEnabled).toBeUndefined();
		expect(publicRuntimeSettings(initial).deviceGoalLiveEnabled).toBeUndefined();

		const enabled = await patchRuntimeSettings(
			db,
			runtimeSettingsPatchSchema.parse({ deviceGoalLiveEnabled: true }),
		);
		expect(enabled.deviceGoalLiveEnabled).toBe(true);
		expect(readRuntimeSettingsSync(db).deviceGoalLiveEnabled).toBe(true);
		expect(
			settingsViewSchema.parse({
				...publicRuntimeSettings(enabled),
				logLevel: enabled.logLevel,
				plugins: [],
			}).deviceGoalLiveEnabled,
		).toBe(true);

		const cleared = await patchRuntimeSettings(
			db,
			runtimeSettingsPatchSchema.parse({ deviceGoalLiveEnabled: null }),
		);
		expect(cleared.deviceGoalLiveEnabled).toBeUndefined();
		expect(readRuntimeSettingsSync(db).deviceGoalLiveEnabled).toBeUndefined();
	});
});

describe("runLiveDeviceGoalTurn", () => {
	test("runs duplex live turn with SoM frames, ephemeral tool image, paired function_result, and trace attribution", async () => {
		const sched = createFakeScheduler();
		const fixture = makeBrokerFixture();
		const traces: GoalStepTraceInput[] = [];
		const executedArgs: unknown[] = [];
		let ephemeralSink: ((callId: string, parts: readonly ContentPart[]) => void) | undefined;

		const host: LiveDeviceGoalToolHost = {
			async resolveToolsForConversation(_conversationId, options) {
				ephemeralSink = options?.onEphemeralToolImages;
				expect(options?.surface).toBe("goal");
				return [
					makeTool("device_observe", async (args) => {
						executedArgs.push(args);
						ephemeralSink?.("call-obs-1", [
							{
								source: {
									mimeType: "image/jpeg",
									type: "data",
									value: "POST_ACTION_JPEG",
								},
								type: "image",
							} as unknown as ContentPart,
						]);
						return {
							elements: [{ id: "e001", label: "Save" }],
							image: {
								source: {
									mimeType: "image/jpeg",
									type: "data",
									value: "INLINE_SHOULD_REDACT",
								},
								type: "image",
							},
						};
					}),
				];
			},
		};

		const promise = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal: makeGoal(),
			host,
			images: [{ data: "INITIAL_SOM_JPEG", mimeType: "image/jpeg" }],
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Observe the screen and finish.",
			scheduler: sched.scheduler,
			signal: new AbortController().signal,
			traceStep: (entry) => traces.push(entry),
		});

		await flushMicrotasks();
		expect(fixture.createRequests).toHaveLength(1);
		expect(fixture.createRequests[0]?.modelId).toBe(GEMINI_LIVE_DUPLEX_MODEL);
		expect(fixture.createRequests[0]?.enableVideo).toBe(true);

		const socket = fixture.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();

		// 10 ticks = 1 FPS video tick sends the initial SoM frame.
		for (let i = 0; i < 10; i += 1) sched.tick();
		expect(
			sentMessages(socket).some(
				(msg) =>
					msg.event_type === "input.video.append" &&
					String(msg.data ?? "").includes("INITIAL_SOM_JPEG"),
			),
		).toBe(true);

		// Emit a function_call; verify paired function_result redacts inline image and streams ephemeral frame.
		socket.emitMessage({
			arguments: { action: "capture" },
			call_id: "call-obs-1",
			event_type: "function_call",
			name: "device_observe",
		});
		await flushMicrotasks();
		expect(executedArgs).toEqual([{ action: "capture" }]);

		const toolResults = sentMessages(socket).filter((msg) => msg.event_type === "function_result");
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]).toMatchObject({
			call_id: "call-obs-1",
			is_error: false,
			name: "device_observe",
		});
		expect(JSON.stringify(toolResults[0]?.result)).not.toContain("INLINE_SHOULD_REDACT");

		for (let i = 0; i < 10; i += 1) sched.tick();
		expect(
			sentMessages(socket).some(
				(msg) =>
					msg.event_type === "input.video.append" &&
					String(msg.data ?? "").includes("POST_ACTION_JPEG"),
			),
		).toBe(true);

		socket.emitMessage({
			delta: "GOAL_DONE: verified save button",
			event_type: "output.text.delta",
			usage: { total_input_tokens: 420, total_output_tokens: 35 },
		});
		socket.emitMessage({ event_type: "interaction.completed" });

		const result = await promise;
		expect(result).toEqual({ kind: "completed", text: "GOAL_DONE: verified save button" });
		expect(fixture.cancelRequests).toHaveLength(0);

		const decision = traces.find((item) => item.kind === "decision" && item.ok === true);
		expect(decision).toMatchObject({
			inputTokens: 420,
			modelId: GEMINI_LIVE_DUPLEX_MODEL,
			modelRole: "audio.live_interactive",
			modelSource: "policy",
			providerId: "gemini",
			outputTokens: 35,
			source: "planner",
		});
		expect(
			goalStepEventPayloadSchema.parse({
				...decision,
				index: 1,
			}).modelRole,
		).toBe("audio.live_interactive");
	});

	test("retries gemini-live-1 on LIVE_QUOTA_EXHAUSTED, and falls back when unavailable or exhausted", async () => {
		const sched = createFakeScheduler();
		let attempt = 0;
		const fixture = makeBrokerFixture({
			createImpl: async (req) => {
				attempt += 1;
				if (attempt === 1) {
					throw Object.assign(new Error("quota exhausted"), { code: "LIVE_QUOTA_EXHAUSTED" });
				}
				return {
					interactionId: "interaction-fallback-1",
					modelId: req.modelId ?? GEMINI_LIVE_1_MODEL,
					providerId: req.providerId ?? "gemini",
				};
			},
			models: [makeModelInfo(GEMINI_LIVE_1_MODEL)],
		});

		const traces: GoalStepTraceInput[] = [];
		const host: LiveDeviceGoalToolHost = {
			resolveToolsForConversation: async () => [],
		};

		const retryPromise = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Continue",
			scheduler: sched.scheduler,
			signal: new AbortController().signal,
			traceStep: (entry) => traces.push(entry),
		});

		await flushMicrotasks();
		expect(fixture.createRequests.map((r) => r.modelId)).toEqual([
			GEMINI_LIVE_DUPLEX_MODEL,
			GEMINI_LIVE_1_MODEL,
		]);
		const socket = fixture.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		socket.emitMessage({ event_type: "output.text.done", text: "GOAL_WAIT: waiting" });
		socket.emitMessage({ event_type: "interaction.completed" });

		const retryResult = await retryPromise;
		expect(retryResult).toEqual({ kind: "completed", text: "GOAL_WAIT: waiting" });
		expect(traces.find((t) => t.kind === "decision")?.modelId).toBe(GEMINI_LIVE_1_MODEL);

		// When fallback model is not in catalog, falls back to chat.reply.
		const exhaustedFixture = makeBrokerFixture({
			createImpl: async () => {
				throw Object.assign(new Error("quota exhausted"), { code: "LIVE_QUOTA_EXHAUSTED" });
			},
			models: [],
		});
		const exhaustedResult = await runLiveDeviceGoalTurn({
			broker: exhaustedFixture.broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Continue",
			scheduler: sched.scheduler,
			signal: new AbortController().signal,
		});
		expect(exhaustedResult).toEqual({ kind: "fallback", reason: "LIVE_QUOTA_EXHAUSTED" });
	});

	test("falls back on unavailable model, handshake timeout, and silent response timeout", async () => {
		const host: LiveDeviceGoalToolHost = { resolveToolsForConversation: async () => [] };

		const unavailable = await runLiveDeviceGoalTurn({
			broker: makeBrokerFixture().broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => undefined },
			prompt: "Observe",
			signal: new AbortController().signal,
		});
		expect(unavailable).toEqual({ kind: "fallback", reason: "live_model_unavailable" });

		const nativeSource = await runLiveDeviceGoalTurn({
			broker: makeBrokerFixture().broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: {
				resolve: async () => makeResolved(GEMINI_LIVE_DUPLEX_MODEL, "gemini", "native"),
			},
			prompt: "Observe",
			signal: new AbortController().signal,
		});
		expect(nativeSource).toEqual({ kind: "fallback", reason: "live_model_unavailable" });

		// Handshake timeout cancels interaction cleanly.
		const hsSched = createFakeScheduler();
		const hsFixture = makeBrokerFixture();
		const hsPromise = runLiveDeviceGoalTurn({
			broker: hsFixture.broker,
			goal: makeGoal(),
			handshakeTimeoutMs: 50,
			host,
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Observe",
			scheduler: hsSched.scheduler,
			signal: new AbortController().signal,
		});
		await flushMicrotasks();
		hsSched.runTimeouts();
		expect(await hsPromise).toEqual({ kind: "fallback", reason: "live_handshake_timeout" });
		expect(hsFixture.cancelRequests).toHaveLength(1);

		// Silent response timeout after handshake falls back cleanly with event diagnostics.
		const respSched = createFakeScheduler();
		const respFixture = makeBrokerFixture();
		const respTraces: GoalStepTraceInput[] = [];
		const respPromise = runLiveDeviceGoalTurn({
			broker: respFixture.broker,
			goal: makeGoal(),
			host,
			images: [{ data: "FRAME_BYTES", mimeType: "image/jpeg" }],
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Observe",
			responseTimeoutMs: 50,
			scheduler: respSched.scheduler,
			signal: new AbortController().signal,
			traceStep: (entry) => respTraces.push(entry),
		});
		await flushMicrotasks();
		respFixture.sockets[0]!.emitMessage({ event_type: "interaction.connected" });
		respFixture.sockets[0]!.emitMessage({
			event_type: "output.audio.append",
			data: "SECRET_AUDIO_PAYLOAD",
		});
		await flushMicrotasks();
		respSched.runTimeouts();
		expect(await respPromise).toEqual({ kind: "fallback", reason: "live_response_timeout" });
		expect(respFixture.cancelRequests).toHaveLength(1);
		const timeoutTrace = respTraces.find((entry) => entry.errorCode === "live_response_timeout");
		expect(timeoutTrace?.summary).toContain("events=interaction.connected:1,output.audio.append:1");
		expect(timeoutTrace?.summary).toContain("initialImage=yes tools=0");
		expect(timeoutTrace?.summary).not.toContain("SECRET_AUDIO_PAYLOAD");
	});

	test("enforces Goal tool allowlist and realtime targetLease lock with paired error function_result", async () => {
		const sched = createFakeScheduler();
		const fixture = makeBrokerFixture();
		const traces: GoalStepTraceInput[] = [];
		let actCalls = 0;

		const host: LiveDeviceGoalToolHost = {
			resolveToolsForConversation: async () => [
				makeTool("device_act", async () => {
					actCalls += 1;
					return { ok: true };
				}),
			],
		};

		const promise = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal: makeGoal({ targetId: "linux:synthetic" }),
			host,
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Tap Save",
			scheduler: sched.scheduler,
			signal: new AbortController().signal,
			targetLease: { isLockedByRealtime: (id) => id === "linux:synthetic" },
			traceStep: (entry) => traces.push(entry),
		});

		await flushMicrotasks();
		const socket = fixture.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();

		socket.emitMessage({
			arguments: {},
			call_id: "call-disallowed",
			event_type: "function_call",
			name: "shell_exec",
		});
		socket.emitMessage({
			arguments: { action: "tap" },
			call_id: "call-locked",
			event_type: "function_call",
			name: "device_act",
		});
		await flushMicrotasks();

		expect(actCalls).toBe(0);
		const results = sentMessages(socket).filter((msg) => msg.event_type === "function_result");
		expect(results).toHaveLength(2);
		expect(results.find((r) => r.call_id === "call-disallowed")).toMatchObject({
			is_error: true,
			result: { aborted: true, code: "TOOL_NOT_ALLOWED" },
		});
		expect(results.find((r) => r.call_id === "call-locked")).toMatchObject({
			is_error: true,
			result: { aborted: true, code: "TARGET_LOCKED_BY_REALTIME" },
		});
		expect(traces.map((t) => t.errorCode)).toContain("TOOL_NOT_ALLOWED");
		expect(traces.map((t) => t.errorCode)).toContain("TARGET_LOCKED_BY_REALTIME");

		socket.emitMessage({ event_type: "output.text.done", text: "GOAL_WAIT: target locked" });
		socket.emitMessage({ event_type: "interaction.completed" });
		expect(await promise).toEqual({ kind: "completed", text: "GOAL_WAIT: target locked" });
	});

	test("never replays on chat.reply after a tool executed, and propagates AbortSignal without fallback", async () => {
		// Post-side-effect close returns GOAL_CONTINUE instead of fallback.
		const closeSched = createFakeScheduler();
		const closeFixture = makeBrokerFixture();
		const host: LiveDeviceGoalToolHost = {
			resolveToolsForConversation: async () => [makeTool("device_act", async () => ({ ok: true }))],
		};

		const closePromise = runLiveDeviceGoalTurn({
			broker: closeFixture.broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Perform action",
			scheduler: closeSched.scheduler,
			signal: new AbortController().signal,
		});
		await flushMicrotasks();
		const closeSocket = closeFixture.sockets[0]!;
		closeSocket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		closeSocket.emitMessage({
			arguments: { action: "tap" },
			call_id: "call-act-1",
			event_type: "function_call",
			name: "device_act",
		});
		await flushMicrotasks();
		closeSocket.emitClose(1006, "network drop");

		const closeOutcome = await closePromise;
		expect(closeOutcome.kind).toBe("completed");
		if (closeOutcome.kind === "completed") {
			expect(closeOutcome.text).toStartWith("GOAL_CONTINUE:");
		}

		// AbortSignal rejects cleanly and cancels the interaction instead of falling back.
		const abortController = new AbortController();
		const abortSched = createFakeScheduler();
		const abortFixture = makeBrokerFixture();
		const abortPromise = runLiveDeviceGoalTurn({
			broker: abortFixture.broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => makeResolved() },
			prompt: "Observe",
			scheduler: abortSched.scheduler,
			signal: abortController.signal,
		});
		await flushMicrotasks();
		abortFixture.sockets[0]!.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		abortController.abort();

		await expect(abortPromise).rejects.toThrow("goal_turn_aborted");
		expect(abortFixture.cancelRequests).toHaveLength(1);
	});

	test("formats step trace model attribution for audio.live_interactive, chat, and decision.fast", () => {
		expect(
			goalStepModelTraceFields("audio.live_interactive", {
				modelId: GEMINI_LIVE_DUPLEX_MODEL,
				providerId: "gemini",
				source: "policy",
			}),
		).toEqual({
			modelId: GEMINI_LIVE_DUPLEX_MODEL,
			modelRole: "audio.live_interactive",
			modelSource: "policy",
			providerId: "gemini",
		});
		expect(
			goalStepModelTraceFields("chat", {
				modelId: "chat-model-1",
				providerId: "provider-a",
				source: "runtime-setting",
			}),
		).toEqual({
			modelId: "chat-model-1",
			modelRole: "chat",
			modelSource: "runtime-setting",
			providerId: "provider-a",
		});
		expect(
			fastPathModelTraceFields({
				modelId: "vision-fast-1",
				providerId: "provider-a",
				source: "catalog",
			}),
		).toEqual({
			modelId: "vision-fast-1",
			modelRole: "decision.fast",
			modelSource: "catalog",
			providerId: "provider-a",
		});
	});
});
