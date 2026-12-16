import { describe, expect, test } from "bun:test";
import { EventType } from "@tanstack/ai";
import { computeRunStepCount } from "@tsukaima/contracts";
import {
	applyRunChunk,
	createRunTrackState,
	executeRunTool,
	freezeBeforeSteer,
	liveRunSnapshot,
} from "./run-track-state.ts";
import { ThreadEventBus } from "./thread-event-bus.ts";
import { ConversationSessionCache } from "./session-cache.ts";

describe("RunTrackState round partitioning & stepCount (T1.1, T1.2, T1.6)", () => {
	test("T1.1: 28 single-tool rounds produce stepCount=28 (not 406) with 1 tool per round", () => {
		const run = createRunTrackState({
			kind: "chat",
			model: { modelId: "test-model", providerId: "test-provider" },
			operationId: "op-28",
			runningRequest: "run 28 steps",
			startedAtMs: 1_000,
			submissionRequestId: "sub-28",
		});

		for (let i = 1; i <= 28; i += 1) {
			const callId = `call-${i}`;
			const ts = 1_000 + i * 100;
			applyRunChunk(run, { runId: "op-28", timestamp: ts, type: EventType.RUN_STARTED } as never);
			applyRunChunk(run, {
				timestamp: ts + 10,
				toolCallId: callId,
				toolCallName: `tool_${i}`,
				type: EventType.TOOL_CALL_START,
			} as never);
			applyRunChunk(run, {
				delta: JSON.stringify({ step: i }),
				timestamp: ts + 20,
				toolCallId: callId,
				type: EventType.TOOL_CALL_ARGS,
			} as never);
			applyRunChunk(run, {
				timestamp: ts + 30,
				toolCallId: callId,
				type: EventType.TOOL_CALL_END,
			} as never);
			executeRunTool(run, callId, `tool_${i}`);
			applyRunChunk(run, {
				content: `ok-${i}`,
				timestamp: ts + 40,
				toolCallId: callId,
				type: EventType.TOOL_CALL_RESULT,
			} as never);
			applyRunChunk(run, {
				finishReason: "tool_calls",
				runId: "op-28",
				timestamp: ts + 50,
				type: EventType.RUN_FINISHED,
			} as never);
		}

		const snap = liveRunSnapshot("conv-28", run);
		expect(snap.rounds).toHaveLength(28);
		expect(snap.tools).toHaveLength(1);
		expect(snap.tools[0]?.callId).toBe("call-28");
		expect(snap.stepCount).toBe(28);
		expect(computeRunStepCount(snap.rounds ?? [])).toBe(28);
		for (let i = 0; i < 28; i += 1) {
			expect(snap.rounds?.[i]?.toolCalls).toHaveLength(1);
			expect(snap.rounds?.[i]?.toolCalls[0]?.callId).toBe(`call-${i + 1}`);
		}
	});

	test("T1.2: multi-tool rounds (R1:3, R2:2, R3:text-only) yield computeRunStepCount === 5", () => {
		const run = createRunTrackState({
			kind: "chat",
			model: { modelId: "test-model", providerId: "test-provider" },
			operationId: "op-multi",
			runningRequest: "multi tool",
			startedAtMs: 2_000,
			submissionRequestId: "sub-multi",
		});

		const runToolRound = (toolIds: readonly string[], ts: number) => {
			applyRunChunk(run, {
				runId: "op-multi",
				timestamp: ts,
				type: EventType.RUN_STARTED,
			} as never);
			for (const id of toolIds) {
				applyRunChunk(run, {
					timestamp: ts + 5,
					toolCallId: id,
					toolCallName: `fn_${id}`,
					type: EventType.TOOL_CALL_START,
				} as never);
				applyRunChunk(run, {
					delta: "{}",
					timestamp: ts + 10,
					toolCallId: id,
					type: EventType.TOOL_CALL_ARGS,
				} as never);
				applyRunChunk(run, {
					timestamp: ts + 15,
					toolCallId: id,
					type: EventType.TOOL_CALL_END,
				} as never);
				applyRunChunk(run, {
					content: "done",
					timestamp: ts + 20,
					toolCallId: id,
					type: EventType.TOOL_CALL_RESULT,
				} as never);
			}
			applyRunChunk(run, {
				finishReason: "tool_calls",
				runId: "op-multi",
				timestamp: ts + 25,
				type: EventType.RUN_FINISHED,
			} as never);
		};

		runToolRound(["a1", "a2", "a3"], 2_100);
		runToolRound(["b1", "b2"], 2_200);
		// R3: text-only final answer
		applyRunChunk(run, {
			runId: "op-multi",
			timestamp: 2_300,
			type: EventType.RUN_STARTED,
		} as never);
		applyRunChunk(run, {
			delta: "Final answer text",
			timestamp: 2_310,
			type: EventType.TEXT_MESSAGE_CONTENT,
		} as never);
		applyRunChunk(run, {
			finishReason: "stop",
			runId: "op-multi",
			timestamp: 2_320,
			type: EventType.RUN_FINISHED,
		} as never);

		const snap = liveRunSnapshot("conv-multi", run);
		expect(snap.rounds).toHaveLength(3);
		expect(snap.stepCount).toBe(5);
		expect(computeRunStepCount(snap.rounds ?? [])).toBe(5);
		expect(snap.rounds?.[2]?.toolCalls).toHaveLength(0);
	});

	test("T1.6: freezeBeforeSteer cleanly splits 4 pre-steer + 6 post-steer tools with zero leakage", () => {
		const run = createRunTrackState({
			kind: "chat",
			model: { modelId: "test-model", providerId: "test-provider" },
			operationId: "op-steer",
			runningRequest: "steered task",
			startedAtMs: 3_000,
			submissionRequestId: "sub-steer",
		});

		const emitOneToolRound = (id: string, ts: number) => {
			applyRunChunk(run, {
				runId: "op-steer",
				timestamp: ts,
				type: EventType.RUN_STARTED,
			} as never);
			applyRunChunk(run, {
				timestamp: ts + 5,
				toolCallId: id,
				toolCallName: `tool_${id}`,
				type: EventType.TOOL_CALL_START,
			} as never);
			applyRunChunk(run, {
				timestamp: ts + 10,
				toolCallId: id,
				type: EventType.TOOL_CALL_END,
			} as never);
			applyRunChunk(run, {
				content: `res-${id}`,
				timestamp: ts + 15,
				toolCallId: id,
				type: EventType.TOOL_CALL_RESULT,
			} as never);
			applyRunChunk(run, {
				finishReason: "tool_calls",
				runId: "op-steer",
				timestamp: ts + 20,
				type: EventType.RUN_FINISHED,
			} as never);
		};

		for (let i = 1; i <= 4; i += 1) emitOneToolRound(`pre-${i}`, 3_000 + i * 50);
		const seg0Rounds = freezeBeforeSteer(run, 3_300);
		expect(seg0Rounds).toHaveLength(4);
		expect(computeRunStepCount(seg0Rounds)).toBe(4);

		for (let i = 1; i <= 6; i += 1) emitOneToolRound(`post-${i}`, 3_400 + i * 50);
		const seg1Snap = liveRunSnapshot("conv-steer", run);
		expect(seg1Snap.rounds).toHaveLength(6);
		expect(seg1Snap.stepCount).toBe(6);
		expect(computeRunStepCount(seg1Snap.rounds ?? [])).toBe(6);
		const seg1CallIds = (seg1Snap.rounds ?? []).flatMap((r) => r.toolCalls.map((t) => t.callId));
		expect(seg1CallIds.some((id) => id?.startsWith("pre-"))).toBe(false);
	});
});

