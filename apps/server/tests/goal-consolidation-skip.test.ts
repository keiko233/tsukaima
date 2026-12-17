import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	chatObjects,
	conversations,
	memories,
	memoryConsolidationState,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { MemoryService } from "../src/services/memory-service.ts";
import { MEMORY_PLUGIN_ID, MEMORY_TASK_PERMISSIONS } from "../src/services/memory/types.ts";
import { PluginTaskService } from "../src/services/plugin-task-service.ts";

const logger = createLogger({ level: "error" });
const now = () => new Date("2026-11-13T12:00:00.000Z");

interface Harness {
	readonly close: () => Promise<void>;
	readonly database: TsukaimaDatabase;
	readonly memory: MemoryService;
	readonly policy: ConversationPolicyService;
	readonly tasks: PluginTaskService;
}

async function setup(
	options: {
		readonly complete?: (prompt: string) => Promise<string | undefined>;
	} = {},
): Promise<Harness> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-goal-skip-"));
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	try {
		migrateDomainDatabase(database);
		const policy = new ConversationPolicyService({
			database: () => database,
			host: () => undefined,
			logger,
		});
		const tasks = new PluginTaskService({
			database,
			logger,
			now: () => now().getTime(),
		});
		const memory = new MemoryService({
			...(options.complete === undefined ? {} : { complete: options.complete }),
			database: () => database,
			llmEnabled: () => true,
			logger,
			now,
			policyService: policy,
			tasks,
		});
		memory.registerTaskHandlers(tasks);
		return {
			close: async () => {
				database.$client.close();
				await fs.rm(directory, { force: true, recursive: true });
			},
			database,
			memory,
			policy,
			tasks,
		};
	} catch (error) {
		database.$client.close();
		await fs.rm(directory, { force: true, recursive: true });
		throw error;
	}
}

async function seedMessages(
	database: TsukaimaDatabase,
	sessionId: string,
	messageCount: number,
): Promise<void> {
	const contents = [
		"I love matcha drinks",
		"TODO: buy beans tomorrow",
		"Remember that the code name is Aurora",
	];
	for (let index = 0; index < messageCount; index += 1) {
		await database.insert(messages).values({
			contentText: `${contents[index % contents.length]!} (#${index})`,
			conversationId: sessionId,
			direction: index % 2 === 0 ? "inbound" : "outbound",
			id: `${sessionId}-message-${index}`,
			kind: "onebot-v11",
			occurredAt: new Date(Date.parse("2026-11-13T00:00:00.000Z") + index * 1_000).toISOString(),
			senderExternalId: index % 2 === 0 ? "user-10001" : "tsukaima",
			senderUserId: null,
		});
	}
}

async function seedPrivateSession(
	database: TsukaimaDatabase,
	sessionId: string,
	messageCount: number,
): Promise<void> {
	await database.insert(conversations).values({
		durableConversationId: `durable-${sessionId}`,
		id: sessionId,
		kind: "private",
		title: sessionId,
	});
	await seedMessages(database, sessionId, messageCount);
}

async function createGoal(database: TsukaimaDatabase) {
	const createdAt = new Date().toISOString();
	await database.insert(chatObjects).values({
		createdAt,
		id: "chat-obj-parent-synthetic",
		kind: "webui",
		platformConversationId: "parent-synthetic",
		status: "active",
		title: "Synthetic Parent Chat",
		updatedAt: createdAt,
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-obj-parent-synthetic",
		createdAt,
		durableConversationId: "chat:parent-synthetic",
		id: "chat:parent-synthetic",
		isReceiving: 1,
		kind: "webui",
		platformConversationId: "parent-synthetic",
		status: "active",
		title: "Synthetic Parent Chat",
		updatedAt: createdAt,
	});
	const repo = new GoalRepository(() => database);
	return repo.create({
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: {
			maxActions: 5,
			maxConsecutiveFailures: 2,
			maxCostUsd: 1,
			maxIdleMs: 60_000,
			maxModelTurns: 5,
			maxWallTimeMs: 60_000,
		},
		checklist: [],
		constraints: [],
		objective: "Synthetic Goal exercising consolidation skip guards",
		ownership: {
			originChatKind: "webui",
			ownerDisplayName: "Test Admin",
			ownerIsAdmin: true,
			ownerPlatformId: "user-10001",
			ownerUserId: null,
		},
		parentChatObjectId: "chat-obj-parent-synthetic",
		parentSessionId: "chat:parent-synthetic",
		stage: "init",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		targetId: null,
		title: "Synthetic Goal",
	});
}

const fakeConsolidationOutput = JSON.stringify({
	memories: [
		{
			confidence: 0.9,
			content: "The synthetic user prefers matcha drinks.",
			importance: 0.8,
			kind: "fact",
			summary: "Synthetic private preference",
		},
	],
	state: {
		answers: [],
		atmosphere: "Synthetic calm",
		commitments: [],
		glossary: [],
		people: [],
		summary: "Synthetic private summary",
		topics: ["Synthetic"],
	},
});

