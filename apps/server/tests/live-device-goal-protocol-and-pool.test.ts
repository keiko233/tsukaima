import { describe, expect, test } from "bun:test";
import type { PluginLiveServerSocketCloseEvent } from "@tsukaima/sdk";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_DUPLEX_MODEL,
} from "../src/services/ai-provider-live-gemini.ts";
import type { GoalStepTraceInput } from "../src/services/goals/goal-step-trace.ts";
import { GoalLiveSessionPool } from "../src/services/goals/live-device-goal-pool.ts";
import {
	extractModelTextFromEvent,
	isTurnCompleteEvent,
	MUTATING_DEVICE_TOOLS,
	readTokenTotals,
	resolveDeterministicGoalLiveModel,
} from "../src/services/goals/live-device-goal-protocol.ts";
import {
	runLiveDeviceGoalTurn,
	type LiveDeviceGoalToolHost,
} from "../src/services/goals/live-device-goal-turn.ts";
import { RealtimeWsBridge } from "../src/services/realtime/realtime-ws-bridge.ts";
import {
	createFakeScheduler,
	createFakeSocket,
	flushMicrotasks,
	makeBrokerFixture,
	makeGoal,
	makeModelInfo,
	makeResolved,
	makeTool,
	sentMessages,
} from "./live-device-goal-fixtures.ts";

describe("Live Interactions protocol parsing (CU4 PR1)", () => {
	test("completes on real transcript.delta/stop, ignores interim and user echoes, and reads status_update idle + usage", async () => {
		const sched = createFakeScheduler();
		const fixture = makeBrokerFixture({ models: [makeModelInfo(GEMINI_LIVE_1_MODEL)] });
		const traces: GoalStepTraceInput[] = [];
		const host: LiveDeviceGoalToolHost = { resolveToolsForConversation: async () => [] };

		const promise = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => makeResolved(GEMINI_LIVE_1_MODEL) },
			prompt: "Check synthetic screen state",
			responseTimeoutMs: 500,
			scheduler: sched.scheduler,
			signal: new AbortController().signal,
			traceStep: (entry) => traces.push(entry),
		});

		await flushMicrotasks();
		const socket = fixture.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();

		// Pre-response idle status update must NOT prematurely abort with live_empty_response.
		socket.emitMessage({ event_type: "interaction.status_update", status: "idle" });
		socket.emitMessage({ event_type: "output.audio.append", data: "AAAA" });
		socket.emitMessage({ event_type: "step.start", source: "user" });
		socket.emitMessage({ delta: "USER_ECHO_IGNORE", event_type: "step.delta", source: "user" });
		socket.emitMessage({ delta: "VIDEO_ECHO_IGNORE", event_type: "step.delta", source: "video" });
		socket.emitMessage({ event_type: "step.stop", source: "user" });
		socket.emitMessage({
			event_type: "output.transcript.start",
			source: "model",
			transcript_id: "tx-1",
		});
		socket.emitMessage({
			event_type: "output.transcript.delta",
			source: "model",
			text: "GOAL_DONE: partial",
			transcript_id: "tx-1",
			transcription_type: "interim",
		});
		socket.emitMessage({
			event_type: "output.transcript.delta",
			source: "model",
			text: "GOAL_DONE: ",
			transcript_id: "tx-1",
			transcription_type: "final",
		});
		socket.emitMessage({
			event_type: "output.transcript.delta",
			source: "model",
			text: "verified synthetic state",
			transcript_id: "tx-1",
			transcription_type: "final",
		});
		socket.emitMessage({
			event_type: "output.transcript.stop",
			source: "model",
			transcript_id: "tx-1",
		});
		socket.emitMessage({
			event_type: "interaction.status_update",
			input_tokens: 310,
			output_tokens: 24,
			status: "idle",
			thought_tokens: 16,
		});
		await flushMicrotasks();
		// Unpooled finalize calls bridge.complete(); confirm drain via interaction.completed or timer.
		expect(sentMessages(socket).some((m) => m.event_type === "interaction.complete")).toBe(true);
		sched.runTimeouts();

		const result = await promise;
		expect(result).toEqual({ kind: "completed", text: "GOAL_DONE: verified synthetic state" });
		const decision = traces.find((t) => t.kind === "decision" && t.ok === true);
		expect(decision).toMatchObject({
			inputTokens: 310,
			modelId: GEMINI_LIVE_1_MODEL,
			outputTokens: 40,
		});

		expect(
			extractModelTextFromEvent({
				delta: "model step chunk",
				event_type: "step.delta",
				source: "model",
			}),
		).toEqual({ text: "model step chunk" });
		expect(
			extractModelTextFromEvent({ delta: "ignored", event_type: "step.delta", source: "user" }),
		).toBeNull();
		expect(
			isTurnCompleteEvent({ event_type: "interaction.status_update", status: "  IDLE " }, true),
		).toBe(true);
		expect(
			isTurnCompleteEvent({ event_type: "interaction.status_update", status: "idle" }, false),
		).toBe(false);
		const totals = { inputTokens: 0, outputTokens: 0 };
		readTokenTotals(
			{
				event_type: "interaction.status_update",
				usage: { input_tokens: 90, total_output_tokens: 12, thought_tokens: 5 },
			},
			totals,
		);
		expect(totals).toEqual({ inputTokens: 90, outputTokens: 12 });
		for (const tool of [
			"device_ground_and_act",
			"device-control.ground_and_act",
			"device_servo_drag",
			"device-control.servo_drag",
		]) {
			expect(MUTATING_DEVICE_TOOLS.has(tool)).toBe(true);
		}
	});

	test("settles promptly on non-user output.transcript.stop even before status idle", async () => {
		const sched = createFakeScheduler();
		const fixture = makeBrokerFixture();
		const host: LiveDeviceGoalToolHost = { resolveToolsForConversation: async () => [] };

		const promise = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal: makeGoal(),
			host,
			modelRoleResolver: { resolve: async () => makeResolved(GEMINI_LIVE_1_MODEL) },
			prompt: "Finish",
			responseTimeoutMs: 5_000,
			scheduler: sched.scheduler,
			signal: new AbortController().signal,
			verdictSettleMs: 50,
		});
		await flushMicrotasks();
		const socket = fixture.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		socket.emitMessage({
			event_type: "output.transcript.delta",
			source: "model",
			text: "GOAL_WAIT: pending animation",
			transcription_type: "final",
		});
		socket.emitMessage({ event_type: "output.transcript.stop", source: "model" });
		sched.runTimeouts();
		await flushMicrotasks();
		expect(sentMessages(socket).some((m) => m.event_type === "interaction.complete")).toBe(true);
		sched.runTimeouts();
		expect(await promise).toEqual({ kind: "completed", text: "GOAL_WAIT: pending animation" });
	});
});

