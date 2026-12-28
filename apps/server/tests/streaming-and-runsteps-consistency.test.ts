import { describe, expect, test } from "bun:test";
import { computeRunStepCount, type RunRound } from "@tsukaima/contracts";
import { maybeCompressJsonResponse } from "../src/http/response-helpers.ts";
import { SessionConversationIndex } from "../src/lifecycle/session-id-index.ts";
import {
	normalizeAndDedupeRunRounds,
	parseRounds,
	toSegmentHeaderSummary,
} from "../src/services/conversation-runs-helpers.ts";
import { createLiveEventStream } from "../src/services/event-stream.ts";
import { HookBus } from "../src/services/hook-bus.ts";
import { PluginStatusStore } from "../src/services/plugin-status.ts";

function buildCorrupted406Rounds(withCallId: boolean): RunRound[] {
	const rounds: RunRound[] = [];
	for (let r = 0; r < 28; r += 1) {
		const toolCalls = [];
		for (let k = 0; k <= r; k += 1) {
			toolCalls.push({
				argumentsText: JSON.stringify({ step: k + 1 }),
				...(withCallId ? { callId: `call-${k + 1}` } : {}),
				isError: false,
				output: `out-${k + 1}`,
				status: "done" as const,
				toolName: `tool_${k + 1}`,
			});
		}
		rounds.push({ roundIndex: r, stopReason: "toolUse", toolCalls });
	}
	return rounds;
}

describe("Legacy 406-step self-healing & repeated tool preservation (T1.3, T1.4)", () => {
	test("T1.3: self-heals legacy 406-step triangular corrupted rounds_json (with & without callId)", () => {
		for (const withCallId of [true, false]) {
			const corrupted = buildCorrupted406Rounds(withCallId);
			// Verify raw corrupted input really has 28*29/2 = 406 tool calls
			expect(computeRunStepCount(corrupted)).toBe(406);

			const rawJson = JSON.stringify(corrupted);
			const healed = parseRounds(rawJson);
			expect(healed).toHaveLength(28);
			expect(computeRunStepCount(healed)).toBe(28);
			for (let r = 0; r < 28; r += 1) {
				expect(healed[r]?.toolCalls).toHaveLength(1);
				expect(healed[r]?.toolCalls[0]?.toolName).toBe(`tool_${r + 1}`);
			}

			const header = toSegmentHeaderSummary({
				durationMs: 12_000,
				endedAt: "2026-12-16T00:00:12.000Z",
				failureDetail: null,
				finalMessageId: "msg-final",
				id: "seg-406",
				roundsJson: rawJson,
				runId: "run-406",
				segmentIndex: 0,
				seq: 10,
				startedAt: "2026-12-16T00:00:00.000Z",
				status: "completed",
				triggerKind: "initial",
				triggerMessageId: "msg-user",
			});
			expect(header.roundCount).toBe(28);
			expect(header.stepCount).toBe(28);
			expect(header.rounds).toHaveLength(0);
			expect(header.roundsLoaded).toBe(false);
		}
	});

	test("T1.4: preserves legitimate identical device_list({}) calls across adjacent rounds", () => {
		const withCallId: RunRound[] = [
			{
				roundIndex: 0,
				stopReason: "toolUse",
				toolCalls: [
					{
						argumentsText: "{}",
						callId: "c-1",
						isError: false,
						output: "devices:[a]",
						status: "done",
						toolName: "device_list",
					},
				],
			},
			{
				roundIndex: 1,
				stopReason: "toolUse",
				toolCalls: [
					{
						argumentsText: "{}",
						callId: "c-2",
						isError: false,
						output: "devices:[a]",
						status: "done",
						toolName: "device_list",
					},
				],
			},
		];
		const withoutCallId: RunRound[] = withCallId.map((round) => ({
			...round,
			toolCalls: round.toolCalls.map(({ callId: _omit, ...rest }) => rest),
		}));

		expect(computeRunStepCount(normalizeAndDedupeRunRounds(withCallId))).toBe(2);
		expect(computeRunStepCount(normalizeAndDedupeRunRounds(withoutCallId))).toBe(2);
	});
});

