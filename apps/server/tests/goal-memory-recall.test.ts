import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { GoalRecord, MemoryScope } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	memories,
	migrateDomainDatabase,
	openDomainDatabase,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { MemoryService } from "../src/services/memory-service.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error" });
const fixedNow = new Date("2026-12-18T12:00:00.000Z");
const budget = {
	maxActions: 10,
	maxConsecutiveFailures: 3,
	maxIdleMs: 60_000,
	maxModelTurns: 10,
	maxWallTimeMs: 60_000,
};
const stopPolicy = {
	mode: "complete_when_done" as const,
	onBudgetExhausted: "pause" as const,
	pauseOnHumanTakeover: true,
};

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function setup(): Promise<{
	database: TsukaimaDatabase;
	memory: MemoryService;
	policy: ConversationPolicyService;
	repo: GoalRepository;
}> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-goal-memory-recall-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const policy = new ConversationPolicyService({
		database: () => database,
		host: () => undefined,
		logger,
	});
	const memory = new MemoryService({
		database: () => database,
		logger,
		now: () => fixedNow,
		policyService: policy,
	});
	return { database, memory, policy, repo: new GoalRepository(() => database) };
}

async function seedUser(
	database: TsukaimaDatabase,
	input: { readonly displayName: string; readonly id: string; readonly isAdmin?: boolean },
): Promise<void> {
	await database.insert(users).values({
		displayName: input.displayName,
		id: input.id,
		isAdmin: input.isAdmin === true ? 1 : 0,
		kind: "human",
	});
}

async function seedChat(
	database: TsukaimaDatabase,
	input: {
		readonly chatObjectId: string;
		readonly kind: "group" | "private";
		readonly sessionId: string;
	},
): Promise<void> {
	await database.insert(chatObjects).values({
		id: input.chatObjectId,
		kind: input.kind,
		platformConversationId: input.chatObjectId,
		title: input.chatObjectId,
	});
	await database.insert(conversations).values({
		chatObjectId: input.chatObjectId,
		durableConversationId: `durable-${input.sessionId}`,
		id: input.sessionId,
		kind: input.kind,
		platformConversationId: input.chatObjectId,
		title: input.sessionId,
	});
}

function createGoal(
	repo: GoalRepository,
	input: {
		readonly notebook?: string | undefined;
		readonly originChatKind: string;
		readonly ownerIsAdmin: boolean;
		readonly ownerUserId: string | null;
		readonly parentChatObjectId: string | null;
		readonly parentSessionId: string | null;
	},
): GoalRecord {
	return repo.create({
		adapterKind: "device",
		allowedCapabilities: [],
		budget,
		checklist: [],
		constraints: [],
		objective: "Synthetic Tactics",
		ownership: {
			originChatKind: input.originChatKind,
			ownerDisplayName: input.ownerIsAdmin ? "Test Admin" : "Test Member",
			ownerIsAdmin: input.ownerIsAdmin,
			ownerPlatformId: input.ownerIsAdmin ? "10001" : "20001",
			ownerUserId: input.ownerUserId,
		},
		parentChatObjectId: input.parentChatObjectId,
		parentSessionId: input.parentSessionId,
		stage: "operating",
		stopPolicy,
		targetId: "android:synthetic-pad",
		title: "Synthetic Tactics",
		...(input.notebook === undefined ? {} : { notebook: input.notebook }),
	}).goal;
}

async function insertMemory(
	database: TsukaimaDatabase,
	input: {
		readonly conversationId?: string | undefined;
		readonly id: string;
		readonly projectId?: string | undefined;
		readonly scope: MemoryScope;
		readonly subjectUserId?: string | undefined;
		readonly summary: string;
		readonly visibility?: string | undefined;
	},
): Promise<void> {
	await database.insert(memories).values({
		content: input.summary,
		createdBy: "agent",
		id: input.id,
		kind: "fact",
		scope: input.scope,
		summary: input.summary,
		...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
		...(input.projectId === undefined ? {} : { projectId: input.projectId }),
		...(input.subjectUserId === undefined ? {} : { subjectUserId: input.subjectUserId }),
		...(input.visibility === undefined ? {} : { visibility: input.visibility }),
	});
}

async function recallSummaries(memory: MemoryService, sessionId: string): Promise<string[]> {
	const ranked = await memory.recordSearch(sessionId, "", 100);
	return ranked.map((entry) => entry.memory.summary);
}