describe("Deterministic Goal model routing & warm session pool (CU4 PR1)", () => {
	test("routes gemini-live-duplex-1 policy to enabled gemini-live-1 deterministic_agent and falls back when absent", async () => {
		const enabledBroker = makeBrokerFixture({ models: [makeModelInfo(GEMINI_LIVE_1_MODEL)] });
		expect(
			await resolveDeterministicGoalLiveModel({
				broker: enabledBroker.broker,
				resolved: makeResolved(GEMINI_LIVE_DUPLEX_MODEL),
			}),
		).toEqual({
			actionReliabilityMode: "deterministic_agent",
			modelId: GEMINI_LIVE_1_MODEL,
			providerId: "gemini",
			thinkingLevel: "low",
		});

		const absentBroker = makeBrokerFixture({ models: [] });
		expect(
			await resolveDeterministicGoalLiveModel({
				broker: absentBroker.broker,
				resolved: makeResolved(GEMINI_LIVE_DUPLEX_MODEL),
			}),
		).toEqual({
			actionReliabilityMode: "duplex_collab",
			modelId: GEMINI_LIVE_DUPLEX_MODEL,
			providerId: "gemini",
		});

		const pool = new GoalLiveSessionPool();
		const sched = createFakeScheduler();
		const host: LiveDeviceGoalToolHost = { resolveToolsForConversation: async () => [] };
		const turnPromise = runLiveDeviceGoalTurn({
			broker: absentBroker.broker,
			goal: makeGoal({ id: "goal-no-live1" }),
			host,
			modelRoleResolver: { resolve: async () => makeResolved(GEMINI_LIVE_DUPLEX_MODEL) },
			prompt: "Turn without live-1",
			scheduler: sched.scheduler,
			sessionPool: pool,
			signal: new AbortController().signal,
		});
		await flushMicrotasks();
		expect(absentBroker.createRequests[0]).toMatchObject({
			actionReliabilityMode: "duplex_collab",
			modelId: GEMINI_LIVE_DUPLEX_MODEL,
		});
		const socket = absentBroker.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		socket.emitMessage({ event_type: "output.text.done", text: "GOAL_DONE: duplex fallback" });
		socket.emitMessage({ event_type: "interaction.completed" });
		expect(await turnPromise).toEqual({ kind: "completed", text: "GOAL_DONE: duplex fallback" });
		expect(pool.size).toBe(0);
		await pool.shutdown();
	});

	test("reuses one warm gemini-live-1 session across consecutive Goal turns and cancels on eviction", async () => {
		const pool = new GoalLiveSessionPool();
		const sched = createFakeScheduler();
		const fixture = makeBrokerFixture({ models: [makeModelInfo(GEMINI_LIVE_1_MODEL)] });
		const tools = [makeTool("device_observe", async () => ({ ok: true }))];
		const host: LiveDeviceGoalToolHost = { resolveToolsForConversation: async () => tools };
		const goal = makeGoal({ id: "goal-warm-1", targetId: "linux:synthetic" });

		const turn1 = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal,
			host,
			images: [{ data: "FRAME_1", mimeType: "image/jpeg" }],
			modelRoleResolver: { resolve: async () => makeResolved(GEMINI_LIVE_DUPLEX_MODEL) },
			prompt: "Step 1 prompt",
			scheduler: sched.scheduler,
			sessionPool: pool,
			signal: new AbortController().signal,
		});
		await flushMicrotasks();
		expect(fixture.createRequests).toHaveLength(1);
		expect(fixture.createRequests[0]).toMatchObject({
			actionReliabilityMode: "deterministic_agent",
			inputSteps: [],
			modelId: GEMINI_LIVE_1_MODEL,
			thinkingLevel: "low",
		});
		const socket = fixture.sockets[0]!;
		socket.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		expect(sentMessages(socket)).toContainEqual({
			data: "FRAME_1",
			event_type: "input.video.append",
			mime_type: "image/jpeg",
			stream_id: "screen",
		});
		expect(sentMessages(socket)).toContainEqual({
			content: [{ text: "Step 1 prompt", type: "text" }],
			event_type: "input",
		});
		socket.emitMessage({
			event_type: "output.transcript.delta",
			source: "model",
			text: "GOAL_CONTINUE: step 1 done",
			transcription_type: "final",
		});
		socket.emitMessage({ event_type: "interaction.status_update", status: "idle" });
		expect(await turn1).toEqual({ kind: "completed", text: "GOAL_CONTINUE: step 1 done" });
		expect(pool.size).toBe(1);
		expect(fixture.cancelRequests).toHaveLength(0);
		expect(socket.closeCalls).toHaveLength(0);

		const turn2 = runLiveDeviceGoalTurn({
			broker: fixture.broker,
			goal,
			host,
			images: [{ data: "FRAME_2", mimeType: "image/jpeg" }],
			modelRoleResolver: { resolve: async () => makeResolved(GEMINI_LIVE_DUPLEX_MODEL) },
			prompt: "Step 2 prompt",
			scheduler: sched.scheduler,
			sessionPool: pool,
			signal: new AbortController().signal,
		});
		await flushMicrotasks();
		expect(fixture.createRequests).toHaveLength(1);
		expect(sentMessages(socket)).toContainEqual({
			content: [{ text: "Step 2 prompt", type: "text" }],
			event_type: "input",
		});
		socket.emitMessage({
			event_type: "output.transcript.delta",
			source: "model",
			text: "GOAL_DONE: step 2 done",
			transcription_type: "final",
		});
		socket.emitMessage({ event_type: "interaction.status_update", status: "idle" });
		expect(await turn2).toEqual({ kind: "completed", text: "GOAL_DONE: step 2 done" });
		expect(pool.size).toBe(1);
		expect(fixture.cancelRequests).toHaveLength(0);

		await pool.evictGoal(goal.id, "goal_completed");
		expect(pool.size).toBe(0);
		expect(socket.closeCalls).toHaveLength(1);
		expect(fixture.cancelRequests).toEqual([{ interactionId: "int-pr1-1", providerId: "gemini" }]);
		await pool.shutdown();
	});
});

