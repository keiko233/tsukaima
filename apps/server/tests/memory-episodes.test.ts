import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { toolDefinition } from "@tanstack/ai";
import { z } from "zod";
import { compactHarnessHistory, type TsukaimaToolRegistration } from "@tsukaima/core";
import {
	chatObjects,
	conversationMembers,
	conversations,
	goals,
	harnessLogEntries,
	harnessLogs,
	migrateDomainDatabase,
	openDomainDatabase,
	users,
} from "@tsukaima/db";
import { assembleWorkspaceSurfaceTools } from "../src/lifecycle/surface-tool-assembler.ts";
import { createLogger } from "../src/logging.ts";
import { episodeReadTool, episodeSearchTool } from "../src/plugins/memory/episode-tools.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { MEMORY_SERVICE_BINDING, MemoryService } from "../src/services/memory-service.ts";
import {
	buildPorterFtsQuery,
	buildTrigramFtsQuery,
	redactEpisodeSecrets,
	sanitizeFts5Terms,
	truncateEpisodeUtf8,
} from "../src/services/memory/episode-sanitize.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error" });

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

describe("PR 1: L2 lossless episode archive, dual FTS5, & constructive surface isolation", () => {
	test("sanitizes FTS5 syntax operators, redacts credentials, and truncates multi-byte UTF-8 cleanly", () => {
		const raw = 'NEAR("foo"* OR -bar:baz) [test]^2 AND NOT 部署方案！';
		const terms = sanitizeFts5Terms(raw);
		expect(terms).not.toContain("NEAR");
		expect(terms).not.toContain("OR");
		expect(terms).not.toContain("AND");
		expect(terms).not.toContain("NOT");
		expect(buildTrigramFtsQuery(raw).ftsQuery).toContain('"部署方案"');
		expect(buildPorterFtsQuery("automated backups running")).toBe(
			'"automated" OR "backups" OR "running"',
		);

		const synthToken = ["sk", "proj", "SyntheticTokenValue1234567890"].join("-");
		const redacted = redactEpisodeSecrets(`key=${synthToken}`);
		expect(redacted).not.toContain(synthToken);
		expect(redacted).toContain("[REDACTED");

		const truncated = truncateEpisodeUtf8("部署".repeat(1_000), 128);
		expect(truncated.truncated).toBe(true);
		expect(Buffer.byteLength(truncated.contentText, "utf8")).toBeLessThanOrEqual(128);
	});

	test("archives chat/goal entries before prune, skips workspace logs, enforces isolation, and cleans FTS5 on tombstone & cascade delete", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-episodes-"));
		directories.push(dir);
		const database = await openDomainDatabase(join(dir, "domain.sqlite"));
		migrateDomainDatabase(database);
		const now = "2026-12-21T10:00:00.000Z";

		await database.insert(users).values([
			{
				createdAt: now,
				displayName: "Test User Alpha",
				id: "user-alpha",
				kind: "human",
				updatedAt: now,
			},
			{
				createdAt: now,
				displayName: "Test User Beta",
				id: "user-beta",
				kind: "human",
				updatedAt: now,
			},
		]);
		await database.insert(chatObjects).values([
			{
				channelId: "webui",
				createdAt: now,
				externalChatId: "alpha",
				id: "dm:alpha",
				kind: "private",
				title: "Alpha DM",
				updatedAt: now,
			},
			{
				channelId: "onebot",
				createdAt: now,
				externalChatId: "30001",
				id: "group:30001",
				kind: "group",
				title: "Shared Group",
				updatedAt: now,
			},
			{
				channelId: "webui",
				createdAt: now,
				externalChatId: "ws-1",
				id: "ws:1",
				kind: "private",
				title: "Coding Workspace",
				updatedAt: now,
			},
			{
				channelId: "webui",
				createdAt: now,
				externalChatId: "goal-1",
				id: "goal:1",
				kind: "private",
				title: "Goal Session",
				updatedAt: now,
			},
		]);
		await database.insert(conversations).values([
			{
				channelId: "webui",
				chatObjectId: "dm:alpha",
				createdAt: now,
				durableConversationId: "log-chat-alpha",
				externalChatId: "alpha",
				id: "conv-priv-a",
				kind: "private",
				status: "active",
				title: "Alpha DM",
				updatedAt: now,
			},
			{
				channelId: "onebot",
				chatObjectId: "group:30001",
				createdAt: now,
				durableConversationId: "log-grp-1",
				externalChatId: "30001",
				id: "conv-grp-1",
				kind: "group",
				status: "active",
				title: "Shared Group",
				updatedAt: now,
			},
			{
				channelId: "webui",
				chatObjectId: "ws:1",
				createdAt: now,
				durableConversationId: "log-ws-1",
				externalChatId: "ws-1",
				id: "conv-ws-1",
				kind: "workspace",
				status: "active",
				title: "Coding Workspace",
				updatedAt: now,
			},
			{
				channelId: "webui",
				chatObjectId: "goal:1",
				createdAt: now,
				durableConversationId: "log-goal-1",
				externalChatId: "goal-1",
				id: "conv-goal-1",
				kind: "goal",
				status: "active",
				title: "Goal Session",
				updatedAt: now,
			},
		]);
		await database.insert(conversationMembers).values([
			{ conversationId: "conv-priv-a", joinedAt: now, role: "admin", userId: "user-alpha" },
			{ conversationId: "conv-grp-1", joinedAt: now, role: "member", userId: "user-alpha" },
			{ conversationId: "conv-grp-1", joinedAt: now, role: "member", userId: "user-beta" },
		]);
		await database.insert(goals).values({
			adapterKind: "workflow",
			budgetJson: "{}",
			createdAt: now,
			durableConversationId: "log-goal-1",
			id: "goal-1",
			notebookKey: "backup-plan",
			objective: "Verify backup plan",
			originChatKind: "private",
			ownerIsAdmin: 1,
			ownerUserId: "user-alpha",
			parentSessionId: "conv-priv-a",
			sessionId: "conv-goal-1",
			status: "running",
			title: "Verify backup plan",
			updatedAt: now,
			version: 1,
		});

		const policy = new ConversationPolicyService({
			database: () => database,
			host: () => undefined,
			logger,
		});
		const memory = new MemoryService({
			database: () => database,
			logger,
			policyService: policy,
		});

		const synthToken = ["sk", "proj", "SyntheticTokenValue1234567890"].join("-");
		await database.insert(harnessLogs).values([
			{
				deleted: 0,
				firstSeq: 1,
				harness: "tsukaima-chat",
				headSeq: 3,
				logId: "log-chat-alpha",
				released: 1,
				snapshotSeq: 2,
				snapshotStateJson: JSON.stringify({ messages: [] }),
				snapshotVersion: "7",
				updatedAt: Date.now(),
			},
			{
				deleted: 0,
				firstSeq: 1,
				harness: "tsukaima-workspace",
				headSeq: 2,
				logId: "log-ws-1",
				released: 1,
				snapshotSeq: 1,
				snapshotStateJson: JSON.stringify({ messages: [] }),
				snapshotVersion: "7",
				updatedAt: Date.now(),
			},
		]);
		await database.insert(harnessLogEntries).values([
			{
				createdAt: Date.now(),
				logId: "log-chat-alpha",
				recordJson: JSON.stringify({
					message: {
						content: `确定采用单文件 SQLite 部署方案，凭证 ${synthToken} 不得明文落盘`,
						role: "user",
					},
				}),
				seq: 1,
			},
			{
				createdAt: Date.now(),
				logId: "log-chat-alpha",
				recordJson: JSON.stringify({
					message: {
						content: "Automated incremental backups completed with exit code E_WAL_OK.",
						role: "tool",
					},
					toolName: "backup_check",
				}),
				seq: 2,
			},
			{
				createdAt: Date.now(),
				logId: "log-ws-1",
				recordJson: JSON.stringify({
					message: { content: "Workspace internal diff output", role: "assistant" },
				}),
				seq: 1,
			},
		]);

		const compactionRes = await compactHarnessHistory(database, {
			episodeArchiver: memory.episodeArchiver(),
			pruneBeforeSnapshot: true,
			requireSnapshot: true,
		});
		expect(compactionRes.entriesPruned).toBe(3);

		const cjkHits = await memory.searchEpisodes({ query: "部署方案", sessionId: "conv-priv-a" });
		expect(cjkHits).toHaveLength(1);
		const epRead = await memory.readEpisode({
			episodeId: cjkHits[0]!.episodeId,
			sessionId: "conv-priv-a",
		});
		expect(epRead.contentText).toContain("部署方案");
		expect(epRead.contentText).not.toContain(synthToken);

		// Porter stemmed match ("backup" matches "backups")
		const porterHits = await memory.searchEpisodes({ query: "backup", sessionId: "conv-priv-a" });
		expect(porterHits).toHaveLength(1);

		// Group chat isolation + Workspace denial + Goal lineage read access
		expect(
			await memory.searchEpisodes({ query: "部署方案", sessionId: "conv-grp-1" }),
		).toHaveLength(0);
		await expect(
			memory.searchEpisodes({ query: "Workspace", sessionId: "conv-ws-1" }),
		).rejects.toThrow(/not accessible/u);

		const pluginCtx = {
			dependencies: new Map([[MEMORY_SERVICE_BINDING, memory]]),
			logger,
		} as unknown as Parameters<typeof episodeReadTool>[0];
		const goalSearchOut = await episodeSearchTool(pluginCtx, logger).execute(
			{ query: "backup" },
			{ conversationId: "log-goal-1" },
		);
		const goalText = goalSearchOut.content[0]?.type === "text" ? goalSearchOut.content[0].text : "";
		expect(goalText).toContain("<untrusted-episode-log");
		expect(goalText).toContain("E_WAL_OK");

		// Verify ON DELETE CASCADE on conversations cleans external-content FTS5 rows with zero corruption
		await database.delete(conversations).where(eq(conversations.id, "conv-priv-a"));
		const trigramCount = database.$client
			.query("SELECT COUNT(*) AS n FROM memory_episodes_fts_trigram")
			.get() as { n: number };
		const porterCount = database.$client
			.query("SELECT COUNT(*) AS n FROM memory_episodes_fts_porter")
			.get() as { n: number };
		expect(trigramCount.n).toBe(0);
		expect(porterCount.n).toBe(0);
	});

	test("constructively excludes episode_search and episode_read from workspace surface assembler", () => {
		const dummySearch = toolDefinition({
			description: "Search L2 episodes",
			inputSchema: z.object({ query: z.string() }),
			name: "episode_search",
		}).server(async () => ({ ok: true }));
		const dummyRead = toolDefinition({
			description: "Read L2 episode",
			inputSchema: z.object({ episodeId: z.string() }),
			name: "episode_read",
		}).server(async () => ({ ok: true }));
		const regs: TsukaimaToolRegistration[] = [
			{ name: "memory.episode_search", surface: "both", tool: dummySearch },
			{ name: "memory.episode_read", surface: "both", tool: dummyRead },
		];
		expect(assembleWorkspaceSurfaceTools(regs, { isAdmin: true })).toEqual([]);
	});
});
