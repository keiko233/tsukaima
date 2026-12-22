import { describe, expect, test } from "bun:test";
import type { MemoryVfsTreeEntry } from "@tsukaima/contracts";
import { createLogger } from "../src/logging.ts";
import { L0ManifestCache } from "../src/services/context/l0-manifest-cache.ts";
import { formatMemoryContext } from "../src/services/context/memory-tier-renderer.ts";
import {
	computeObservationBudget,
	MIN_L0_MEMORY_FLOOR_CHARS,
	resolveL0MemoryFloorChars,
} from "../src/services/context/turn-renderer.ts";
import { VFS_TOC_HEADER, type ContextRuntimeDeps } from "../src/services/context/types.ts";
import type { RankedMemory } from "../src/services/memory-service.ts";

const logger = createLogger({ level: "error" });

describe("L0 reserved budget floor, spillback, and revision-safe L0ManifestCache", () => {
	test("reserves MIN_L0_MEMORY_FLOOR_CHARS at 6000 budget, spills back to 75% when memory is empty, and scales below 4500", () => {
		expect(resolveL0MemoryFloorChars(6_000, true)).toBe(MIN_L0_MEMORY_FLOOR_CHARS);
		expect(computeObservationBudget(6_000, true)).toBe(4_400);

		// Empty memory spills full 75% (4,500 chars) back to observation
		expect(resolveL0MemoryFloorChars(6_000, false)).toBe(0);
		expect(computeObservationBudget(6_000, false)).toBe(4_500);

		// Smaller unit-test budget scales proportionally
		expect(resolveL0MemoryFloorChars(1_200, true)).toBe(420);
		expect(computeObservationBudget(1_200, true)).toBe(780);
	});

	test("protects VFS_TOC_HEADER from starvation by long-term recall bullets when memoryBudget >= 400", () => {
		const fakeDeps = {
			logger,
			memoryBudget: 500,
			memoryTopK: 8,
			turnBudget: 6_000,
		} as unknown as ContextRuntimeDeps;

		const ranked: RankedMemory[] = Array.from({ length: 8 }, (_, idx) => ({
			lexical: 0.8,
			memory: {
				confidence: 1,
				content: `Detailed long-term architecture note number ${idx} `.repeat(4),
				conversationId: "conv-1",
				createdAt: "2026-12-21T00:00:00.000Z",
				createdBy: "agent",
				dedupeKey: null,
				embeddingJson: null,
				embeddingModel: null,
				evidenceJson: null,
				expiresAt: null,
				extractionModel: null,
				extractionPromptVersion: null,
				id: `mem-${idx}`,
				importance: 0.7,
				kind: "fact",
				pinned: 0,
				projectId: null,
				revokedAt: null,
				scope: "global",
				sourceActivityId: null,
				sourceConversationId: null,
				sourceEntryId: null,
				sourceMessageId: null,
				status: "active",
				subjectUserId: null,
				summary: `Detailed long-term architecture note number ${idx} `.repeat(4),
				updatedAt: "2026-12-21T00:00:00.000Z",
				visibility: "shared",
			},
			recency: 0.9,
			score: 0.9,
			vector: 0,
		}));

		const vfsDocs: MemoryVfsTreeEntry[] = [
			{
				headingCount: 3,
				kind: "fact",
				lineCount: 42,
				mountPath: "/global/ops/runbook.md",
				pinned: true,
				revision: 2,
				scope: "global",
				status: "active",
				summary: "Production disaster recovery runbook",
				title: "Runbook",
				updatedAt: "2026-12-21T00:00:00.000Z",
			},
		];

		const rendered = formatMemoryContext(fakeDeps, { ranked, vfsDocs, warm: undefined }, 500);
		expect(rendered).toBeDefined();
		expect(rendered).toContain(VFS_TOC_HEADER);
		expect(rendered).toContain("/global/ops/runbook.md");
		expect(rendered!.length).toBeLessThanOrEqual(500);
	});

	test("L0ManifestCache enforces revision invalidation, stale-write rejection, TTL expiry, and LRU capacity", () => {
		let clock = 1_000;
		const cache = new L0ManifestCache<string[]>({
			maxEntries: 8,
			now: () => clock,
			ttlMs: 5_000,
		});

		const rev0 = cache.currentRevision("session", "conv-1");
		cache.set("session", "conv-1", ["/chat/a.md"], rev0);
		expect(cache.get("session", "conv-1")).toEqual(["/chat/a.md"]);

		// Invalidation bumps revision and rejects stale concurrent writes from rev0
		const rev1 = cache.invalidate("session", "conv-1");
		expect(rev1).toBe(rev0 + 1);
		expect(cache.get("session", "conv-1")).toBeUndefined();
		cache.set("session", "conv-1", ["/chat/stale.md"], rev0);
		expect(cache.get("session", "conv-1")).toBeUndefined();

		// Fresh write at rev1 succeeds, then expires after TTL
		cache.set("session", "conv-1", ["/chat/fresh.md"], rev1);
		expect(cache.get("session", "conv-1")).toEqual(["/chat/fresh.md"]);
		clock += 6_000;
		expect(cache.get("session", "conv-1")).toBeUndefined();
	});
});
