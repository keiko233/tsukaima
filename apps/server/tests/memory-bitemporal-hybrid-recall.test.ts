import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	chatObjects,
	conversations,
	memories,
	memoryVfsChunks,
	memoryVfsNodes,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { clearQueryEmbeddingCache } from "../src/services/memory/recall-engine.ts";
import { normalizeRelativeTemporalAnchors } from "../src/services/memory/temporal-anchors.ts";
import {
	cosineFloat32,
	decodeFloat32Blob,
	encodeFloat32Blob,
	splitMarkdownIntoChunks,
} from "../src/services/memory/vfs/sync-and-chunks.ts";
import { MemoryService } from "../src/services/memory-service.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error" });
const now = () => new Date("2026-12-21T12:00:00.000Z");

afterEach(async () => {
	clearQueryEmbeddingCache();
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

async function setupHybridFixture(
	options: {
		readonly embed?: (texts: readonly string[]) => Promise<{
			modelId: string;
			status: "ok";
			vectors: readonly (readonly number[])[];
		}>;
	} = {},
): Promise<{
	database: TsukaimaDatabase;
	memory: MemoryService;
}> {
	const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-hybrid-"));
	directories.push(dir);
	const database = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(database);
	await database.insert(chatObjects).values({
		id: "chat-hybrid-1",
		kind: "private",
		title: "Hybrid Test",
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-hybrid-1",
		durableConversationId: "dur-hybrid-1",
		id: "conv-hybrid-1",
		kind: "private",
		status: "active",
	});
	const policy = new ConversationPolicyService({
		database: () => database,
		host: () => undefined,
		logger,
	});
	const memory = new MemoryService({
		database: () => database,
		...(options.embed === undefined ? {} : { embed: options.embed }),
		logger,
		now,
		policyService: policy,
	});
	return { database, memory };
}

describe("L1 bi-temporal VFS, transactional rollback, and 60ms RRF hybrid recall", () => {
	test("normalizes relative temporal anchors and chunks Markdown headings with Float32 roundtrip", () => {
		const ref = new Date("2026-12-21T15:00:00.000Z");
		const normalized = normalizeRelativeTemporalAnchors(
			"明天切流到备用节点，yesterday baseline passed",
			ref,
			"UTC",
		);
		expect(normalized).toContain("明天 (2026-12-22)");
		expect(normalized).toContain("yesterday (2026-12-20)");
		// Idempotent when already annotated
		expect(normalizeRelativeTemporalAnchors(normalized, ref, "UTC")).toBe(normalized);

		const chunks = splitMarkdownIntoChunks(
			"Storage Guide",
			"SQLite WAL tuning",
			"# Storage Guide\n\nIntro section.\n\n## Checkpoints\n\nUse WAL autocheckpoint 1000.\n\n## Backups\n\nRun daily drill.",
		);
		expect(chunks).toHaveLength(3);
		expect(chunks[1]?.headingPath).toBe("Storage Guide > Checkpoints");

		const a = decodeFloat32Blob(encodeFloat32Blob([1, 0, 0]))!;
		const b = decodeFloat32Blob(encodeFloat32Blob([0.8, 0.6, 0]))!;
		expect(cosineFloat32(a, b)).toBeCloseTo(0.8, 5);
	});

	test("verifies sourceEpisodeIds citations, supersedes old bi-temporal VFS nodes, and rolls back atomically on failure", async () => {
		const { database, memory } = await setupHybridFixture();
		const archived = await memory.archiveEpisodes([
			{
				contentText: "Primary Redis cluster moved to port 6380",
				conversationId: "conv-hybrid-1",
				harnessLogId: "chat:dur-hybrid-1",
				roleSummary: "user",
				seqEnd: 1,
				seqStart: 1,
				surface: "chat",
			},
		]);
		const validEpId = archived[0]!.episodeId;

		const v1 = await memory.vfs.patch({
			content: "# Redis Endpoint\n\nPort is 6379.",
			operation: "create",
			path: "/chat/infra/redis-v1.md",
			sessionId: "conv-hybrid-1",
			sourceEpisodeIds: [validEpId, "ep_hallucinated_999"],
		});
		expect(v1.sourceEpisodeIds).toEqual([validEpId]);

		const v2 = await memory.vfs.patch({
			content: "# Redis Endpoint v2\n\nPort migrated to 6380.",
			operation: "create",
			path: "/chat/infra/redis-v2.md",
			sessionId: "conv-hybrid-1",
			sourceEpisodeIds: [validEpId],
			supersedeNodeId: v1.nodeId,
		});

		const [oldRow] = await database
			.select()
			.from(memoryVfsNodes)
			.where(eq(memoryVfsNodes.id, v1.nodeId));
		expect(oldRow?.supersededById).toBe(v2.nodeId);
		expect(oldRow?.validUntil).toBe("2026-12-21T12:00:00.000Z");

		const tree = await memory.vfs.tree({ pathPrefix: "/chat/infra", sessionId: "conv-hybrid-1" });
		expect(tree.map((t) => t.mountPath)).toContain(v2.mountPath);
		expect(tree.map((t) => t.mountPath)).not.toContain(v1.mountPath);

		// Verify atomic SQLite transaction rollback leaves zero orphaned legacy memory rows
		const beforeCount = (await database.select().from(memories)).length;
		database.$client.exec(
			"CREATE TRIGGER fail_chunk_insert BEFORE INSERT ON memory_vfs_chunks BEGIN SELECT RAISE(ABORT, 'synthetic_chunk_abort'); END;",
		);
		await expect(
			memory.vfs.patch({
				content: "# Should Rollback\n\nNever persisted.",
				operation: "create",
				path: "/chat/infra/rollback.md",
				sessionId: "conv-hybrid-1",
			}),
		).rejects.toThrow("synthetic_chunk_abort");
		database.$client.exec("DROP TRIGGER fail_chunk_insert;");

		const afterCount = (await database.select().from(memories)).length;
		expect(afterCount).toBe(beforeCount);
	});

	test("ranks pure semantic section-chunk matches via Float32 cosine + RRF and degrades in 60ms on slow embedder", async () => {
		let delayMs = 0;
		const { database, memory } = await setupHybridFixture({
			embed: async (texts) => {
				if (delayMs > 0) {
					await new Promise((resolve) => setTimeout(resolve, delayMs));
				}
				return {
					modelId: "semantic-v1",
					status: "ok",
					vectors: texts.map((t) =>
						t.includes("disaster failover") || t.includes("零停机主备切换")
							? [0.98, 0.2, 0]
							: [0, 0.1, 0.99],
					),
				};
			},
		});

		await memory.vfs.patch({
			content: "# General Notes\n\nRoutine office supplies list.",
			operation: "create",
			path: "/chat/ops/supplies.md",
			sessionId: "conv-hybrid-1",
		});
		const target = await memory.vfs.patch({
			content:
				"# Runbook\n\nOverview.\n\n## High Availability\n\nConfigure disaster failover standby replicas.",
			operation: "create",
			path: "/chat/ops/runbook.md",
			sessionId: "conv-hybrid-1",
		});

		await memory.embedPending();
		const chunkEmbedded = await memory.embedPendingChunks();
		expect(chunkEmbedded.status).toBe("ok");
		expect(chunkEmbedded.embedded).toBeGreaterThanOrEqual(2);
		expect(
			(await database.select().from(memoryVfsChunks)).some((c) => c.embeddingBlob !== null),
		).toBe(true);

		// Cross-lingual query with ZERO lexical overlap against English Markdown section body
		const hits = await memory.recordSearch("conv-hybrid-1", "零停机主备切换", 5);
		expect(hits[0]?.memory.summary).toContain(target.summary.slice(0, 12));
		expect(hits[0]?.vector).toBeGreaterThan(0.9);

		// Slow embedding provider (> 60ms) triggers timeout fallback cleanly without throwing
		clearQueryEmbeddingCache();
		delayMs = 150;
		const fallbackHits = await memory.recordSearch("conv-hybrid-1", "supplies", 5);
		expect(fallbackHits[0]?.memory.summary).toContain("office supplies");
		expect(fallbackHits[0]?.vector).toBe(0);
	});
});
