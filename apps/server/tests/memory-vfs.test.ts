import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import { isSilentBackgroundTool } from "../../../packages/core/src/run-hooks.ts";
import {
	chatObjects,
	conversationMembers,
	conversations,
	memories,
	memoryVfsNodes,
	memoryVfsRevisions,
	users,
} from "@tsukaima/db";
import { allocateModelToolNames, CURATED_EAGER_CHAT_TOOLS } from "@tsukaima/sdk";
import { createApp } from "../src/app.ts";
import { parseMarkdownHeadings } from "../src/services/memory/vfs/markdown.ts";
import { resolveTargetFileMount } from "../src/services/memory/vfs/paths.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function setupVfsHarness() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-memory-vfs-"));
	directories.push(directory);
	const { lifecycle } = createApp({
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7429",
	});
	await lifecycle.start();
	const database = lifecycle.domainDatabase;
	if (database === undefined) throw new Error("database not ready");

	await database.insert(users).values([
		{ displayName: "Keiko", id: "user-keiko", kind: "human" },
		{ displayName: "Stranger", id: "user-stranger", kind: "human" },
	]);
	await database.insert(chatObjects).values([
		{ id: "chat-arknights", kind: "group", title: "Arknights Co-op PVE" },
		{ id: "chat-other", kind: "private", title: "Other Private Chat" },
	]);
	await database.insert(conversations).values([
		{
			chatObjectId: "chat-arknights",
			durableConversationId: "durable-coop-day1",
			id: "session-coop-day1",
			kind: "group",
			status: "active",
			title: "Co-op Day 1",
		},
		{
			chatObjectId: "chat-arknights",
			durableConversationId: "durable-coop-day2",
			id: "session-coop-day2",
			kind: "group",
			status: "active",
			title: "Co-op Day 2",
		},
		{
			chatObjectId: "chat-other",
			durableConversationId: "durable-other",
			id: "session-other",
			kind: "private",
			status: "active",
			title: "Other Chat",
		},
		{
			durableConversationId: "durable-workspace",
			id: "session-workspace",
			kind: "workspace",
			status: "active",
			title: "Coding Workspace",
		},
	]);
	await database.insert(conversationMembers).values({
		conversationId: "session-coop-day1",
		role: "member",
		userId: "user-keiko",
	});

	return { database, lifecycle };
}

describe("Scoped Memory VFS unit invariants", () => {
	test("blocks path traversal, control characters, backslashes, unknown roots, and non-markdown targets", () => {
		expect(() => resolveTargetFileMount("/chat/../global/rules.md", "chat:1")).toThrow(
			/traversal/i,
		);
		expect(() => resolveTargetFileMount("../secret.md", "chat:1")).toThrow(/traversal/i);
		expect(() => resolveTargetFileMount("/chat/ops\\arknights.md", "chat:1")).toThrow(/backslash/i);
		expect(() => resolveTargetFileMount("/chat/ops/\u0000evil.md", "chat:1")).toThrow(/control/i);
		expect(() => resolveTargetFileMount("/etc/passwd.md", "chat:1")).toThrow(/Unknown VFS mount/i);
		expect(() => resolveTargetFileMount("/chat/ops/script.sh", "chat:1")).toThrow(/\.md/i);
		expect(() => resolveTargetFileMount("/chat/ops/", "chat:1")).toThrow(/directory/i);

		const resolved = resolveTargetFileMount("ops/arknights.md#deployment", "chat:ark");
		expect(resolved).toEqual({
			mountPath: "/chat/ops/arknights.md",
			ownerId: "chat:ark",
			scope: "conversation",
			vfsPath: "ops/arknights.md",
		});
	});

	test("parses Markdown heading AST while ignoring hash comments inside fenced code blocks", () => {
		const doc = [
			"# 明日方舟促融共竞战术板",
			"",
			"## 1. 开局先锋部署",
			"- 桃金娘左下回费",
			"```python",
			"# 这里是代码注释，绝不能当成 Markdown 标题",
			"deploy('myrtle', tile='D2')",
			"```",
			"",
			"## 2. 高压波次轴",
			"### 精英怪处理",
			"- 维什戴尔开启三技能清场",
		].join("\n");

		const headings = parseMarkdownHeadings(doc);
		expect(
			headings.map((h) => ({ end: h.endLine, level: h.level, slug: h.slug, start: h.startLine })),
		).toEqual([
			{ end: 12, level: 1, slug: "明日方舟促融共竞战术板", start: 1 },
			{ end: 9, level: 2, slug: "1-开局先锋部署", start: 3 },
			{ end: 12, level: 2, slug: "2-高压波次轴", start: 10 },
			{ end: 12, level: 3, slug: "精英怪处理", start: 11 },
		]);
	});

	test("allocates mem_tree, mem_read, mem_grep, mem_patch short names eagerly and marks them silent", () => {
		for (const canonical of ["memory.tree", "memory.read", "memory.grep", "memory.patch"]) {
			expect(CURATED_EAGER_CHAT_TOOLS.has(canonical)).toBe(true);
		}
		const allocated = allocateModelToolNames([
			{ name: "history.read", shortName: "history_read" },
			{ aliases: ["memory_tree"], name: "memory.tree", shortName: "mem_tree" },
			{ aliases: ["memory_read"], name: "memory.read", shortName: "mem_read" },
			{ aliases: ["memory_grep"], name: "memory.grep", shortName: "mem_grep" },
			{ aliases: ["memory_patch"], name: "memory.patch", shortName: "mem_patch" },
		]);
		expect(allocated.get("memory.tree")).toBe("mem_tree");
		expect(allocated.get("memory.read")).toBe("mem_read");
		expect(allocated.get("memory.grep")).toBe("mem_grep");
		expect(allocated.get("memory.patch")).toBe("mem_patch");

		for (const name of ["mem_tree", "mem_read", "mem_grep", "mem_patch", "memory.patch"]) {
			expect(isSilentBackgroundTool(name)).toBe(true);
		}
	});
});

