import { describe, expect, test } from "bun:test";
import { EventType } from "@tanstack/ai";
import {
	computeRunStepCount,
	type MessagePage,
	type MessageSummary,
	type RunRound,
	type RunSegmentSummary,
} from "@tsukaima/contracts";
import { runRoundsToProcessRounds } from "../process-rounds";
import { SessionTranscriptStore } from "../session-message-store";
import type { HarnessLiveTurn } from "../use-harness-session";
import { createTsukaimaConnection, type TsukaimaConnectionDeps } from "./tsukaima-connection";

function makeMessage(seq: number, overrides: Partial<MessageSummary> = {}): MessageSummary {
	return {
		contentText: `msg-${seq}`,
		deliveryMode: null,
		deliveryStatus: "sent",
		direction: seq % 2 === 1 ? "inbound" : "outbound",
		durableEntryId: null,
		id: `m-${seq}`,
		kind: "text",
		occurredAt: new Date(1_700_000_000_000 + seq * 1_000).toISOString(),
		parts: [{ text: `msg-${seq}`, type: "text" }],
		platformMessageId: null,
		replyToMessageId: null,
		runId: null,
		segmentIndex: null,
		senderDisplayName: seq % 2 === 1 ? "User" : "Tsukaima",
		senderExternalId: null,
		senderKind: seq % 2 === 1 ? "human" : "assistant",
		seq,
		triggerClassification: "direct",
		...overrides,
	};
}

describe("Delivered preamble filtering & collapsed/expanded step parity (T1.5)", () => {
	test("T1.5: runRoundsToProcessRounds filters delivered tool-preamble texts while keeping undelivered text", () => {
		const rounds: RunRound[] = [
			{
				intermediateText: "Let me check the device list first.",
				roundIndex: 0,
				stopReason: "toolUse",
				toolCalls: [
					{
						argumentsText: "{}",
						callId: "c1",
						isError: false,
						output: "ok",
						status: "done",
						toolName: "device_list",
					},
				],
			},
			{
				intermediateText: "Internal working note not sent as bubble.",
				roundIndex: 1,
				stopReason: "toolUse",
				toolCalls: [
					{
						argumentsText: '{"x":1}',
						callId: "c2",
						isError: false,
						output: "ok",
						status: "done",
						toolName: "device_tap",
					},
				],
			},
		];

		const delivered = new Set(["Let me check the device list first."]);
		const processRounds = runRoundsToProcessRounds(rounds, delivered);
		expect(processRounds[0]?.texts).toEqual([]);
		expect(processRounds[1]?.texts).toEqual(["Internal working note not sent as bubble."]);
		expect(
			computeRunStepCount(
				processRounds.map((r) => ({
					toolCalls: r.tools.map((t) => ({
						argumentsText: t.argumentsText,
						isError: t.isError,
						output: t.output,
						toolName: t.name,
					})),
				})),
			),
		).toBe(computeRunStepCount(rounds));
	});
});