describe("Goal consolidation skip", () => {
	test("all four memory entry points no-op for Goal sessions", async () => {
		const prompts: string[] = [];
		const harness = await setup({
			complete: async (prompt) => {
				prompts.push(prompt);
				return undefined;
			},
		});
		try {
			const { database, memory, tasks } = harness;
			const { goal } = await createGoal(database);
			await seedMessages(database, goal.sessionId, 3);
			await database.insert(memories).values({
				content: "Synthetic existing Goal memory",
				conversationId: goal.sessionId,
				createdBy: "agent",
				id: "memory-goal-existing",
				kind: "fact",
				scope: "conversation",
				status: "active",
				summary: "Synthetic existing Goal memory",
			});
			const existingBefore = (
				await database.select().from(memories).where(eq(memories.id, "memory-goal-existing"))
			)[0]!;

			await memory.noteConversationActivity({ conversationId: goal.sessionId });
			await memory.noteConversationActivity({ durableConversationId: goal.durableConversationId });
			expect(await memory.consolidateConversation(goal.sessionId)).toEqual({
				reason: "goal",
				status: "skipped",
			});
			expect(await memory.compactSession({ conversationId: goal.sessionId })).toEqual({
				created: false,
				memory: undefined,
			});
			expect(await memory.extractForConversation(goal.sessionId)).toEqual({
				candidates: 0,
				written: 0,
			});

			expect(prompts).toHaveLength(0);
			expect(await tasks.list(MEMORY_PLUGIN_ID, { conversationId: goal.sessionId })).toEqual([]);
			expect(await database.select().from(memoryConsolidationState)).toEqual([]);
			expect(await database.select().from(memories)).toHaveLength(1);
			expect(
				await database.select().from(memories).where(eq(memories.id, "memory-goal-existing")),
			).toEqual([existingBefore]);
		} finally {
			await harness.close();
		}
	});

	test("a pre-queued consolidate task for a Goal completes without retries or failures", async () => {
		const prompts: string[] = [];
		const harness = await setup({
			complete: async (prompt) => {
				prompts.push(prompt);
				return undefined;
			},
		});
		try {
			const { database, tasks } = harness;
			const { goal } = await createGoal(database);
			await seedMessages(database, goal.sessionId, 3);
			const queued = await tasks.create(
				MEMORY_PLUGIN_ID,
				{
					conversationId: goal.sessionId,
					kind: "memory.consolidate",
					maxAttempts: 1,
					payload: { conversationId: goal.sessionId },
				},
				MEMORY_TASK_PERMISSIONS,
			);

			expect(await tasks.tick()).toBe(1);
			const completed = await tasks.get(MEMORY_PLUGIN_ID, queued.id, MEMORY_TASK_PERMISSIONS);
			expect(completed).toMatchObject({
				attempts: 0,
				outcome: { reason: "goal", status: "skipped" },
				status: "completed",
			});
			expect(completed?.logs.some((line) => line.includes("failed"))).toBe(false);
			expect(
				await tasks.list(MEMORY_PLUGIN_ID, {
					conversationId: goal.sessionId,
					status: ["pending", "running"],
				}),
			).toEqual([]);
			expect(prompts).toHaveLength(0);
			expect(await database.select().from(memoryConsolidationState)).toEqual([]);
			expect(await database.select().from(memories)).toEqual([]);
		} finally {
			await harness.close();
		}
	});

	test("ordinary private chats still schedule and consolidate with the fake model", async () => {
		const prompts: string[] = [];
		const harness = await setup({
			complete: async (prompt) => {
				prompts.push(prompt);
				return fakeConsolidationOutput;
			},
		});
		try {
			const { database, memory, policy, tasks } = harness;
			await policy.update({
				policy: { memoryConsolidation: { idleMs: 0, minNewMessages: 1 } },
				scope: "global",
			});
			await seedPrivateSession(database, "session-private-synthetic", 3);
			await memory.noteConversationActivity({ conversationId: "session-private-synthetic" });
			const [queued] = await tasks.list(MEMORY_PLUGIN_ID, {
				conversationId: "session-private-synthetic",
				kind: "memory.consolidate",
			});
			expect(queued?.status).toBe("pending");

			expect(await tasks.tick()).toBe(1);
			const completed = await tasks.get(MEMORY_PLUGIN_ID, queued!.id, MEMORY_TASK_PERMISSIONS);
			expect(completed).toMatchObject({
				attempts: 0,
				outcome: { messageCount: 3, status: "consolidated", written: 1 },
				status: "completed",
			});
			expect(prompts).toHaveLength(1);
			const rows = await database
				.select()
				.from(memories)
				.where(eq(memories.conversationId, "session-private-synthetic"));
			expect(rows.filter((row) => row.kind === "fact").map((row) => row.summary)).toEqual([
				"Synthetic private preference",
			]);
			expect(rows.some((row) => row.kind === "summary")).toBe(true);
		} finally {
			await harness.close();
		}
	});
});