describe("ThreadEventBus cold-session & LRU eviction delivery (T2.1)", () => {
	test("T2.1: synchronous subscribe before openSession & across maxOpenSessions=1 eviction drops zero events", async () => {
		const bus = new ThreadEventBus();
		const received: string[] = [];

		// Subscribe synchronously BEFORE thread-a session is even opened
		const unsubA = bus.subscribe("thread-a", (ev) => {
			received.push(`${ev.threadId}:${ev.operationId}`);
		});

		const listeners = new Map<
			string,
			Set<(live: { event: unknown; operationId: string }) => void>
		>();
		const emitFromSession = (threadId: string, operationId: string) => {
			for (const fn of listeners.get(threadId) ?? []) {
				fn({ event: { type: EventType.TEXT_MESSAGE_CONTENT }, operationId });
			}
		};

		const cache = new ConversationSessionCache({
			isActive: () => false,
			maxOpenSessions: 1,
			onEvict: (threadId) => {
				bus.detachSession(threadId);
				listeners.delete(threadId);
			},
		});

		const openFake = async (threadId: string) =>
			cache.open(
				threadId,
				async () => {
					const set = new Set<(live: { event: unknown; operationId: string }) => void>();
					listeners.set(threadId, set);
					bus.attachSession(threadId, (handler) => {
						set.add(handler);
						return () => set.delete(handler);
					});
					// Emit immediately during cold open — synchronous listener MUST receive it!
					emitFromSession(threadId, "cold-frame-1");
					return { close: async () => undefined } as never;
				},
				() => false,
			);

		await openFake("thread-a");
		expect(received).toEqual(["thread-a:cold-frame-1"]);

		// Trigger LRU eviction of thread-a by opening thread-b (with maxOpenSessions = 1)
		await openFake("thread-b");
		expect(cache.has("thread-a")).toBe(false);

		// Re-open thread-a: existing subscriber must seamlessly receive post-reopen events
		await openFake("thread-a");
		emitFromSession("thread-a", "reopened-frame-2");
		expect(received).toEqual([
			"thread-a:cold-frame-1",
			"thread-a:cold-frame-1",
			"thread-a:reopened-frame-2",
		]);

		unsubA();
		bus.clear();
	});
});
