import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "@tanstack/ai";
import type { MetadataStore } from "@tanstack/ai-persistence";
import { conversationPolicySchema } from "@tsukaima/contracts";
import { executeThreeTierCompaction } from "./chat-host-compaction.ts";
import {
	CompactionCircuitBreaker,
	MAX_CONSECUTIVE_COMPACTION_FAILURES,
	archiveMessagesToEpisodes,
	microcompactToolPayloads,
	type EpisodeArchiveItem,
	type EpisodeStorePort,
} from "./microcompact.ts";

function makeMemoryMetadata(): MetadataStore {
	const map = new Map<string, unknown>();
	return {
		async delete(ns, key) {
			map.delete(`${ns}:${key}`);
		},
		async get(ns, key) {
			return (map.get(`${ns}:${key}`) ?? null) as never;
		},
		async set(ns, key, val) {
			map.set(`${ns}:${key}`, val);
		},
	};
}

const silentLogger = {
	debug() {},
	error() {},
	info() {},
	trace() {},
	warn() {},
};

describe("3-tier lossless harness microcompaction", () => {
	test("Stage A + Stage B microcompacts stale bulky tool outputs while keeping recent prefix verbatim", async () => {
		const archivedCalls: EpisodeArchiveItem[][] = [];
		const episodeStore: EpisodeStorePort = {
			async archiveEntries({ entries }) {
				archivedCalls.push([...entries]);
				return entries.map((entry) => ({
					episodeId: `ep_${entry.seq}`,
					seq: entry.seq,
				}));
			},
		};

		const bulkyPayload = `LOG_LINE_${"x".repeat(2_400)}`;
		const messages: ModelMessage[] = [
			{ content: "Check system logs", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{
						function: { arguments: "{}", name: "web_fetch" },
						id: "call-old-1",
						type: "function",
					},
				],
			},
			{ content: bulkyPayload, role: "tool", toolCallId: "call-old-1" },
			{ content: "Now check recent item", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{
						function: { arguments: "{}", name: "web_fetch" },
						id: "call-recent-2",
						type: "function",
					},
				],
			},
			{ content: bulkyPayload, role: "tool", toolCallId: "call-recent-2" },
			{ content: "All good so far.", role: "assistant" },
		];

		const pointers = await archiveMessagesToEpisodes({
			conversationId: "conv-micro-1",
			episodeStore,
			messages,
			surface: "chat",
		});
		expect(archivedCalls).toHaveLength(1);
		expect(pointers.get(2)?.episodeId).toBe("ep_3");

		const compacted = microcompactToolPayloads(messages, {
			episodePointersByIndex: pointers,
			keepRecentMessages: 4,
			keepRecentToolTurns: 1,
			thresholdChars: 1_200,
		});
		expect(compacted.changed).toBe(true);
		expect(compacted.compactedCount).toBe(1);
		expect(compacted.savedChars).toBeGreaterThan(2_000);
		expect(String(compacted.messages[2]?.content)).toContain("episode:ep_3");
		expect(String(compacted.messages[2]?.content)).toContain("web_fetch");
		expect(compacted.messages[5]?.content).toBe(bulkyPayload);
	});

	test("executeThreeTierCompaction skips Stage C LLM summarization when Stage B brings tokens under triggerTokens", async () => {
		let llmSummarizeCalls = 0;
		let storedTranscript: ModelMessage[] = [
			{ content: "Initial query", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{ function: { arguments: "{}", name: "episode_read" }, id: "tc-1", type: "function" },
				],
			},
			{ content: "A".repeat(4_800), role: "tool", toolCallId: "tc-1" },
			{ content: "Turn 2", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{ function: { arguments: "{}", name: "mem_tree" }, id: "tc-2", type: "function" },
				],
			},
			{ content: "short-2", role: "tool", toolCallId: "tc-2" },
			{ content: "Turn 3", role: "user" },
			{
				content: "",
				role: "assistant",
				toolCalls: [
					{ function: { arguments: "{}", name: "mem_tree" }, id: "tc-3", type: "function" },
				],
			},
			{ content: "short-3", role: "tool", toolCallId: "tc-3" },
			{ content: "Final answer", role: "assistant" },
		];

		const policy = conversationPolicySchema.parse({});
		const res = await executeThreeTierCompaction(
			{
				breaker: new CompactionCircuitBreaker(),
				contextProvider: {
					isChatConversation: async () => true,
					renderPersona: async () => "Test persona",
					summarizeCompaction: async () => {
						llmSummarizeCalls += 1;
						return "LLM summary";
					},
				},
				effectiveModelRefForThread: async () => ({ modelId: "m1", providerId: "p1" }),
				episodeStore: {
					archiveEntries: async ({ entries }) =>
						entries.map((e) => ({ episodeId: `ep_${e.seq}`, seq: e.seq })),
				},
				logger: silentLogger,
				metadata: makeMemoryMetadata(),
				readPolicyState: async () => ({
					policy: {
						...policy,
						compaction: {
							...policy.compaction,
							keepRecentTokens: 400,
							triggerTokens: 900,
						},
					},
					version: 1,
				}),
				resolveAdapterForThread: async () => {
					throw new Error("should not resolve adapter when Stage B suffices");
				},
				safeReadConversationKind: async () => "private",
			},
			"conv-stage-b",
			{
				replaceTranscript: async (next) => {
					storedTranscript = next;
				},
				transcript: async () => storedTranscript,
			},
		);

		expect(res.compacted).toBe(true);
		expect(res.entryId?.startsWith("microcompact:")).toBe(true);
		expect(llmSummarizeCalls).toBe(0);
		expect(String(storedTranscript[2]?.content)).toContain("episode:ep_3");
	});

	test("Stage C circuit breaker trips after 3 consecutive summarization failures and avoids infinite LLM retries", async () => {
		let llmCalls = 0;
		const breaker = new CompactionCircuitBreaker();
		let storedTranscript: ModelMessage[] = Array.from({ length: 10 }, (_, idx) => ({
			content: `Message ${idx}: ${"word ".repeat(120)}`,
			role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
		}));

		const policy = conversationPolicySchema.parse({});
		const runOnce = () =>
			executeThreeTierCompaction(
				{
					breaker,
					contextProvider: {
						isChatConversation: async () => true,
						renderPersona: async () => "Test persona",
						summarizeCompaction: async () => {
							llmCalls += 1;
							throw new Error("upstream summarizer timeout");
						},
					},
					effectiveModelRefForThread: async () => ({ modelId: "m1", providerId: "p1" }),
					episodeStore: {
						archiveEntries: async ({ entries }) =>
							entries.map((e) => ({ episodeId: `ep_${e.seq}`, seq: e.seq })),
					},
					logger: silentLogger,
					metadata: makeMemoryMetadata(),
					readPolicyState: async () => ({
						policy: {
							...policy,
							compaction: {
								...policy.compaction,
								keepRecentTokens: 250,
								triggerTokens: 300,
							},
						},
						version: 1,
					}),
					resolveAdapterForThread: async () => {
						throw new Error("not used for chat");
					},
					safeReadConversationKind: async () => "private",
				},
				"conv-breaker",
				{
					replaceTranscript: async (next) => {
						storedTranscript = next;
					},
					transcript: async () => storedTranscript,
				},
			);

		for (let i = 0; i < MAX_CONSECUTIVE_COMPACTION_FAILURES; i += 1) {
			const attempt = await runOnce();
			expect(attempt.compacted).toBe(false);
		}
		expect(llmCalls).toBe(MAX_CONSECUTIVE_COMPACTION_FAILURES);
		expect(breaker.isOpen("conv-breaker")).toBe(true);

		const fourth = await runOnce();
		expect(llmCalls).toBe(MAX_CONSECUTIVE_COMPACTION_FAILURES);
		expect(fourth.compacted).toBe(true);
		expect(fourth.entryId?.startsWith("compact-breaker:")).toBe(true);
	});
});