async function seedPrivateParent(database: TsukaimaDatabase): Promise<void> {
	await seedUser(database, { displayName: "Test Admin", id: "user-10001", isAdmin: true });
	await seedUser(database, { displayName: "Test Member", id: "user-20001" });
	await seedChat(database, {
		chatObjectId: "chat-obj-parent",
		kind: "private",
		sessionId: "parent-session",
	});
}

function privateGoal(repo: GoalRepository, ownerIsAdmin = true): GoalRecord {
	return createGoal(repo, {
		originChatKind: "private",
		ownerIsAdmin,
		ownerUserId: ownerIsAdmin ? "user-10001" : "user-20001",
		parentChatObjectId: "chat-obj-parent",
		parentSessionId: "parent-session",
	});
}

describe("Goal memory.recall lineage", () => {
	test("private-chat Goal reads parent and frozen owner but not other users or sibling chats", async () => {
		const { database, memory, repo } = await setup();
		await seedPrivateParent(database);
		await seedChat(database, {
			chatObjectId: "chat-obj-sibling",
			kind: "private",
			sessionId: "sibling-session",
		});
		const goal = privateGoal(repo);
		await insertMemory(database, {
			conversationId: goal.sessionId,
			id: "mem-goal-own",
			scope: "conversation",
			summary: "OWN marker",
		});
		await insertMemory(database, {
			conversationId: "parent-session",
			id: "mem-parent",
			scope: "conversation",
			summary: "PARENT marker",
		});
		await insertMemory(database, {
			id: "mem-owner",
			scope: "user",
			subjectUserId: "user-10001",
			summary: "OWNER USER marker",
		});
		await insertMemory(database, {
			id: "mem-other",
			scope: "user",
			subjectUserId: "user-20001",
			summary: "OTHER USER marker",
		});
		await insertMemory(database, {
			conversationId: "sibling-session",
			id: "mem-sibling",
			scope: "conversation",
			summary: "SIBLING CHAT marker",
		});
		await insertMemory(database, { id: "mem-global", scope: "global", summary: "GLOBAL marker" });

		const summaries = await recallSummaries(memory, goal.sessionId);
		expect(summaries).toEqual(
			expect.arrayContaining(["OWN marker", "PARENT marker", "OWNER USER marker", "GLOBAL marker"]),
		);
		expect(summaries).not.toContain("OTHER USER marker");
		expect(summaries).not.toContain("SIBLING CHAT marker");
	});

	test("group-origin Goal recalls the parent group conversation but no user memories", async () => {
		const { database, memory, repo } = await setup();
		await seedUser(database, { displayName: "Test Admin", id: "user-10001", isAdmin: true });
		await seedChat(database, {
			chatObjectId: "chat-obj-group",
			kind: "group",
			sessionId: "group-session",
		});
		const goal = createGoal(repo, {
			originChatKind: "group",
			ownerIsAdmin: true,
			ownerUserId: "user-10001",
			parentChatObjectId: "chat-obj-group",
			parentSessionId: "group-session",
		});
		await insertMemory(database, {
			conversationId: "group-session",
			id: "mem-group-parent",
			scope: "conversation",
			summary: "GROUP PARENT marker",
		});
		await insertMemory(database, {
			id: "mem-group-owner",
			scope: "user",
			subjectUserId: "user-10001",
			summary: "GROUP OWNER USER marker",
		});

		const summaries = await recallSummaries(memory, goal.sessionId);
		expect(summaries).toContain("GROUP PARENT marker");
		expect(summaries).not.toContain("GROUP OWNER USER marker");
	});

	test("parent memoryEnabled=false disables Goal recall", async () => {
		const { database, memory, policy, repo } = await setup();
		await seedPrivateParent(database);
		const goal = privateGoal(repo);
		await insertMemory(database, {
			conversationId: "parent-session",
			id: "mem-parent",
			scope: "conversation",
			summary: "PARENT marker",
		});
		await insertMemory(database, { id: "mem-global", scope: "global", summary: "GLOBAL marker" });
		await policy.update({
			conversationId: "parent-session",
			policy: { memoryEnabled: false },
			scope: "conversation",
		});

		expect(await memory.recordSearch(goal.sessionId, "", 100)).toEqual([]);
	});

	test("parent sharedMemoryEnabled=false excludes shared rows", async () => {
		const { database, memory, policy, repo } = await setup();
		await seedPrivateParent(database);
		const goal = privateGoal(repo);
		await insertMemory(database, {
			id: "mem-private-global",
			scope: "global",
			summary: "PRIVATE GLOBAL marker",
		});
		await insertMemory(database, {
			id: "mem-shared-global",
			scope: "global",
			summary: "SHARED GLOBAL marker",
			visibility: "shared",
		});
		await policy.update({
			conversationId: "parent-session",
			policy: { sharedMemoryEnabled: false },
			scope: "conversation",
		});

		const summaries = await recallSummaries(memory, goal.sessionId);
		expect(summaries).toContain("PRIVATE GLOBAL marker");
		expect(summaries).not.toContain("SHARED GLOBAL marker");
	});

	test("notebook companion rows are recalled only for admin-owned Goals", async () => {
		const { database, memory, repo } = await setup();
		await seedPrivateParent(database);
		const adminGoal = createGoal(repo, {
			notebook: "synthetic-tactics",
			originChatKind: "private",
			ownerIsAdmin: true,
			ownerUserId: "user-10001",
			parentChatObjectId: "chat-obj-parent",
			parentSessionId: "parent-session",
		});
		const memberGoal = createGoal(repo, {
			notebook: "synthetic-tactics",
			originChatKind: "private",
			ownerIsAdmin: false,
			ownerUserId: "user-20001",
			parentChatObjectId: "chat-obj-parent",
			parentSessionId: "parent-session",
		});
		await insertMemory(database, {
			id: "mem-notebook",
			projectId: "goal-synthetic-tactics",
			scope: "project",
			summary: "NOTEBOOK marker",
		});

		expect(await recallSummaries(memory, adminGoal.sessionId)).toContain("NOTEBOOK marker");
		expect(await recallSummaries(memory, memberGoal.sessionId)).not.toContain("NOTEBOOK marker");
	});

	test("a deleted parent leaves only own and global scopes", async () => {
		const { database, memory, repo } = await setup();
		await seedPrivateParent(database);
		const goal = privateGoal(repo);
		await insertMemory(database, {
			conversationId: goal.sessionId,
			id: "mem-goal-own",
			scope: "conversation",
			summary: "OWN marker",
		});
		await insertMemory(database, {
			conversationId: "parent-session",
			id: "mem-parent",
			scope: "conversation",
			summary: "PARENT marker",
		});
		await insertMemory(database, {
			id: "mem-owner",
			scope: "user",
			subjectUserId: "user-10001",
			summary: "OWNER USER marker",
		});
		await insertMemory(database, { id: "mem-global", scope: "global", summary: "GLOBAL marker" });
		await database.delete(conversations).where(eq(conversations.id, "parent-session"));
		expect(repo.get(goal.id)?.parentSessionId).toBeNull();

		const summaries = await recallSummaries(memory, goal.sessionId);
		expect(summaries).toHaveLength(2);
		expect(summaries).toEqual(expect.arrayContaining(["OWN marker", "GLOBAL marker"]));
	});

	test("non-Goal chat recall stays limited to its own chat object and global rows", async () => {
		const { database, memory } = await setup();
		await seedUser(database, { displayName: "Test Admin", id: "user-10001", isAdmin: true });
		await seedChat(database, {
			chatObjectId: "chat-obj-a",
			kind: "private",
			sessionId: "session-chat-a",
		});
		await seedChat(database, {
			chatObjectId: "chat-obj-b",
			kind: "private",
			sessionId: "session-chat-b",
		});
		await insertMemory(database, {
			conversationId: "session-chat-a",
			id: "mem-chat-a",
			scope: "conversation",
			summary: "CHAT A marker",
		});
		await insertMemory(database, {
			conversationId: "session-chat-b",
			id: "mem-chat-b",
			scope: "conversation",
			summary: "CHAT B marker",
		});
		await insertMemory(database, {
			id: "mem-chat-global",
			scope: "global",
			summary: "CHAT GLOBAL marker",
		});
		await insertMemory(database, {
			id: "mem-chat-user",
			scope: "user",
			subjectUserId: "user-10001",
			summary: "CHAT USER marker",
		});

		const summaries = await recallSummaries(memory, "session-chat-a");
		expect(summaries).toContain("CHAT A marker");
		expect(summaries).toContain("CHAT GLOBAL marker");
		expect(summaries).not.toContain("CHAT B marker");
		expect(summaries).not.toContain("CHAT USER marker");
	});
});
