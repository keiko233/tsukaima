import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chat, type ModelMessage, type TextOptions } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { COMPACTION_RECORD_TYPE, type CompactionInfo } from "@tanstack/ai-compaction";
import { createHarnessHost, defineHarness, logIdOf } from "@tanstack/ai-harness";
import type { ConversationCompactionPolicy } from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import { TSUKAIMA_CHAT_HARNESS_NAME } from "../harness/index.ts";
import { createDrizzleHarnessPersistence, createDrizzleLogStore } from "../persistence/index.ts";
import {
	createChatCompactionMiddleware,
	createChatCompactionSummarizer,
	estimateChatMessageTokens,
	formatCompactionMessagesTranscript,
	resolveCompactionBackground,
	resolveCompactionMaxTokens,
} from "./index.ts";

const CHAT_COMPACTION_PROMPT =
	"Summarize the earlier part of this chat in short plain paragraphs. Never use coding headers.";

const tempDirs: string[] = [];
const openDbs: TsukaimaDatabase[] = [];

afterEach(async () => {
	for (const db of openDbs.splice(0)) db.$client.close();
	await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })));
});

function makePolicy(
	overrides: Partial<ConversationCompactionPolicy> = {},
): ConversationCompactionPolicy {
	return {
		backgroundTokens: 0,
		enabled: true,
		keepRecentTokens: 40,
		reserveTokens: 1_000,
		triggerTokens: 120,
		...overrides,
	};
}

function makeMessages(count: number, bodySize = 120): ModelMessage[] {
	const messages: ModelMessage[] = [];
	for (let index = 0; index < count; index += 1) {
		messages.push({
			content: `[10:0${index % 10}] UserA: synthetic turn ${index} ${"x".repeat(bodySize)}`,
			role: index % 2 === 0 ? "user" : "assistant",
		});
	}
	return messages;
}

describe("chat compaction policy resolution", () => {
	test("computes maxTokens from triggerTokens or contextWindow - reserveTokens", () => {
		expect(resolveCompactionMaxTokens(makePolicy({ triggerTokens: 5_000 }), 100_000)).toBe(5_000);
		expect(
			resolveCompactionMaxTokens(makePolicy({ reserveTokens: 16_000, triggerTokens: 0 }), 64_000),
		).toBe(48_000);
		const dynamic = resolveCompactionMaxTokens(
			makePolicy({ reserveTokens: 10_000, triggerTokens: 0 }),
			({ model }) => (model === "big" ? 128_000 : 32_000),
		);
		expect(typeof dynamic).toBe("function");
		if (typeof dynamic === "function") {
			expect(dynamic({ model: "big" })).toBe(118_000);
			expect(dynamic({ model: "small" })).toBe(22_000);
		}
	});

	test("computes background threshold only when enabled and strictly below maxTokens", () => {
		expect(
			resolveCompactionBackground(
				makePolicy({ backgroundTokens: 1_000, enabled: true, triggerTokens: 5_000 }),
				5_000,
			),
		).toEqual({ atTokens: 4_000 });
		expect(
			resolveCompactionBackground(
				makePolicy({ backgroundTokens: 1_000, enabled: false, triggerTokens: 5_000 }),
				5_000,
			),
		).toBeUndefined();
		expect(
			resolveCompactionBackground(
				makePolicy({ backgroundTokens: 5_000, enabled: true, triggerTokens: 5_000 }),
				5_000,
			),
		).toBeUndefined();
	});

	test("strips inline base64 payloads in transcript rendering", () => {
		const rendered = formatCompactionMessagesTranscript([
			{
				content: `Look at data:image/png;base64,${"A".repeat(250)}; raw=${"B".repeat(220)}`,
				role: "user",
			},
			{
				content: "Checking",
				role: "assistant",
				toolCalls: [
					{ function: { arguments: "{}", name: "lookup" }, id: "tc-1", type: "function" },
				],
			},
		]);
		expect(rendered).toContain("[image]");
		expect(rendered).toContain("[base64 omitted]");
		expect(rendered).toContain("(you used: lookup)");
	});
});

