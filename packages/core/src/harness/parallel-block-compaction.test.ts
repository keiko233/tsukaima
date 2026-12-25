import { describe, expect, test } from "bun:test";
import {
	MultiTurnConstraintLedger,
	formatFoldedSubtaskEnvelope,
	runParallelBlockCompaction,
	type CompactableMessage,
	type CompactionBlockSummary,
} from "./parallel-block-compaction.ts";

describe("Parallel block compaction, constraint ledger & context folding", () => {
	test("summarizes older blocks in parallel, preserves recent turns raw, and reuses immutable block cache", async () => {
		const messages: CompactableMessage[] = Array.from({ length: 10 }, (_, idx) => ({
			content: `Message content #${idx}`,
			id: `m${idx}`,
			role: idx % 2 === 0 ? "user" : "assistant",
			tokenEstimate: 100,
		}));

		const cache = new Map<string, CompactionBlockSummary>();
		let summarizeCalls = 0;

		const first = await runParallelBlockCompaction(messages, {
			blockSizeMessages: 3,
			cache,
			preserveRecentMessages: 4,
			summarizeBlock: async (block) => {
				summarizeCalls += 1;
				return `Summary(${block[0]!.id}..${block[block.length - 1]!.id})`;
			},
		});

		expect(first.preservedRecent.map((m) => m.id)).toEqual(["m6", "m7", "m8", "m9"]);
		expect(first.blockSummaries.map((b) => b.summary)).toEqual([
			"Summary(m0..m2)",
			"Summary(m3..m5)",
		]);
		expect(first.cacheHits).toBe(0);
		expect(first.cacheMisses).toBe(2);
		expect(summarizeCalls).toBe(2);

		// Appending 3 new messages should hit cache for m0..m2 and m3..m5, summarizing only m6..m8
		const extended: CompactableMessage[] = [
			...messages,
			{ content: "m10", id: "m10", role: "user", tokenEstimate: 100 },
			{ content: "m11", id: "m11", role: "assistant", tokenEstimate: 100 },
			{ content: "m12", id: "m12", role: "user", tokenEstimate: 100 },
		];
		const second = await runParallelBlockCompaction(extended, {
			blockSizeMessages: 3,
			cache,
			preserveRecentMessages: 4,
			summarizeBlock: async (block) => {
				summarizeCalls += 1;
				return `Summary(${block[0]!.id}..${block[block.length - 1]!.id})`;
			},
		});

		expect(second.cacheHits).toBe(2);
		expect(second.cacheMisses).toBe(1);
		expect(summarizeCalls).toBe(3);
		expect(second.preservedRecent.map((m) => m.id)).toEqual(["m9", "m10", "m11", "m12"]);
	});

	test("tracks sharded multi-turn constraints and triggers derailment reset after consecutive corrections", () => {
		const ledger = new MultiTurnConstraintLedger();
		ledger.upsert("language", "TypeScript", "t1");
		ledger.upsert("runtime", "Bun", "t2", true);
		expect(ledger.shouldResetFromLedger(2)).toBe(false);
		ledger.upsert("runtime", "Bun 1.4 without Node polyfills", "t3", true);
		expect(ledger.shouldResetFromLedger(2)).toBe(true);

		const spec = ledger.renderSingleTurnSpec("Build MCP router");
		expect(spec).toContain("Objective: Build MCP router");
		expect(spec).toContain("- language: TypeScript (turn t1)");
		expect(spec).toContain("- runtime: Bun 1.4 without Node polyfills (turn t3)");

		ledger.acknowledgeReset();
		expect(ledger.shouldResetFromLedger(2)).toBe(false);
	});

	test("formats Context-Folding subtask envelope preserving deterministic IDs and evidence refs", () => {
		const folded = formatFoldedSubtaskEnvelope({
			evidenceRefs: ["ep_001", "ep_002"],
			openIssues: ["Verify rate-limit retry"],
			preservedIds: ["PR-381", "commit-42800fb"],
			result: "Validated performance benchmark delta",
			status: "completed",
			subtaskId: "sub_bench_01",
		});
		expect(folded).toContain('<folded-subtask id="sub_bench_01" status="completed">');
		expect(folded).toContain("Preserved-IDs: PR-381, commit-42800fb");
		expect(folded).toContain("Evidence-Refs: ep_001, ep_002");
	});
});
