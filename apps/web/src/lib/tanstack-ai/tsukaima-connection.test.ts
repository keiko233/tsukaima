import { describe, expect, test } from "bun:test";
import type { StreamChunk } from "@tanstack/ai/client";
import { ChatClient } from "@tanstack/ai-client";
import type { MessagePage, MessageSummary } from "@tsukaima/contracts";
import type { HarnessLiveTurn } from "../use-harness-session";
import {
	createTsukaimaConnection,
	type TsukaimaConnectionDeps,
	type TsukaimaSendInput,
} from "./tsukaima-connection";
import {
	publishSessionStreamEvent,
	subscribeSessionStream,
	type SessionStreamEvent,
} from "./session-stream-bus";

function message(id: string, seq: number, overrides: Partial<MessageSummary> = {}): MessageSummary {
	return {
		contentText: id,
		direction: "inbound",
		deliveryMode: null,
		deliveryStatus: "sent",
		durableEntryId: null,
		id,
		kind: "webui",
		occurredAt: `2026-01-01T00:00:0${Math.min(seq, 9)}.000Z`,
		parts: [{ text: id, type: "text" }],
		platformMessageId: null,
		replyToMessageId: null,
		runId: null,
		segmentIndex: null,
		seq,
		senderDisplayName: "Tester",
		senderExternalId: "tester",
		senderKind: "human",
		triggerClassification: "direct",
		...overrides,
	};
}

function page(overrides: Partial<MessagePage> = {}): MessagePage {
	return {
		messages: [message("m1", 1)],
		nextCursor: null,
		runSegments: [],
		...overrides,
	};
}

function turn(overrides: Partial<HarnessLiveTurn> = {}): HarnessLiveTurn {
	return {
		activities: [],
		connection: "open",
		parts: [],
		queuedTurns: 0,
		startedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
		status: "running",
		threadId: "thread-1",
		waitingInputs: [],
		...overrides,
	};
}

interface Harness {
	readonly connection: ReturnType<typeof createTsukaimaConnection>;
	readonly sent: TsukaimaSendInput[];
	readonly aborted: string[];
	readonly fetched: Array<{ sessionId: string; cursor?: string; limit?: number }>;
	readonly turns: Map<string, HarnessLiveTurn>;
	/** Resolves once the subscription has registered its transcript listener. */
	readonly subscribed: Promise<void>;
	emitTurn: (sessionId: string, next: HarnessLiveTurn | undefined) => void;
	emitTranscript: (sessionId: string, reason: SessionStreamEvent["reason"]) => void;
	setPage: (next: MessagePage) => void;
}

function harness(overrides: Partial<TsukaimaConnectionDeps> = {}): Harness {
	const sent: TsukaimaSendInput[] = [];
	const aborted: string[] = [];
	const fetched: Array<{ sessionId: string; cursor?: string; limit?: number }> = [];
	const turns = new Map<string, HarnessLiveTurn>();
	const turnListeners = new Set<() => void>();
	const streamListeners = new Map<string, Set<(event: SessionStreamEvent) => void>>();
	let markSubscribed: (() => void) | undefined;
	const subscribed = new Promise<void>((resolve) => {
		markSubscribed = resolve;
	});
	let current = page();
	const deps: TsukaimaConnectionDeps = {
		abort: async (input) => {
			aborted.push(input.sessionId);
			return { cancelledPendingOutput: true, ok: true };
		},
		fetchMessages: async (input) => {
			fetched.push(input);
			return current;
		},
		getHarnessLiveTurn: (sessionId) => turns.get(sessionId),
		sendMessage: async (input) => {
			sent.push(input);
			return message("sent-1", 9, { senderKind: "system", direction: "outbound" });
		},
		subscribeHarnessLiveTurns: (listener) => {
			turnListeners.add(listener);
			return () => turnListeners.delete(listener);
		},
		subscribeSessionStream: (sessionId, listener) => {
			let listeners = streamListeners.get(sessionId);
			if (listeners === undefined) {
				listeners = new Set();
				streamListeners.set(sessionId, listeners);
			}
			listeners.add(listener);
			markSubscribed?.();
			return () => listeners?.delete(listener);
		},
		...overrides,
	};
	return {
		aborted,
		connection: createTsukaimaConnection("session-1", deps),
		emitTranscript: (sessionId, reason) => {
			for (const listener of streamListeners.get(sessionId) ?? []) {
				listener({ reason, type: "transcript" });
			}
		},
		emitTurn: (sessionId, next) => {
			if (next === undefined) turns.delete(sessionId);
			else turns.set(sessionId, next);
			for (const listener of turnListeners) listener();
		},
		fetched,
		sent,
		setPage: (next) => {
			current = next;
		},
		subscribed,
		turns,
	};
}

