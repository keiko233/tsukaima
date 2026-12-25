import { describe, expect, test } from "bun:test";
import type { AnyTextAdapter, ModelMessage } from "@tanstack/ai";
import type { MetadataStore } from "@tanstack/ai-persistence";
import {
	executeThreeTierCompaction,
	type ThreeTierCompactionDeps,
} from "./chat-host-compaction.ts";
import { CompactionCircuitBreaker } from "./microcompact.ts";
import type { CompactionBlockSummary } from "./parallel-block-compaction.ts";

function makeMemoryMetadata(): MetadataStore {
	const store = new Map<string, Record<string, unknown>>();
	return {
		delete: async (ns: string, key: string) => {
			store.delete(`${ns}:${key}`);
		},
		get: async <T = Record<string, unknown>>(ns: string, key: string) =>
			store.get(`${ns}:${key}`) as T | undefined,
		list: async () => [],
		set: async (ns: string, key: string, value: Record<string, unknown>) => {
			store.set(`${ns}:${key}`, value);
		},
	} as unknown as MetadataStore;
}

describe("chat-host-compaction parallel block compaction wiring (ADR 0016)", () => {
	test("summarizes long transcripts in parallel blocks with immutable prefix cache reuse", async () => {
		let transcript: ModelMessage[] = Array.from({ length: 16 }, (_, idx) => ({
			content: `Turn ${idx}: synthetic discussion payload ${"x".repeat(40)}`,
			role: idx % 2 === 0 ? "user" : "assistant",
		}));
		const blockCache = new Map<string, CompactionBlockSummary>();
		let summarizeCalls = 0;

		const deps: ThreeTierCompactionDeps = {
			breaker: new CompactionCircuitBreaker(),
			contextProvider: {
				renderPersona: async () => undefined,
				summarizeCompaction: async ({ transcript: block }) => {
					summarizeCalls += 1;
					const lines = block.split("\n");
					return `BlockSummary(count=${lines.length}, first=${lines[0]?.slice(0, 12) ?? ""})`;
				},
			},
			effectiveModelRefForThread: async () => ({
				modelId: "synthetic-model",
				providerId: "synthetic",
			}),
			logger: {
				debug: () => {},
				error: () => {},
				info: () => {},
				trace: () => {},
				warn: () => {},
			},
			metadata: makeMemoryMetadata(),
			parallelBlockCache: blockCache,
			parallelBlockSizeMessages: 6,
			readPolicyState: async () =>
				({
					policy: {
						compaction: { enabled: true, keepRecentTokens: 120, reserveTokens: 200 },
					},
					thinkingLevel: "off",
				}) as Awaited<ReturnType<ThreeTierCompactionDeps["readPolicyState"]>>,
			resolveAdapterForThread: async () => ({
				adapter: {} as AnyTextAdapter,
				modelRef: { modelId: "synthetic-model", providerId: "synthetic" },
			}),
			safeReadConversationKind: async () => "private",
			useParallelBlockCompaction: true,
		};

		const sessionApi = {
			replaceTranscript: async (next: ModelMessage[]) => {
				transcript = next;
			},
			transcript: async () => transcript,
		};

		const result = await executeThreeTierCompaction(deps, "conv-parallel-1", sessionApi);
		expect(result.compacted).toBe(true);
		expect(summarizeCalls).toBe(2);
		expect(blockCache.size).toBe(2);
		const firstContent = typeof transcript[0]?.content === "string" ? transcript[0].content : "";
		expect(firstContent).toContain("BlockSummary(count=6");
	});
});