describe("Monotonic history retention & liveRun -> finalMessage handoff (T3.1, T3.2)", () => {
	test("T3.1: 60 loaded history messages survive mid-stream refresh without losing seq < minSeq or oldestLoadedCursor", async () => {
		const store = new SessionTranscriptStore("sess-1");
		const token = store.currentToken();

		// Page 0 (newest 40: seq 21..60)
		const latestPage: MessagePage = {
			baseline: null,
			messages: Array.from({ length: 40 }, (_, i) => makeMessage(21 + i)),
			nextCursor: "cursor-seq-21",
			runSegments: [],
		};
		expect(store.applyLatestPage(token, latestPage)).toBe(true);
		expect(store.messageCount).toBe(40);
		expect(store.oldestLoadedCursor).toBe("cursor-seq-21");

		// Older page (seq 1..20)
		const olderPage: MessagePage = {
			baseline: null,
			messages: Array.from({ length: 20 }, (_, i) => makeMessage(1 + i)),
			nextCursor: "cursor-seq-1",
			runSegments: [],
		};
		expect(store.applyOlderPage(token, olderPage)).toBe(true);
		expect(store.messageCount).toBe(60);
		expect(store.oldestLoadedCursor).toBe("cursor-seq-1");

		// Mid-stream refresh returns ONLY newest 40 (seq 22..61) with nextCursor="cursor-seq-22"
		const refreshedPage: MessagePage = {
			baseline: null,
			messages: Array.from({ length: 40 }, (_, i) => makeMessage(22 + i)),
			nextCursor: "cursor-seq-22",
			runSegments: [],
		};
		expect(store.applyLatestPage(token, refreshedPage)).toBe(true);

		// All 61 messages (1..61) are retained and oldestLoadedCursor is preserved!
		expect(store.messageCount).toBe(61);
		expect(store.orderedMessages()[0]?.seq).toBe(1);
		expect(store.orderedMessages().at(-1)?.seq).toBe(61);
		expect(store.oldestLoadedCursor).toBe("cursor-seq-1");
	});

	test("T3.2: atomic liveRun -> finalMessage handoff (zero flicker) & stale response rejection on rapid session switch", async () => {
		// Part A: rapid sessionId switch rejects stale response via (sessionId, epoch)
		const store = new SessionTranscriptStore("sess-A");
		const staleTokenA = store.currentToken();
		const tokenB = store.reset("sess-B");
		expect(store.isCurrent(staleTokenA)).toBe(false);
		expect(store.isCurrent(tokenB)).toBe(true);
		expect(
			store.applyLatestPage(staleTokenA, {
				baseline: null,
				messages: [makeMessage(1, { contentText: "stale-from-A" })],
				nextCursor: null,
				runSegments: [],
			}),
		).toBe(false);
		expect(store.messageCount).toBe(0);

		// Part B: liveRun -> finalMessage handoff in createTsukaimaConnection
		let liveTurn: HarnessLiveTurn | undefined = {
			activities: [],
			connection: "open",
			parts: [{ text: "Hello streaming answer", type: "text" }],
			queuedTurns: 0,
			waitingInputs: [],
			startedAtMs: 10_000,
			status: "running",
			threadId: "sess-handoff",
		};
		let persistedMessages: MessageSummary[] = [makeMessage(1, { contentText: "hi" })];
		let persistedSegments: RunSegmentSummary[] = [];
		const turnListeners = new Set<() => void>();
		const transcriptListeners = new Set<
			(event: { reason: "after.reply" | "run.settled" }) => void
		>();

		const deps: TsukaimaConnectionDeps = {
			abort: async () => ({ cancelledPendingOutput: false, ok: true as const }),
			fetchMessages: async () => ({
				baseline: null,
				messages: persistedMessages,
				nextCursor: null,
				runSegments: persistedSegments,
			}),
			getHarnessLiveTurn: () => liveTurn,
			sendMessage: async () => makeMessage(1),
			subscribeHarnessLiveTurns: (listener) => {
				turnListeners.add(listener);
				return () => turnListeners.delete(listener);
			},
			subscribeSessionStream: (_sid, listener) => {
				transcriptListeners.add(listener as never);
				return () => transcriptListeners.delete(listener as never);
			},
		};

		const connection = createTsukaimaConnection("sess-handoff", deps);
		await connection.hydrate?.("sess-handoff");

		const abort = new AbortController();
		const stream = connection.subscribe(abort.signal);
		const chunks: Array<{ type: string; messages?: Array<{ id: string }> }> = [];

		const pump = (async () => {
			for await (const chunk of stream) {
				chunks.push(chunk as never);
				if (chunk.type === EventType.RUN_FINISHED) {
					abort.abort();
					break;
				}
			}
		})();

		// Allow initial subscription snapshot
		await new Promise((resolve) => setTimeout(resolve, 15));

		// Simulate run settling and finalMessage persisting atomically
		liveTurn = {
			activities: [],
			connection: "open",
			parts: [{ text: "Hello streaming answer", type: "text" }],
			queuedTurns: 0,
			waitingInputs: [],
			startedAtMs: 10_000,
			status: "idle",
			threadId: "sess-handoff",
		};
		persistedMessages = [
			makeMessage(1, { contentText: "hi" }),
			makeMessage(2, {
				contentText: "Hello streaming answer",
				direction: "outbound",
				runId: "run-1",
				senderKind: "assistant",
			}),
		];
		persistedSegments = [];
		for (const listener of turnListeners) listener();
		for (const listener of transcriptListeners) listener({ reason: "after.reply" });

		await pump;

		const snapshots = chunks.filter((c) => c.type === EventType.MESSAGES_SNAPSHOT);
		expect(snapshots.length).toBeGreaterThanOrEqual(2);
		// Every snapshot has >= 2 messages (user + live OR user + finalMessage) — zero blank flicker!
		for (const snap of snapshots) {
			expect(snap.messages?.length ?? 0).toBeGreaterThanOrEqual(2);
		}
		// Final snapshot has the persisted final message m-2 and no lingering live row
		const lastIds = snapshots.at(-1)?.messages?.map((m) => m.id) ?? [];
		expect(lastIds).toContain("m-2");
		expect(lastIds).not.toContain("live:sess-handoff");
	});
});
