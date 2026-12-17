import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { auditLog, chatObjects, conversations, goals, memories, users } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";

const directories: string[] = [];
const PARENT_CHAT_ID = "chat-10001";
const PARENT_SESSION_ID = "session-10001";
const PARENT_DURABLE_ID = "durable-10001";
const OWNER_USER_ID = "user-10001";
const NOTEBOOK_KEY = "synthetic-tactics";
const NOTEBOOK_PATH = `/projects/goal-${NOTEBOOK_KEY}/index.md`;

type Harness = Awaited<ReturnType<typeof setupHarness>>;

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function setupHarness() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-goal-memory-chroot-"));
	directories.push(directory);
	const { lifecycle } = createApp({
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7441",
	});
	await lifecycle.start();
	const database = lifecycle.domainDatabase;
	if (database === undefined) throw new Error("database not ready");
	await database.insert(users).values({
		displayName: "Test Admin",
		id: OWNER_USER_ID,
		kind: "human",
	});
	await database.insert(chatObjects).values({
		id: PARENT_CHAT_ID,
		kind: "private",
		title: "Synthetic Tactics",
	});
	await database.insert(conversations).values({
		chatObjectId: PARENT_CHAT_ID,
		durableConversationId: PARENT_DURABLE_ID,
		id: PARENT_SESSION_ID,
		kind: "private",
		status: "active",
		title: "Synthetic Tactics",
	});
	return { database, lifecycle };
}

function createSyntheticGoal(
	database: Harness["database"],
	options: { readonly ownerIsAdmin?: boolean } = {},
) {
	const repo = new GoalRepository(() => database);
	return repo.create({
		adapterKind: "device",
		allowedCapabilities: ["device.control"],
		budget: {
			maxActions: 10,
			maxConsecutiveFailures: 3,
			maxCostUsd: 1,
			maxIdleMs: 60_000,
			maxModelTurns: 10,
			maxWallTimeMs: 60_000,
		},
		checklist: [],
		constraints: [],
		notebook: NOTEBOOK_KEY,
		objective: "Play Synthetic Tactics",
		ownership: {
			originChatKind: "private",
			ownerDisplayName: "Test Admin",
			ownerIsAdmin: options.ownerIsAdmin ?? true,
			ownerPlatformId: "10001",
			ownerUserId: OWNER_USER_ID,
		},
		parentChatObjectId: PARENT_CHAT_ID,
		parentSessionId: PARENT_SESSION_ID,
		stage: "operating",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		targetId: "android:synthetic-pad",
		title: "Synthetic Tactics",
	}).goal;
}

async function invoke(
	lifecycle: Harness["lifecycle"],
	name: string,
	input: Record<string, unknown>,
	conversationId: string,
): Promise<string> {
	const result = await lifecycle.pluginHost.invokeTool(name, input, { conversationId });
	if (!result.ok) throw new Error(`${name} invocation failed`);
	return result.result.content[0]?.text ?? "";
}

function payload(row: typeof auditLog.$inferSelect): Record<string, unknown> {
	return JSON.parse(row.payloadJson ?? "{}") as Record<string, unknown>;
}