async function nextChunk(
	iterator: AsyncIterator<StreamChunk>,
	timeoutMs = 1_000,
): Promise<StreamChunk> {
	const result = await Promise.race([
		iterator.next(),
		new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error("timed out waiting for chunk")), timeoutMs),
		),
	]);
	if (result.done === true) throw new Error("stream ended");
	return result.value;
}

async function untilType(
	iterator: AsyncIterator<StreamChunk>,
	type: string,
): Promise<StreamChunk[]> {
	const chunks: StreamChunk[] = [];
	for (;;) {
		const chunk = await nextChunk(iterator);
		chunks.push(chunk);
		if (chunk.type === type) return chunks;
	}
}

describe("hydrate", () => {
	test("maps the newest page and reports an untruncated page", async () => {
		const testHarness = harness();
		const result = await testHarness.connection.hydrate?.("session-1");
		expect(result?.messages.map((item) => item.id)).toEqual(["m1"]);
		expect(result?.interrupts).toBeNull();
		expect(result?.activeRun).toBeNull();
		expect(result?.page).toEqual({ truncated: false });
		expect(testHarness.fetched).toEqual([{ limit: 40, sessionId: "session-1" }]);
	});

	test("passes the reverse cursor and reports a truncated page", async () => {
		const testHarness = harness();
		testHarness.setPage(page({ nextCursor: "cursor-older" }));
		const result = await testHarness.connection.hydrate?.("session-1", { before: "cursor-newer" });
		expect(testHarness.fetched[0]).toEqual({
			cursor: "cursor-newer",
			limit: 40,
			sessionId: "session-1",
		});
		expect(result?.page).toEqual({ cursor: "cursor-older", truncated: true });
	});

	test("reports an active turn cursor and overlays its live partial", async () => {
		const testHarness = harness();
		testHarness.turns.set(
			"session-1",
			turn({ parts: [{ text: "streaming", type: "text" }], threadId: "thread-1" }),
		);
		const result = await testHarness.connection.hydrate?.("session-1");
		expect(result?.activeRun).toEqual({
			runId: `harness:thread-1:${Date.parse("2026-01-01T00:00:00.000Z")}`,
		});
		expect(result?.messages.at(-1)?.id).toBe("live:thread-1");
	});

	test("omits an idle or errored turn from the active cursor", async () => {
		const testHarness = harness();
		testHarness.turns.set("session-1", turn({ status: "idle" }));
		const idle = await testHarness.connection.hydrate?.("session-1");
		expect(idle?.activeRun).toBeNull();
		testHarness.turns.set("session-1", turn({ error: "boom" }));
		const failed = await testHarness.connection.hydrate?.("session-1");
		expect(failed?.activeRun).toBeNull();
	});

	test("does not overlay the live turn on an older page", async () => {
		const testHarness = harness();
		testHarness.turns.set("session-1", turn({ parts: [{ text: "streaming", type: "text" }] }));
		const result = await testHarness.connection.hydrate?.("session-1", { before: "cursor" });
		expect(result?.messages.map((item) => item.id)).toEqual(["m1"]);
	});
});