describe("chat compaction middleware", () => {
	test("compacts above triggerTokens using chat-compaction system prompt and preserves previousSummary on re-compaction", async () => {
		const summaryCalls: TextOptions[] = [];
		const summaryModel = fakeText({ model: "fake-summary" });
		summaryModel.setResponses([
			({ request }) => {
				summaryCalls.push(request);
				return { text: "Summary 1: UserA and Assistant discussed synthetic topic alpha." };
			},
			({ request }) => {
				summaryCalls.push(request);
				return { text: "Summary 2: Merged alpha and added beta commitment." };
			},
		]);

		const mainCalls: TextOptions[] = [];
		const mainModel = fakeText({ model: "fake-chat" });
		mainModel.setResponses([
			({ request }) => {
				mainCalls.push(request);
				return { text: "reply-1" };
			},
			({ request }) => {
				mainCalls.push(request);
				return { text: "reply-2" };
			},
		]);

		const events: CompactionInfo[] = [];
		const middleware = createChatCompactionMiddleware({
			onCompact: (info) => events.push(info),
			policy: makePolicy({ keepRecentTokens: 45, triggerTokens: 120 }),
			summarizer: createChatCompactionSummarizer({
				adapter: summaryModel,
				systemPrompt: CHAT_COMPACTION_PROMPT,
			}),
		});

		const firstMessages = makeMessages(6, 120);
		const first = await chat({
			adapter: mainModel,
			messages: firstMessages,
			middleware: [middleware],
			stream: false,
			threadId: "thread-threshold",
		});

		expect(first.text).toBe("reply-1");
		expect(events).toHaveLength(1);
		expect(events[0]?.reason).toBe("threshold");
		expect(summaryModel.state.callCount).toBe(1);
		expect(summaryCalls[0]?.systemPrompts).toEqual([CHAT_COMPACTION_PROMPT]);

		const sentToMain1 = mainCalls[0]?.messages ?? [];
		expect(String(sentToMain1[0]?.content)).toContain(
			"Summary 1: UserA and Assistant discussed synthetic topic alpha.",
		);

		// Second compaction starts from the summary head produced by the first compaction.
		const nextMessages: ModelMessage[] = [sentToMain1[0]!, ...makeMessages(6, 120)];
		const second = await chat({
			adapter: mainModel,
			messages: nextMessages,
			middleware: [middleware],
			stream: false,
			threadId: "thread-threshold-2",
		});
		expect(second.text).toBe("reply-2");
		expect(summaryModel.state.callCount).toBe(2);
		const secondSummaryInput = String(summaryCalls[1]?.messages[0]?.content);
		expect(secondSummaryInput).toContain("<previous-summary>");
		expect(secondSummaryInput).toContain(
			"Summary 1: UserA and Assistant discussed synthetic topic alpha.",
		);
	});

	test("escalates from clearToolResults to summarizeOldest via composeStrategies", async () => {
		const summaryModel = fakeText({ model: "fake-summary" });
		summaryModel.setResponses([
			{ text: "Should not be needed when clearing tool output suffices." },
		]);

		const mainCalls: TextOptions[] = [];
		const mainModel = fakeText({ model: "fake-chat" });
		mainModel.setResponses([
			({ request }) => {
				mainCalls.push(request);
				return { text: "cleared-ok" };
			},
		]);

		const events: CompactionInfo[] = [];
		const middleware = createChatCompactionMiddleware({
			keepRecentToolResults: 1,
			onCompact: (info) => events.push(info),
			policy: makePolicy({ keepRecentTokens: 80, triggerTokens: 200 }),
			summarizer: createChatCompactionSummarizer({
				adapter: summaryModel,
				systemPrompt: CHAT_COMPACTION_PROMPT,
			}),
		});

		const messages: ModelMessage[] = [
			{ content: "run old tool", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{ function: { arguments: "{}", name: "search" }, id: "t-old", type: "function" },
				],
			},
			{ content: "O".repeat(1_200), role: "tool", toolCallId: "t-old" },
			{ content: "run recent tool", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{ function: { arguments: "{}", name: "search" }, id: "t-new", type: "function" },
				],
			},
			{ content: "recent small output", role: "tool", toolCallId: "t-new" },
		];

		const res = await chat({
			adapter: mainModel,
			messages,
			middleware: [middleware],
			stream: false,
			threadId: "thread-clear-tools",
		});

		expect(res.text).toBe("cleared-ok");
		expect(events).toHaveLength(1);
		// Clearing the oversized old tool result brought total under triggerTokens without an LLM call.
		expect(summaryModel.state.callCount).toBe(0);
		expect(mainCalls[0]?.messages[2]?.content).toBe("[tool output cleared to save context]");
	});

	test("compactNext(threadId) forces compaction below triggerTokens", async () => {
		const summaryModel = fakeText({ model: "fake-summary" });
		summaryModel.setResponses([{ text: "Forced checkpoint summary." }]);

		const mainCalls: TextOptions[] = [];
		const mainModel = fakeText({ model: "fake-chat" });
		mainModel.setResponses([
			({ request }) => {
				mainCalls.push(request);
				return { text: "forced-done" };
			},
		]);

		const events: CompactionInfo[] = [];
		const middleware = createChatCompactionMiddleware({
			onCompact: (info) => events.push(info),
			policy: makePolicy({ keepRecentTokens: 25, triggerTokens: 50_000 }),
			summarizer: createChatCompactionSummarizer({
				adapter: summaryModel,
				systemPrompt: CHAT_COMPACTION_PROMPT,
			}),
		});

		middleware.compactNext("thread-forced");
		const res = await chat({
			adapter: mainModel,
			messages: makeMessages(4, 90),
			middleware: [middleware],
			stream: false,
			threadId: "thread-forced",
		});

		expect(res.text).toBe("forced-done");
		expect(events).toHaveLength(1);
		expect(events[0]?.reason).toBe("forced");
		expect(summaryModel.state.callCount).toBe(1);
		expect(String(mainCalls[0]?.messages[0]?.content)).toContain("Forced checkpoint summary.");
	});

	test("does not run automatic threshold compaction when enabled is false", async () => {
		const summaryModel = fakeText({ model: "fake-summary" });
		summaryModel.setResponses([{ text: "Never called." }]);

		const mainCalls: TextOptions[] = [];
		const mainModel = fakeText({ model: "fake-chat" });
		mainModel.setResponses([
			({ request }) => {
				mainCalls.push(request);
				return { text: "uncompacted-reply" };
			},
		]);

		const events: CompactionInfo[] = [];
		const middleware = createChatCompactionMiddleware({
			onCompact: (info) => events.push(info),
			policy: makePolicy({ enabled: false, keepRecentTokens: 20, triggerTokens: 50 }),
			summarizer: createChatCompactionSummarizer({
				adapter: summaryModel,
				systemPrompt: CHAT_COMPACTION_PROMPT,
			}),
		});

		const res = await chat({
			adapter: mainModel,
			messages: makeMessages(6, 120),
			middleware: [middleware],
			stream: false,
			threadId: "thread-disabled",
		});

		expect(res.text).toBe("uncompacted-reply");
		expect(events).toEqual([]);
		expect(summaryModel.state.callCount).toBe(0);
		expect(mainCalls[0]?.messages).toHaveLength(6);
	});

	test("continues turn when summarizer throws because continueOnError is true", async () => {
		const mainCalls: TextOptions[] = [];
		const mainModel = fakeText({ model: "fake-chat" });
		mainModel.setResponses([
			({ request }) => {
				mainCalls.push(request);
				return { text: "survived-error" };
			},
		]);

		const middleware = createChatCompactionMiddleware({
			policy: makePolicy({ keepRecentTokens: 20, triggerTokens: 50 }),
			summarizer: async () => {
				throw new Error("synthetic summary outage");
			},
		});

		const res = await chat({
			adapter: mainModel,
			messages: makeMessages(4, 120),
			middleware: [middleware],
			stream: false,
			threadId: "thread-continue-on-error",
		});

		expect(res.text).toBe("survived-error");
		expect(mainCalls[0]?.messages).toHaveLength(4);
	});

	test("durable: true persists compaction records into DrizzleLogStore via HarnessHost", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-compaction-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		openDbs.push(db);
		migrateDomainDatabase(db);

		const summaryModel = fakeText({ model: "fake-summary" });
		summaryModel.setResponses([{ text: "Durable summary of turn 1 and 2." }]);
		const mainModel = fakeText({ model: "fake-chat" });
		mainModel.setResponses([
			{ text: `First assistant reply ${"a".repeat(160)}` },
			{ text: `Second assistant reply ${"b".repeat(160)}` },
			{ text: "Third reply after durable compaction." },
		]);

		const events: CompactionInfo[] = [];
		const middleware = createChatCompactionMiddleware({
			onCompact: (info) => events.push(info),
			policy: makePolicy({ keepRecentTokens: 40, triggerTokens: 110 }),
			summarizer: createChatCompactionSummarizer({
				adapter: summaryModel,
				systemPrompt: CHAT_COMPACTION_PROMPT,
			}),
		});

		const harness = defineHarness({
			adapter: mainModel,
			middleware: [middleware],
			name: TSUKAIMA_CHAT_HARNESS_NAME,
			systemPrompts: ["Synthetic persona."],
		});
		const host = createHarnessHost({
			harnesses: [harness],
			persistence: createDrizzleHarnessPersistence(db).persistence,
		});

		try {
			const session = await host.open(harness, { threadId: "durable-compact-thread" });
			try {
				await session.send(`User message 1 ${"u".repeat(140)}`);
				await session.send(`User message 2 ${"v".repeat(140)}`);
				await session.send("User message 3");
			} finally {
				await session.close();
			}

			expect(events.length).toBeGreaterThanOrEqual(1);
			const logStore = createDrizzleLogStore(db);
			const entries = await logStore.read({ logId: logIdOf({ logId: "durable-compact-thread" }) });
			const compactionRecords = entries.filter(
				(entry) => entry.record.type === COMPACTION_RECORD_TYPE,
			);
			expect(compactionRecords.length).toBeGreaterThanOrEqual(1);
		} finally {
			await host.close();
		}
	});

	test("estimates multimodal tool image ContentPart[] at bounded vision tokens instead of base64 byte length", () => {
		const largeBase64 = "A".repeat(240_000);
		const msg: ModelMessage = {
			content: [
				{ content: "Target: linux:box (1280x720)", type: "text" },
				{
					source: { mimeType: "image/jpeg", type: "data", value: largeBase64 },
					type: "image",
				},
			],
			role: "tool",
			toolCallId: "tc-frame-1",
		};
		const estimated = estimateChatMessageTokens(msg);
		expect(estimated).toBeGreaterThan(1_200);
		expect(estimated).toBeLessThan(1_500);
		const transcript = formatCompactionMessagesTranscript([msg]);
		expect(transcript).toContain("(tool result): Target: linux:box (1280x720)");
		expect(transcript).toContain("[image]");
		expect(transcript).not.toContain("AAAAAAAAAA");
	});
});