describe("Streaming compression guard, Hydrate-on-Connect, and Hot Index (T2.2, T2.3, T2.4)", () => {
	test("T2.2: createLiveEventStream hydrates active in-memory run immediately (< 50ms)", async () => {
		const controller = new AbortController();
		const fakeLifecycle = {
			conversationHost: {
				listActiveRunSnapshots: () => [
					{
						attempt: 1,
						conversationId: "durable-99",
						draftTools: [],
						failure: undefined,
						generationIndex: 1,
						generationStartedAtMs: 1_000,
						model: { modelId: "gpt-test", providerId: "openai" },
						partialText: "streaming partial...",
						partialThinking: undefined,
						retry: undefined,
						rounds: [
							{
								roundIndex: 0,
								stopReason: "toolUse" as const,
								toolCalls: [
									{
										argumentsText: "{}",
										callId: "c-live",
										isError: false,
										output: "",
										status: "running" as const,
										toolName: "search",
									},
								],
							},
						],
						runId: "run-live-1",
						settled: false,
						startedAtMs: 1_000,
						stepCount: 1,
						tools: [
							{
								argumentsText: "{}",
								callId: "c-live",
								output: undefined,
								status: "running" as const,
								toolName: "search",
							},
						],
						turns: 1,
					},
				],
			},
			hooks: new HookBus({
				child: () => ({ debug() {}, error() {}, info() {}, trace() {}, warn() {} }),
			} as never),
			pluginStatuses: new PluginStatusStore(),
			processedMessageCount: 5,
			sessionIdForDurableConversation: (id: string) =>
				id === "durable-99" ? "session-ui-99" : undefined,
			state: { stage: "ready", startedAtMs: 100, state: "ready" as const },
		};

		const started = performance.now();
		const response = createLiveEventStream(
			fakeLifecycle as never,
			new Request("http://localhost/events/stream", { signal: controller.signal }),
			{ heartbeatMs: 60_000 },
		);
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		while (!buffer.includes("event: run.state")) {
			const chunk = await reader.read();
			if (chunk.done) break;
			buffer += decoder.decode(chunk.value, { stream: true });
		}
		const elapsedMs = performance.now() - started;
		controller.abort();

		expect(elapsedMs).toBeLessThan(50);
		expect(buffer).toContain("event: run.state");
		expect(buffer).toContain('"sessionId":"session-ui-99"');
		expect(buffer).toContain('"stepCount":1');
	});

	test("T2.3: maybeCompressJsonResponse passes open streams through without buffering (< 50ms)", async () => {
		const encoder = new TextEncoder();
		let keepOpenController: ReadableStreamDefaultController<Uint8Array> | undefined;
		const openStream = new ReadableStream<Uint8Array>({
			start(ctrl) {
				keepOpenController = ctrl;
				ctrl.enqueue(encoder.encode('{"event":"first-frame"}\n'));
			},
		});

		const request = new Request("http://localhost/rpc/admin/events/stream", {
			headers: { "accept-encoding": "br, gzip" },
			method: "POST",
		});
		const response = new Response(openStream, {
			headers: { "content-type": "application/x-ndjson" },
		});

		const started = performance.now();
		const out = await maybeCompressJsonResponse(request, response);
		const reader = out.body!.getReader();
		const first = await reader.read();
		const elapsedMs = performance.now() - started;
		keepOpenController?.close();

		expect(elapsedMs).toBeLessThan(50);
		expect(out.headers.get("content-encoding")).toBeNull();
		expect(out.headers.get("cache-control")).toBe("no-cache, no-transform");
		expect(out.headers.get("x-accel-buffering")).toBe("no");
		expect(new TextDecoder().decode(first.value)).toContain("first-frame");
	});

	test("T2.4: SessionConversationIndex routes durableConversationId !== sessionId bidirectionally", () => {
		const index = new SessionConversationIndex();
		index.bind("sess-alpha", "42");
		expect(index.sessionIdFor("42")).toBe("sess-alpha");
		expect(index.durableIdFor("sess-alpha")).toBe("42");

		// Re-binding updates both directions cleanly
		index.bind("sess-alpha", "43");
		expect(index.sessionIdFor("42")).toBeUndefined();
		expect(index.sessionIdFor("43")).toBe("sess-alpha");
		expect(index.durableIdFor("sess-alpha")).toBe("43");

		index.deleteBySessionId("sess-alpha");
		expect(index.sessionIdFor("43")).toBeUndefined();
		expect(index.durableIdFor("sess-alpha")).toBeUndefined();
	});

	test("SegmentRoundAccumulator strips prior closed-segment tool calls after outbound split", async () => {
		const { SegmentRoundAccumulator } =
			await import("../src/services/conversation-runs-helpers.ts");
		const { recordCommittedSegmentRounds } =
			await import("../src/services/conversation-runs-reconcile.ts");
		const seg0Rounds: RunRound[] = [
			{
				roundIndex: 0,
				stopReason: "toolUse",
				thinking: "working on video",
				toolCalls: [
					{
						argumentsText: '{"id":1}',
						callId: "call-1",
						isError: false,
						output: "ok",
						status: "done",
						toolName: "edit_video",
					},
					{
						argumentsText: '{"file":"out.mp4"}',
						callId: "call-2",
						isError: false,
						output: "sent",
						status: "done",
						toolName: "send_video",
					},
				],
			},
		];
		const excluded = { callIds: new Set<string>(), zeroToolSignatures: [] as string[] };
		recordCommittedSegmentRounds(excluded, seg0Rounds);

		const seg1Accumulator = new SegmentRoundAccumulator("run-1", "seg-1", {
			durableRunKey: "op-1",
			excluded,
		});
		const postSplitRounds = seg1Accumulator.observe({
			attempt: 1,
			conversationId: "conv-1",
			draftTools: [],
			failure: undefined,
			generationIndex: 2,
			generationStartedAtMs: 2_000,
			model: undefined,
			partialText: "Video is ready!",
			partialThinking: "summarizing",
			retry: undefined,
			rounds: [
				...seg0Rounds,
				{
					roundIndex: 1,
					stopReason: "toolUse",
					thinking: "checking status",
					toolCalls: [
						{
							argumentsText: "{}",
							callId: "call-3",
							isError: false,
							output: "verified",
							status: "done",
							toolName: "verify_send",
						},
					],
				},
			],
			runId: "op-1",
			settled: false,
			startedAtMs: 1_000,
			stepCount: 3,
			tools: [],
			turns: 2,
		});

		expect(postSplitRounds).toHaveLength(1);
		expect(computeRunStepCount(postSplitRounds)).toBe(1);
		expect(postSplitRounds[0]?.toolCalls.map((tool) => tool.callId)).toEqual(["call-3"]);
	});

	test("createLiveEventStream forwards live run.state start and settlement transitions without delta spam", async () => {
		const controller = new AbortController();
		const hooks = new HookBus({
			child: () => ({ debug() {}, error() {}, info() {}, trace() {}, warn() {} }),
		} as never);
		const fakeLifecycle = {
			conversationHost: { listActiveRunSnapshots: () => [] },
			hooks,
			pluginStatuses: new PluginStatusStore(),
			processedMessageCount: 0,
			sessionIdForDurableConversation: (id: string) =>
				id === "durable-7" ? "session-ui-7" : undefined,
			state: { stage: "ready", startedAtMs: 100, state: "ready" as const },
		};
		const response = createLiveEventStream(
			fakeLifecycle as never,
			new Request("http://localhost/events/stream", { signal: controller.signal }),
			{ heartbeatMs: 60_000 },
		);
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = "";

		const readUntil = async (needle: string) => {
			while (!buffer.includes(needle)) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
			}
		};

		await readUntil("event: snapshot");
		const baseSnapshot = {
			attempt: 1,
			conversationId: "durable-7",
			draftTools: [],
			failure: undefined,
			generationIndex: 1,
			generationStartedAtMs: 1_000,
			model: undefined,
			partialText: "a",
			partialThinking: undefined,
			retry: undefined,
			rounds: [],
			runId: "op-live-7",
			settled: false,
			startedAtMs: 1_000,
			stepCount: 0,
			tools: [],
			turns: 1,
		};
		hooks.emitDetached("agent.activity", baseSnapshot);
		// Second delta for the same active run must NOT emit a duplicate run.state frame.
		hooks.emitDetached("agent.activity", { ...baseSnapshot, partialText: "ab" });
		// Settlement transition emits a settled run.state frame.
		hooks.emitDetached("agent.activity", { ...baseSnapshot, settled: true });

		await readUntil('"settled":true');
		controller.abort();

		const runStateMatches = buffer.match(/event: run\.state/gu) ?? [];
		expect(runStateMatches).toHaveLength(2);
		expect(buffer).toContain('"sessionId":"session-ui-7"');
		expect(buffer).toContain('"settled":false');
		expect(buffer).toContain('"settled":true');
	});
});