describe("RealtimeWsBridge reconnection & duplicate frame suppression (CU4 PR1)", () => {
	test("reconnects on interaction.requires_reconnection using same interactionId, re-sends frame, and flushes pending results", async () => {
		const sched = createFakeScheduler();
		const closes: PluginLiveServerSocketCloseEvent[] = [];
		const fixture = makeBrokerFixture();
		const bridge = new RealtimeWsBridge({
			broker: fixture.broker,
			interactionId: "int-reconnect-1",
			modelId: GEMINI_LIVE_1_MODEL,
			onClose: (event) => closes.push(event),
			onFunctionCall: async (call) => ({ isError: false, result: { echoed: call.callId } }),
			providerId: "gemini",
			scheduler: sched.scheduler,
			suppressDuplicateVideoFrames: true,
		});

		const connecting = bridge.connect();
		await flushMicrotasks();
		const sock1 = fixture.sockets[0]!;
		sock1.emitMessage({ event_type: "interaction.connected" });
		await connecting;

		bridge.pushVideoFrame({ data: "STATIC_FRAME_A" });
		sched.tick(10);
		expect(sentMessages(sock1).filter((m) => m.event_type === "input.video.append")).toHaveLength(
			1,
		);
		sched.tick(10);
		expect(sentMessages(sock1).filter((m) => m.event_type === "input.video.append")).toHaveLength(
			1,
		);
		bridge.pushVideoFrame({ data: "CHANGED_FRAME_B" });
		sched.tick(10);
		expect(sentMessages(sock1).filter((m) => m.event_type === "input.video.append")).toHaveLength(
			2,
		);

		let releaseTool!: () => void;
		bridge.setTurnHandlers({
			onClose: (event) => closes.push(event),
			onFunctionCall: async (call) => {
				await new Promise<void>((resolve) => {
					releaseTool = resolve;
				});
				return { isError: false, result: { echoed: call.callId } };
			},
		});
		sock1.emitMessage({
			arguments: {},
			call_id: "call-pending-reconnect",
			event_type: "function_call",
			name: "device_observe",
		});
		await flushMicrotasks();
		sock1.emitMessage({ event_type: "interaction.requires_reconnection" });
		await flushMicrotasks();
		sock1.emitClose(1000, "draining");
		releaseTool();
		await flushMicrotasks();
		expect(closes).toHaveLength(0);
		expect(fixture.openRequests).toHaveLength(2);
		expect(fixture.openRequests[1]?.interactionId).toBe("int-reconnect-1");

		const sock2 = fixture.sockets[1]!;
		expect(sentMessages(sock2)[0]).toEqual({
			event_type: "interaction.connect",
			id: "int-reconnect-1",
		});
		sock2.emitMessage({ event_type: "interaction.connected" });
		await flushMicrotasks();
		expect(bridge.connected).toBe(true);
		expect(closes).toHaveLength(0);
		expect(sentMessages(sock2)).toContainEqual({
			call_id: "call-pending-reconnect",
			event_type: "function_result",
			is_error: false,
			name: "device_observe",
			result: { echoed: "call-pending-reconnect" },
		});
		sched.tick(10);
		expect(sentMessages(sock2).filter((m) => m.event_type === "input.video.append")).toHaveLength(
			1,
		);
		sched.tick(10);
		expect(sentMessages(sock2).filter((m) => m.event_type === "input.video.append")).toHaveLength(
			1,
		);
		await bridge.detach();
	});

	test("fires terminal onClose when all same-interactionId reconnect attempts fail", async () => {
		const sched = createFakeScheduler();
		const closes: PluginLiveServerSocketCloseEvent[] = [];
		const fixture = makeBrokerFixture({
			onOpen: (attempt, req) => {
				if (attempt > 1) throw new Error("network down");
				return createFakeSocket(req);
			},
		});
		const bridge = new RealtimeWsBridge({
			broker: fixture.broker,
			interactionId: "int-reconnect-fail",
			maxReconnectAttempts: 2,
			modelId: GEMINI_LIVE_1_MODEL,
			onClose: (event) => closes.push(event),
			scheduler: sched.scheduler,
		});
		const connecting = bridge.connect();
		await flushMicrotasks();
		fixture.sockets[0]!.emitMessage({ event_type: "interaction.connected" });
		await connecting;
		fixture.sockets[0]!.emitMessage({ event_type: "interaction.requires_reconnection" });
		await flushMicrotasks();
		expect(fixture.openRequests).toHaveLength(3);
		expect(bridge.closed).toBe(true);
		expect(closes).toEqual([{ code: 1006, reason: "reconnect_failed" }]);
	});
});