describe("Scoped Memory VFS end-to-end tool execution, FTS5 trigram search, and bidirectional sync", () => {
	test("supports surgical mem_patch revisions, #section mem_read, CJK FTS5 trigram + short-term mem_grep, and cross-day continuity", async () => {
		const { database, lifecycle } = await setupVfsHarness();
		try {
			const initialMarkdown = [
				"# 促融共竞 IG-EX-8 联机战术",
				"",
				"## 1. 干员分工",
				"- 玩家负责左路泥岩与黍驻守",
				"- Agent 负责右路高台艾雅法拉与逻各斯输出",
				"",
				"## 2. 高压波次轴",
				"- 35 杀开启火山与宿愿协同清场",
				"- 70 杀预留夜莺圣域抗法伤 Boss",
			].join("\n");

			const created = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: initialMarkdown,
					kind: "fact",
					operation: "create",
					path: "/chat/ops/arknights-coop.md",
					pinned: true,
					summary: "IG-EX-8 双人 PVE 干员分工与高压技能轴",
				},
				{ conversationId: "durable-coop-day1" },
			);
			expect(created.ok).toBe(true);
			if (!created.ok) throw new Error("patch create failed");
			expect(created.result.content[0]?.text).toContain(
				"VFS create: /chat/ops/arknights-coop.md (rev 1,",
			);

			// Cross-day session sharing chatObjectId reads #section slice directly
			const sectionRead = await lifecycle.pluginHost.invokeTool(
				"memory.read",
				{ path: "/chat/ops/arknights-coop.md#2-高压波次轴" },
				{ conversationId: "durable-coop-day2" },
			);
			expect(sectionRead.ok).toBe(true);
			if (!sectionRead.ok) throw new Error("section read failed");
			const sectionText = sectionRead.result.content[0]?.text ?? "";
			expect(sectionText).toContain("7: ## 2. 高压波次轴");
			expect(sectionText).toContain("35 杀开启火山与宿愿协同清场");
			expect(sectionText).not.toContain("玩家负责左路泥岩");

			// Surgical replace_text rejects ambiguous/missing text and succeeds on exact unique text
			const missingReplace = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					newText: "维什戴尔",
					oldText: "不存在的干员名称",
					operation: "replace_text",
					path: "/chat/ops/arknights-coop.md",
				},
				{ conversationId: "durable-coop-day2" },
			);
			expect(missingReplace.ok && missingReplace.result.content[0]?.text).toContain("not found");

			const replacedText = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					newText: "- Agent 负责右路高台维什戴尔与逻各斯输出",
					oldText: "- Agent 负责右路高台艾雅法拉与逻各斯输出",
					operation: "replace_text",
					path: "/chat/ops/arknights-coop.md",
				},
				{ conversationId: "durable-coop-day2" },
			);
			expect(replacedText.ok && replacedText.result.content[0]?.text).toContain("rev 2");

			// Surgical replace_section updates only section 2 and preserves section 1
			const replacedSection = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: "- 40 杀维什戴尔开启爆裂黎明\n- 75 杀黍播种配合圣域抬血",
					heading: "2. 高压波次轴",
					operation: "replace_section",
					path: "/chat/ops/arknights-coop.md",
				},
				{ conversationId: "durable-coop-day2" },
			);
			expect(replacedSection.ok && replacedSection.result.content[0]?.text).toContain("rev 3");

			// FTS5 trigram search matches 4-char CJK ("爆裂黎明") and 1-char CJK fallback ("黍")
			const trigramGrep = await lifecycle.pluginHost.invokeTool(
				"memory.grep",
				{ query: "爆裂黎明" },
				{ conversationId: "durable-coop-day2" },
			);
			expect(trigramGrep.ok).toBe(true);
			if (!trigramGrep.ok) throw new Error("grep failed");
			expect(trigramGrep.result.content[0]?.text).toContain("/chat/ops/arknights-coop.md:9");
			expect(trigramGrep.result.content[0]?.text).toContain("爆裂黎明");

			const shortCjkGrep = await lifecycle.pluginHost.invokeTool(
				"memory.grep",
				{ query: "黍" },
				{ conversationId: "durable-coop-day2" },
			);
			expect(shortCjkGrep.ok && shortCjkGrep.result.content[0]?.text).toContain(
				"/chat/ops/arknights-coop.md:",
			);

			// Stale replaced substring ("艾雅法拉") no longer appears in FTS5 index
			const staleGrep = await lifecycle.pluginHost.invokeTool(
				"memory.grep",
				{ query: "艾雅法拉" },
				{ conversationId: "durable-coop-day2" },
			);
			expect(staleGrep.ok && staleGrep.result.content[0]?.text).toBe(
				"No matching VFS memory files.",
			);

			// Revision history recorded all 3 revisions with snapshots
			const [node] = await database
				.select()
				.from(memoryVfsNodes)
				.where(eq(memoryVfsNodes.vfsPath, "ops/arknights-coop.md"));
			expect(node?.revision).toBe(3);
			const revisions = await database
				.select()
				.from(memoryVfsRevisions)
				.where(eq(memoryVfsRevisions.nodeId, node?.id ?? ""))
				.orderBy(asc(memoryVfsRevisions.revision));
			expect(revisions.map((r) => ({ op: r.operation, rev: r.revision }))).toEqual([
				{ op: "create", rev: 1 },
				{ op: "replace_text", rev: 2 },
				{ op: "replace_section", rev: 3 },
			]);

			// Bidirectional sync: legacy memory.recall finds VFS file, and context provider mounts VFS TOC
			const legacyRecall = await lifecycle.pluginHost.invokeTool(
				"memory.recall",
				{ query: "爆裂黎明" },
				{ conversationId: "durable-coop-day2" },
			);
			expect(legacyRecall.ok && legacyRecall.result.content[0]?.text).toContain(
				"40 杀维什戴尔开启爆裂黎明",
			);

			const renderedContext = await lifecycle.contextProvider?.renderMemories("durable-coop-day2");
			expect(renderedContext).toContain("Pinned Memory VFS files");
			expect(renderedContext).toContain("/chat/ops/arknights-coop.md");

			// Reverse sync: legacy memory.save creates a VFS file visible in mem_tree
			await lifecycle.pluginHost.invokeTool(
				"memory.save",
				{
					content: "使用 scrcpy --max-fps=30 采集 Android 画面，推理延迟控制在 20ms 内。",
					kind: "fact",
					scope: "user",
					subjectUserId: "user-keiko",
					summary: "scrcpy 采集帧率参数",
				},
				{ conversationId: "durable-coop-day1" },
			);
			const userTree = await lifecycle.pluginHost.invokeTool(
				"memory.tree",
				{ path: "/users/user-keiko" },
				{ conversationId: "durable-coop-day2" },
			);
			expect(userTree.ok && userTree.result.content[0]?.text).toContain("/users/user-keiko/fact/");
			expect(userTree.ok && userTree.result.content[0]?.text).toContain("scrcpy 采集帧率参数");
		} finally {
			await lifecycle.stop();
		}
	});

	test("enforces cross-chat chroot isolation, workspace denial, canonical user IDs, and group shared-write policy gates", async () => {
		const { database, lifecycle } = await setupVfsHarness();
		try {
			await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: "# Private Secret\n\nOnly visible in chat-other.",
					operation: "create",
					path: "/chat/secret.md",
				},
				{ conversationId: "durable-other" },
			);
			await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: "# Global Rule\n\nKeep replies concise.",
					operation: "create",
					path: "/global/style/concise.md",
				},
				{ conversationId: "durable-other" },
			);

			// Another chat cannot see /chat/secret.md
			const coopReadSecret = await lifecycle.pluginHost.invokeTool(
				"memory.read",
				{ path: "/chat/secret.md" },
				{ conversationId: "durable-coop-day1" },
			);
			expect(coopReadSecret.ok && coopReadSecret.result.content[0]?.text).toContain(
				"VFS file not found",
			);

			// Cannot read non-participant user mount (/users/user-stranger)
			const strangerRead = await lifecycle.pluginHost.invokeTool(
				"memory.read",
				{ path: "/users/user-stranger/notes.md" },
				{ conversationId: "durable-coop-day1" },
			);
			expect(strangerRead.ok && strangerRead.result.content[0]?.text).toContain("Access denied");

			// Rejects nickname on /users/<nickname>/...
			const nicknamePatch = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: "# Nickname card",
					operation: "create",
					path: "/users/KeikoNickname/prefs.md",
				},
				{ conversationId: "durable-coop-day1" },
			);
			expect(nicknamePatch.ok && nicknamePatch.result.content[0]?.text).toContain(
				"canonical user id",
			);

			// Workspace surface is completely blocked
			const workspaceDenied = await lifecycle.pluginHost.invokeTool(
				"memory.tree",
				{},
				{ conversationId: "durable-workspace" },
			);
			expect(workspaceDenied.ok && workspaceDenied.result.content[0]?.text).toBe(
				"Memory tools are not available in workspace sessions.",
			);

			// Group with sharedMemoryWriteEnabled=false demotes /global create to pending /chat/pending/... and denies /global overwrite
			await lifecycle.conversationPolicy.update({
				conversationId: "session-coop-day1",
				policy: { sharedMemoryWriteEnabled: false },
				scope: "conversation",
			});
			const globalOverwrite = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: "# Hijacked Global Rule",
					operation: "overwrite",
					path: "/global/style/concise.md",
				},
				{ conversationId: "durable-coop-day1" },
			);
			expect(globalOverwrite.ok && globalOverwrite.result.content[0]?.text).toContain(
				"Shared memory writes are disabled",
			);

			const demotedCreate = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{
					content: "# Proposed Global Glossary\n\n逻各斯 = 女妖之主",
					operation: "create",
					path: "/global/glossary/logos.md",
				},
				{ conversationId: "durable-coop-day1" },
			);
			expect(demotedCreate.ok && demotedCreate.result.content[0]?.text).toContain(
				"/chat/pending/global-glossary-logos.md",
			);
			expect(demotedCreate.ok && demotedCreate.result.content[0]?.text).toContain("pending)");

			// Soft delete tombstones both VFS node and linked legacy memory row
			const deleted = await lifecycle.pluginHost.invokeTool(
				"memory.patch",
				{ operation: "delete", path: "/chat/secret.md" },
				{ conversationId: "durable-other" },
			);
			expect(deleted.ok && deleted.result.content[0]?.text).toContain("revoked");
			const [revokedNode] = await database
				.select()
				.from(memoryVfsNodes)
				.where(eq(memoryVfsNodes.vfsPath, "secret.md"));
			expect(revokedNode?.status).toBe("revoked");
			if (revokedNode?.legacyMemoryId) {
				const [revokedLegacy] = await database
					.select()
					.from(memories)
					.where(eq(memories.id, revokedNode.legacyMemoryId));
				expect(revokedLegacy?.status).toBe("revoked");
			}
		} finally {
			await lifecycle.stop();
		}
	});
});