describe("send", () => {
	test("extracts the latest user text and forwards mode, references, and onSent", async () => {
		const testHarness = harness();
		const onSent = (value: MessageSummary) => {
			sentResult = value;
		};
		let sentResult: MessageSummary | undefined;
		await testHarness.connection.send(
			[
				{ id: "u1", parts: [{ content: "old", type: "text" }], role: "user" },
				{
					id: "a1",
					parts: [{ content: "answer", type: "text" }],
					role: "assistant",
				},
				{ id: "u2", parts: [{ content: "steer this", type: "text" }], role: "user" },
			],
			{
				mode: "steer",
				onSent,
				references: [{ messageId: "m1", sessionId: "session-1" }],
			},
			undefined,
			{ runId: "run-1", threadId: "session-1" },
		);
		expect(testHarness.sent).toEqual([
			{
				mode: "steer",
				references: [{ messageId: "m1", sessionId: "session-1" }],
				sessionId: "session-1",
				target: "tsukaima",
				text: "steer this",
			},
		]);
		expect(sentResult?.id).toBe("sent-1");
	});

	test("drops empty and invalid optional fields", async () => {
		const testHarness = harness();
		await testHarness.connection.send(
			[{ id: "u1", parts: [{ content: "hello", type: "text" }], role: "user" }],
			{ mode: "nope", references: [{ sessionId: "" }] },
			undefined,
			{ runId: "run-1", threadId: "session-1" },
		);
		expect(testHarness.sent[0]).toEqual({
			sessionId: "session-1",
			target: "tsukaima",
			text: "hello",
		});
	});

	test("does nothing without a user text", async () => {
		const testHarness = harness();
		await testHarness.connection.send(
			[{ id: "a1", parts: [{ content: "answer", type: "text" }], role: "assistant" }],
			undefined,
			undefined,
			{ runId: "run-1", threadId: "session-1" },
		);
		expect(testHarness.sent).toHaveLength(0);
	});
});

describe("cancelRun", () => {
	test("aborts the run's thread", async () => {
		const testHarness = harness();
		await testHarness.connection.cancelRun?.({ runId: "run-1", threadId: "session-1" });
		expect(testHarness.aborted).toEqual(["session-1"]);
	});
});