describe("Goal memory tool guard", () => {
	test("denies memory.save, memory.update and memory.forget for Goal sessions with an audit", async () => {
		const { database, lifecycle } = await setupHarness();
		try {
			const goal = createSyntheticGoal(database);
			const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
				["memory.save", { summary: "Synthetic fact" }],
				["memory.update", { id: "mem-synthetic-missing", summary: "Synthetic update" }],
				["memory.forget", { id: "mem-synthetic-missing" }],
			];
			for (const [name, input] of calls) {
				const output = await invoke(lifecycle, name, input, goal.durableConversationId);
				expect(output).toContain("not available in Goal sessions");
			}
			expect(await database.select().from(memories)).toHaveLength(0);

			const denied = (
				await database.select().from(auditLog).where(eq(auditLog.action, "memory.tool.denied"))
			).filter((row) => payload(row).reason === "goal_memory_chroot");
			expect(denied).toHaveLength(3);
			for (const row of denied) {
				expect(row).toMatchObject({
					actorKind: "agent",
					result: "denied",
					targetKind: "memory",
				});
				expect(payload(row)).toMatchObject({
					conversationId: goal.sessionId,
					reason: "goal_memory_chroot",
				});
			}
			expect(denied.map((row) => payload(row).tool).toSorted()).toEqual([
				"memory.forget",
				"memory.save",
				"memory.update",
			]);
		} finally {
			await lifecycle.stop();
		}
	});

	test("keeps recall, tree, read, grep and patch working for an admin-owned Goal", async () => {
		const { database, lifecycle } = await setupHarness();
		try {
			const goal = createSyntheticGoal(database);
			await lifecycle.memory.create({
				confidence: 0.9,
				content: "Synthetic Tactics stage 3 clear",
				createdBy: "agent",
				importance: 0.8,
				kind: "fact",
				scope: "global",
				status: "active",
				summary: "Synthetic Tactics stage 3 clear",
				visibility: "shared",
			});

			const recalled = await invoke(
				lifecycle,
				"memory.recall",
				{ query: "Synthetic Tactics stage 3" },
				goal.durableConversationId,
			);
			expect(recalled).toContain("Synthetic Tactics stage 3 clear");

			const patched = await invoke(
				lifecycle,
				"memory.patch",
				{
					content:
						"# Synthetic Tactics\n\n- Stage 3 clear with smoke.\n- Beware the synthetic boss.",
					operation: "create",
					path: NOTEBOOK_PATH,
				},
				goal.durableConversationId,
			);
			expect(patched).toContain(`VFS create: ${NOTEBOOK_PATH}`);

			const tree = await invoke(
				lifecycle,
				"memory.tree",
				{ path: `/projects/goal-${NOTEBOOK_KEY}` },
				goal.durableConversationId,
			);
			expect(tree).toContain(NOTEBOOK_PATH);

			const read = await invoke(
				lifecycle,
				"memory.read",
				{ path: NOTEBOOK_PATH },
				goal.durableConversationId,
			);
			expect(read.startsWith("<untrusted-notebook-notes>\n")).toBe(true);
			expect(read.endsWith("\n</untrusted-notebook-notes>")).toBe(true);
			expect(read).toContain("Stage 3 clear with smoke.");

			const grep = await invoke(
				lifecycle,
				"memory.grep",
				{ query: "Stage 3 clear with smoke" },
				goal.durableConversationId,
			);
			expect(grep.startsWith("<untrusted-notebook-notes>\n")).toBe(true);
			expect(grep.endsWith("\n</untrusted-notebook-notes>")).toBe(true);
			expect(grep).toContain(`${NOTEBOOK_PATH}:`);
		} finally {
			await lifecycle.stop();
		}
	});

	test("keeps memory.save for chat sessions but rejects scope='project' for chat and Goal sessions", async () => {
		const { database, lifecycle } = await setupHarness();
		try {
			const saved = await invoke(
				lifecycle,
				"memory.save",
				{ kind: "preference", summary: "Synthetic tea preference" },
				PARENT_DURABLE_ID,
			);
			expect(saved).toContain("Memory saved");
			expect(await database.select().from(memories)).toHaveLength(1);

			const chatProject = await invoke(
				lifecycle,
				"memory.save",
				{ scope: "project", summary: "Synthetic orphan row" },
				PARENT_DURABLE_ID,
			);
			expect(chatProject).toContain("does not support scope='project'");
			expect(chatProject).toContain("mem_patch");
			expect(await database.select().from(memories)).toHaveLength(1);

			const goal = createSyntheticGoal(database);
			const goalProject = await invoke(
				lifecycle,
				"memory.save",
				{ scope: "project", summary: "Synthetic orphan row" },
				goal.durableConversationId,
			);
			expect(goalProject).toContain("not available in Goal sessions");
			expect(await database.select().from(memories)).toHaveLength(1);
		} finally {
			await lifecycle.stop();
		}
	});

	test("uses the Goal's effective policy so a memory-disabled parent disables Goal memory tools", async () => {
		const { database, lifecycle } = await setupHarness();
		try {
			const goal = createSyntheticGoal(database);
			await lifecycle.conversationPolicy.update({
				conversationId: PARENT_SESSION_ID,
				policy: { memoryEnabled: false },
				scope: "conversation",
			});

			const recalled = await invoke(
				lifecycle,
				"memory.recall",
				{ query: "synthetic" },
				goal.durableConversationId,
			);
			expect(recalled).toContain("Memory is disabled for this conversation.");

			const tree = await invoke(lifecycle, "memory.tree", {}, goal.durableConversationId);
			expect(tree).toContain("Memory is disabled for this conversation.");

			const patched = await invoke(
				lifecycle,
				"memory.patch",
				{ content: "# Blocked", operation: "create", path: NOTEBOOK_PATH },
				goal.durableConversationId,
			);
			expect(patched).toContain("Memory is disabled for this conversation.");
		} finally {
			await lifecycle.stop();
		}
	});

	test("requires an admin-owned Goal before mounting its notebook", async () => {
		const { database, lifecycle } = await setupHarness();
		try {
			const goal = createSyntheticGoal(database);
			await database.update(goals).set({ ownerIsAdmin: 0 }).where(eq(goals.id, goal.id)).run();

			const patched = await invoke(
				lifecycle,
				"memory.patch",
				{ content: "# Blocked", operation: "create", path: NOTEBOOK_PATH },
				goal.durableConversationId,
			);
			expect(patched).toContain("admin-owned Goal");

			const tree = await invoke(
				lifecycle,
				"memory.tree",
				{ path: `/projects/goal-${NOTEBOOK_KEY}` },
				goal.durableConversationId,
			);
			expect(tree).toContain("Memory VFS is empty");
		} finally {
			await lifecycle.stop();
		}
	});
});