describe("subscribe", () => {
	// `useChat` awaits a terminal chunk after `send` resolves. If the adapter only emits snapshots,
	// `sendMessage` hangs forever; this exercises the real client rather than the chunk list.
	test("unblocks ChatClient.sendMessage when the turn settles", async () => {
		const testHarness = harness();
		const client = new ChatClient({
			connection: testHarness.connection,
			persistence: false,
			threadId: "session-1",
		});
		const pending = client.sendMessage("hello");
		await testHarness.subscribed;
		testHarness.emitTurn("session-1", turn({ parts: [{ text: "hi", type: "text" }] }));
		await Bun.sleep(20);
		testHarness.setPage(page({ messages: [message("m1", 1), message("a1", 2)] }));
		testHarness.emitTurn("session-1", turn({ status: "idle", parts: [] }));
		testHarness.emitTranscript("session-1", "run.settled");
		const outcome = await Promise.race([
			pending.then(() => "settled"),
			Bun.sleep(1_500).then(() => "timeout"),
		]);
		expect(outcome).toBe("settled");
		client.dispose();
	});

	// A snapshot resets the processor's stream state. Rebinding with RUN_STARTED/TEXT_MESSAGE_START
	// and replaying the snapshot's partial text must replace the text part, not append it.
	test("rebinds after a transcript snapshot without duplicating text", async () => {
		const testHarness = harness();
		const client = new ChatClient({
			connection: testHarness.connection,
			persistence: false,
			threadId: "session-1",
		});
		const pending = client.sendMessage("hello");
		await testHarness.subscribed;
		testHarness.emitTurn("session-1", turn({ parts: [{ text: "hel", type: "text" }] }));
		await Bun.sleep(20);
		testHarness.setPage(page({ messages: [message("m1", 1)] }));
		testHarness.emitTranscript("session-1", "message.received");
		await Bun.sleep(20);
		testHarness.emitTurn("session-1", turn({ parts: [{ text: "hello", type: "text" }] }));
		await Bun.sleep(20);
		const live = client.getMessages().find((item) => item.id === "live:thread-1");
		const text = (live?.parts ?? [])
			.filter((part) => part.type === "text")
			.map((part) => (part.type === "text" ? part.content : ""));
		expect(text).toEqual(["hello"]);
		testHarness.setPage(page({ messages: [message("m1", 1), message("a1", 2)] }));
		testHarness.emitTurn("session-1", turn({ status: "idle", parts: [] }));
		testHarness.emitTranscript("session-1", "run.settled");
		const outcome = await Promise.race([
			pending.then(() => "settled"),
			Bun.sleep(1_500).then(() => "timeout"),
		]);
		expect(outcome).toBe("settled");
		client.dispose();
	});

	test("translates a live turn into snapshot and phase chunks, then finishes it", async () => {
		const testHarness = harness();
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		const firstPromise = untilType(iterator, "ACTIVITY_SNAPSHOT");
		await testHarness.subscribed;
		testHarness.emitTurn("session-1", turn({ parts: [{ text: "pondering", type: "reasoning" }] }));
		const first = await firstPromise;
		expect(first.map((chunk) => String(chunk.type))).toEqual([
			"RUN_STARTED",
			"MESSAGES_SNAPSHOT",
			"ACTIVITY_SNAPSHOT",
		]);

		const secondPromise = untilType(iterator, "ACTIVITY_SNAPSHOT");
		testHarness.emitTurn(
			"session-1",
			turn({
				parts: [
					{ text: "pondering", type: "reasoning" },
					{
						args: { q: "x" },
						argsText: '{"q":"x"}',
						id: "call-1",
						name: "search",
						result: "found",
						status: "done",
						type: "tool-call",
					},
					{ text: "hello", type: "text" },
				],
			}),
		);
		const rest = await secondPromise;
		const snapshot = rest.find((chunk) => chunk.type === "MESSAGES_SNAPSHOT") as Extract<
			StreamChunk,
			{ type: "MESSAGES_SNAPSHOT" }
		>;
		expect((snapshot.messages[0] as unknown as { parts?: unknown[] } | undefined)?.parts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ content: "pondering", type: "thinking" }),
				expect.objectContaining({ id: "call-1", name: "search", type: "tool-call" }),
				expect.objectContaining({ content: "hello", type: "text" }),
			]),
		);

		testHarness.emitTurn("session-1", turn({ status: "idle", parts: [] }));
		testHarness.emitTranscript("session-1", "run.settled");
		const terminal = await untilType(iterator, "RUN_FINISHED");
		expect(terminal.at(-1)).toMatchObject({
			runId: `harness:thread-1:${Date.parse("2026-01-01T00:00:00.000Z")}`,
			type: "RUN_FINISHED",
		});
		controller.abort();
		await iterator.return?.();
	});

	test("emits RUN_ERROR for a failed turn", async () => {
		const testHarness = harness();
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		const startPromise = untilType(iterator, "MESSAGES_SNAPSHOT");
		await testHarness.subscribed;
		testHarness.emitTurn("session-1", turn({ parts: [{ text: "half", type: "text" }] }));
		await startPromise;
		testHarness.emitTurn(
			"session-1",
			turn({ error: "model exploded", parts: [{ text: "half", type: "text" }] }),
		);
		const chunks = await untilType(iterator, "RUN_ERROR");
		expect(chunks.at(-1)).toMatchObject({ message: "model exploded", type: "RUN_ERROR" });
		controller.abort();
		await iterator.return?.();
	});

	test("emits a transcript snapshot for an external message", async () => {
		const testHarness = harness();
		testHarness.setPage(page({ messages: [message("m1", 1), message("m2", 2)] }));
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		const pending = iterator.next();
		await testHarness.subscribed;
		testHarness.emitTranscript("session-1", "message.received");
		const first = await pending;
		expect(first.done).toBe(false);
		const snapshot = first.value as Extract<StreamChunk, { type: "MESSAGES_SNAPSHOT" }>;
		expect(String(snapshot.type)).toBe("MESSAGES_SNAPSHOT");
		expect(snapshot.messages.map((item: { id: string }) => item.id)).toEqual(["m1", "m2"]);
		controller.abort();
		await iterator.return?.();
	});

	test("keeps the live assistant row in an external transcript snapshot", async () => {
		const testHarness = harness();
		testHarness.setPage(page({ messages: [message("m1", 1)] }));
		testHarness.turns.set("session-1", turn({ parts: [{ text: "typing", type: "text" }] }));
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		testHarness.emitTranscript("session-1", "message.received");
		const chunks = await untilType(iterator, "MESSAGES_SNAPSHOT");
		const snapshot = chunks.at(-1) as Extract<StreamChunk, { type: "MESSAGES_SNAPSHOT" }>;
		expect(snapshot.messages.map((item: { id: string }) => item.id)).toEqual([
			"m1",
			"live:thread-1",
		]);
		controller.abort();
		await iterator.return?.();
	});

	test("resolves a send with no observed live turn on a settled transcript event", async () => {
		const testHarness = harness();
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		const pending = iterator.next();
		await testHarness.subscribed;
		await testHarness.connection.send(
			[{ id: "u1", parts: [{ content: "hello", type: "text" }], role: "user" }],
			undefined,
			undefined,
			{ runId: "run-1", threadId: "session-1" },
		);
		testHarness.emitTranscript("session-1", "run.settled");
		const first = await pending;
		expect(first.done).toBe(false);
		expect(first.value).toMatchObject({ type: "MESSAGES_SNAPSHOT" });
		const terminal = await untilType(iterator, "RUN_FINISHED");
		expect(terminal.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
		controller.abort();
		await iterator.return?.();
	});

	test("stops yielding when the abort signal fires", async () => {
		const testHarness = harness();
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		const pending = iterator.next();
		controller.abort();
		const result = await pending;
		expect(result.done).toBe(true);
	});

	test("closes a prior projection before starting a new run so sessionGenerating never leaks", async () => {
		const testHarness = harness();
		const client = new ChatClient({
			connection: testHarness.connection,
			persistence: false,
			threadId: "session-1",
		});
		client.subscribe();
		await testHarness.subscribed;
		testHarness.emitTurn(
			"session-1",
			turn({
				parts: [{ text: "first", type: "text" }],
				startedAtMs: 1_000,
			}),
		);
		await Bun.sleep(20);
		expect(client.getSnapshot().sessionGenerating).toBe(true);

		// Second run starts directly with a different startedAtMs before run 1 finished.
		testHarness.emitTurn(
			"session-1",
			turn({
				parts: [{ text: "second", type: "text" }],
				startedAtMs: 2_000,
			}),
		);
		await Bun.sleep(20);
		expect(client.getSnapshot().sessionGenerating).toBe(true);

		// Clearing the live turn removes the live row and settles sessionGenerating cleanly.
		testHarness.emitTurn("session-1", undefined);
		await Bun.sleep(20);
		expect(client.getSnapshot().sessionGenerating).toBe(false);
		expect(client.getMessages().some((item) => item.id === "live:thread-1")).toBe(false);
		client.dispose();
	});

	test("ignores a transient undefined clear when a new live turn replaces it synchronously", async () => {
		const testHarness = harness();
		const controller = new AbortController();
		const iterator = testHarness.connection.subscribe(controller.signal)[Symbol.asyncIterator]();
		const firstPromise = untilType(iterator, "MESSAGES_SNAPSHOT");
		await testHarness.subscribed;
		testHarness.emitTurn(
			"session-1",
			turn({ parts: [{ text: "step 1", type: "reasoning" }], startedAtMs: 1_000 }),
		);
		await firstPromise;
		const fetchesBefore = testHarness.fetched.length;

		// Simulate effect cleanup clearing the store right before the updated live turn is published.
		testHarness.emitTurn("session-1", undefined);
		testHarness.emitTurn(
			"session-1",
			turn({
				parts: [
					{ text: "step 1", type: "reasoning" },
					{ text: "step 2", type: "reasoning" },
				],
				startedAtMs: 1_000,
			}),
		);
		const updatePromise = untilType(iterator, "MESSAGES_SNAPSHOT");
		const chunks = await updatePromise;
		expect(chunks.some((chunk) => chunk.type === "RUN_FINISHED")).toBe(false);
		expect(chunks.some((chunk) => chunk.type === "RUN_STARTED")).toBe(false);
		expect(testHarness.fetched.length).toBe(fetchesBefore);
		const snapshot = chunks.at(-1) as Extract<StreamChunk, { type: "MESSAGES_SNAPSHOT" }>;
		expect(snapshot.messages.at(-1)?.id).toBe("live:thread-1");
		controller.abort();
		await iterator.return?.();
	});
});

describe("session stream bus", () => {
	test("delivers transcript events only to the matching session", () => {
		const seen: string[] = [];
		const unsubscribeA = subscribeForTest("session-a", (event) => seen.push(`a:${event.reason}`));
		const unsubscribeB = subscribeForTest("session-b", (event) => seen.push(`b:${event.reason}`));
		publishSessionStreamEvent("session-a", "after.reply");
		publishSessionStreamEvent("session-b", "run.settled");
		unsubscribeA();
		unsubscribeB();
		expect(seen).toEqual(["a:after.reply", "b:run.settled"]);
	});
});

function subscribeForTest(
	sessionId: string,
	listener: (event: SessionStreamEvent) => void,
): () => void {
	return subscribeSessionStream(sessionId, listener);
}
