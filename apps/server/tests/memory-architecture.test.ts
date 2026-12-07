import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
	chatObjects,
	chatSnapshots,
	conversations,
	memories,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	userAliases,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { MemoryConsolidationOutput, WarmStatePayload } from "@tsukaima/contracts";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { ConversationRouter } from "../src/services/conversation-router.ts";
import {
	MemoryService,
	inferExpiry,
	warmDedupeKey,
	type MemoryServiceOptions,
} from "../src/services/memory-service.ts";
import { PluginTaskService } from "../src/services/plugin-task-service.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error" });
const fixedNow = new Date("2026-11-13T12:00:00.000Z");

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

interface Fixture {
	readonly database: TsukaimaDatabase;
	readonly memory: MemoryService;
	readonly policy: ConversationPolicyService;
	readonly tasks: PluginTaskService;
}

function memoryService(
	fixture: Pick<Fixture, "database" | "policy" | "tasks">,
	options: Partial<MemoryServiceOptions> = {},
): MemoryService {
	return new MemoryService({
		database: () => fixture.database,
		logger,
		now: () => fixedNow,
		policyService: fixture.policy,
		tasks: fixture.tasks,
		timeZone: "Asia/Taipei",
		...options,
	});
}

async function setup(options: Partial<MemoryServiceOptions> = {}): Promise<Fixture> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-memory-architecture-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const policy = new ConversationPolicyService({
		database: () => database,
		host: () => undefined,
		logger,
	});
	const tasks = new PluginTaskService({
		database,
		logger,
		now: () => fixedNow.getTime(),
	});
	const fixture = { database, policy, tasks } as Fixture;
	const memory = memoryService(fixture, options);
	memory.registerTaskHandlers(tasks);
	return { ...fixture, memory };
}

async function seedChat(database: TsukaimaDatabase, chatObjectId: string): Promise<void> {
	await database
		.insert(chatObjects)
		.values({ id: chatObjectId, kind: "private", title: chatObjectId })
		.onConflictDoNothing();
}

async function seedConversation(
	database: TsukaimaDatabase,
	input: {
		readonly chatObjectId?: string;
		readonly id: string;
		readonly kind?: "group" | "private";
	},
): Promise<void> {
	await database.insert(conversations).values({
		...(input.chatObjectId === undefined ? {} : { chatObjectId: input.chatObjectId }),
		durableConversationId: `durable-${input.id}`,
		id: input.id,
		kind: input.kind ?? "private",
		title: input.id,
	});
}

async function seedMessage(
	database: TsukaimaDatabase,
	input: {
		readonly conversationId: string;
		readonly id: string;
		readonly senderDisplayName?: string;
		readonly senderUserId?: string;
		readonly text: string;
	},
): Promise<void> {
	await database.insert(messages).values({
		contentText: input.text,
		conversationId: input.conversationId,
		direction: "inbound",
		id: input.id,
		kind: "onebot-v11",
		occurredAt: fixedNow.toISOString(),
		...(input.senderDisplayName === undefined
			? {}
			: { senderDisplayName: input.senderDisplayName }),
		...(input.senderUserId === undefined ? {} : { senderUserId: input.senderUserId }),
	});
}

function warmState(summary: string): MemoryConsolidationOutput["state"] {
	return {
		answers: [],
		atmosphere: "",
		commitments: [],
		glossary: [],
		people: [],
		summary,
		topics: [],
	};
}

function output(summary: string, overrides: Partial<MemoryConsolidationOutput> = {}): string {
	return JSON.stringify({
		memories: [],
		state: warmState(summary),
		...overrides,
	});
}

async function insertLegacyWarmState(
	database: TsukaimaDatabase,
	input: {
		readonly conversationId: string;
		readonly dedupeKey: string;
		readonly id: string;
		readonly summary: string;
		readonly updatedAt: string;
	},
): Promise<void> {
	const state: WarmStatePayload = {
		...warmState(input.summary),
		version: 2,
	};
	await database.insert(memories).values({
		content: input.summary,
		conversationId: input.conversationId,
		createdBy: "task",
		dedupeKey: input.dedupeKey,
		evidenceJson: JSON.stringify({ state }),
		id: input.id,
		kind: "summary",
		scope: "conversation",
		status: "active",
		summary: input.summary,
		updatedAt: input.updatedAt,
	});
}

describe("canonical warm state", () => {
	test("rekeys the newest sibling summary, revokes legacy rows, and is idempotent", async () => {
		const fixture = await setup({
			complete: async () => output("Canonical chat summary."),
			llmEnabled: () => true,
		});
		await seedChat(fixture.database, "chat-canonical");
		await seedConversation(fixture.database, {
			chatObjectId: "chat-canonical",
			id: "session-canonical-d1",
		});
		await seedConversation(fixture.database, {
			chatObjectId: "chat-canonical",
			id: "session-canonical-d2",
		});
		await insertLegacyWarmState(fixture.database, {
			conversationId: "session-canonical-d1",
			dedupeKey: "warm:session-canonical-d1",
			id: "legacy-warm-1",
			summary: "Older legacy state.",
			updatedAt: "2026-11-12T10:00:00.000Z",
		});
		await insertLegacyWarmState(fixture.database, {
			conversationId: "session-canonical-d2",
			dedupeKey: "warm:session-canonical-d2",
			id: "legacy-warm-2",
			summary: "Newest legacy state.",
			updatedAt: "2026-11-13T10:00:00.000Z",
		});

		expect(
			warmDedupeKey({
				chatObjectId: "chat-canonical",
				id: "session-canonical-d2",
				kind: "private",
			}),
		).toBe("warm:chat:chat-canonical");
		expect(warmDedupeKey({ chatObjectId: null, id: "session-workspace", kind: "workspace" })).toBe(
			"warm:session:session-workspace",
		);

		expect(await fixture.memory.reconcileWarmStates()).toEqual({ rekeyed: 1, revoked: 1 });
		const [chosen] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.id, "legacy-warm-2"));
		expect(chosen?.dedupeKey).toBe("warm:chat:chat-canonical");
		const [revoked] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.id, "legacy-warm-1"));
		expect(revoked).toMatchObject({ status: "expired" });
		expect(JSON.parse(revoked?.evidenceJson ?? "{}")).toMatchObject({
			supersededBy: "legacy-warm-2",
		});
		expect(await fixture.memory.reconcileWarmStates()).toEqual({ rekeyed: 0, revoked: 0 });
		expect((await fixture.memory.warmState("session-canonical-d2"))?.state?.summary).toBe(
			"Newest legacy state.",
		);

		await seedMessage(fixture.database, {
			conversationId: "session-canonical-d2",
			id: "canonical-message-1",
			text: "New material for the canonical summary.",
		});
		expect(await fixture.memory.consolidateConversation("session-canonical-d2")).toMatchObject({
			status: "consolidated",
		});
		const activeSummaries = await fixture.database
			.select()
			.from(memories)
			.where(
				and(
					inArray(memories.conversationId, ["session-canonical-d1", "session-canonical-d2"]),
					eq(memories.kind, "summary"),
					eq(memories.status, "active"),
				),
			);
		expect(activeSummaries).toHaveLength(1);
		expect(activeSummaries[0]).toMatchObject({
			dedupeKey: "warm:chat:chat-canonical",
			summary: "Canonical chat summary.",
		});
	});

	test("an applied snapshot isolates warm writes onto the per-session key", async () => {
		const fixture = await setup({
			complete: async () => output("Restored branch summary."),
			llmEnabled: () => true,
		});
		await seedChat(fixture.database, "chat-isolated");
		await seedConversation(fixture.database, {
			chatObjectId: "chat-isolated",
			id: "session-isolated",
		});
		await fixture.database.insert(chatSnapshots).values({
			appliedAt: fixedNow.toISOString(),
			conversationId: "session-isolated",
			createdBy: "admin",
			durableConversationId: "durable-session-isolated",
			id: "snapshot-isolated",
			payloadJson: JSON.stringify({ version: 1 }),
			status: "applied",
		});
		await seedMessage(fixture.database, {
			conversationId: "session-isolated",
			id: "isolated-message-1",
			text: "Restored transcript material.",
		});
		await fixture.memory.consolidateConversation("session-isolated");
		const [warm] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.kind, "summary"))
			.orderBy(desc(memories.updatedAt))
			.limit(1);
		expect(warm?.dedupeKey).toBe("warm:session:session-isolated");
		expect((await fixture.memory.warmState("session-isolated"))?.state?.summary).toBe(
			"Restored branch summary.",
		);
	});
});

describe("Mem0 conflict resolution", () => {
	test("applies UPDATE, RESOLVE, DELETE, contradictory ADD, and auto-closes commitments", async () => {
		let prompt = "";
		let factId = "";
		let todoId = "";
		let preferenceId = "";
		let postgresId = "";
		const fixture = await setup({
			complete: async (text) => {
				prompt = text;
				return JSON.stringify({
					memories: [
						{
							confidence: 0.9,
							content: "Prefers green tea",
							importance: 0.7,
							kind: "fact",
							operation: "UPDATE",
							summary: "Prefers green tea",
							targetMemoryId: factId,
						},
						{
							confidence: 0.9,
							content: "completed",
							importance: 0.6,
							kind: "todo",
							operation: "RESOLVE",
							summary: "Bring the notes completed",
							targetMemoryId: todoId,
						},
						{
							confidence: 0.9,
							content: "No longer wants coffee updates",
							importance: 0.6,
							kind: "preference",
							operation: "DELETE",
							summary: "Dislikes coffee",
							targetMemoryId: preferenceId,
						},
						{
							confidence: 0.9,
							content: "Does not use Postgres",
							importance: 0.7,
							kind: "fact",
							operation: "ADD",
							summary: "Does not use Postgres",
						},
					],
					state: warmState("Conflict resolution completed."),
				});
			},
			llmEnabled: () => true,
		});
		await seedConversation(fixture.database, { id: "session-conflicts" });
		const fact = await fixture.memory.create({
			content: "Likes green tea",
			conversationId: "session-conflicts",
			kind: "fact",
			scope: "conversation",
			summary: "Likes green tea",
		});
		factId = fact.memory.id;
		const todo = await fixture.memory.create({
			conversationId: "session-conflicts",
			kind: "todo",
			scope: "conversation",
			summary: "Bring notes tomorrow",
		});
		todoId = todo.memory.id;
		const preference = await fixture.memory.create({
			conversationId: "session-conflicts",
			kind: "preference",
			scope: "conversation",
			summary: "Wants coffee updates",
		});
		preferenceId = preference.memory.id;
		const postgres = await fixture.memory.create({
			content: "The service uses Postgres",
			conversationId: "session-conflicts",
			kind: "fact",
			scope: "conversation",
			summary: "Uses Postgres",
		});
		postgresId = postgres.memory.id;
		await seedMessage(fixture.database, {
			conversationId: "session-conflicts",
			id: "conflict-message-1",
			text: "Green tea is better and the notes are done; stop the coffee updates.",
		});

		const result = await fixture.memory.consolidateConversation("session-conflicts");
		expect(result).toMatchObject({ status: "consolidated", written: 4 });
		expect(prompt).toContain(`[id:${factId}]`);
		expect(prompt).toContain(`[id:${todoId}]`);
		expect(prompt).toContain("[key:");
		expect(prompt).toContain("Conflict resolution:");

		const [updated] = await fixture.database.select().from(memories).where(eq(memories.id, factId));
		expect(updated?.summary).toBe("Prefers green tea");
		const [resolved] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.id, todoId));
		expect(resolved?.status).toBe("expired");
		expect(JSON.parse(resolved?.evidenceJson ?? "{}")).toMatchObject({
			resolution: "completed",
			resolvedBy: "consolidation",
		});
		const [deleted] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.id, preferenceId));
		expect(deleted).toMatchObject({ status: "revoked" });
		expect(JSON.parse(deleted?.evidenceJson ?? "{}")).toMatchObject({ tombstone: true });

		const [oldPostgres] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.id, postgresId));
		expect(oldPostgres?.status).toBe("revoked");
		const rows = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.conversationId, "session-conflicts"));
		const replacement = rows.find((row) => row.summary === "Does not use Postgres");
		expect(replacement?.status).toBe("active");
		expect(JSON.parse(oldPostgres?.evidenceJson ?? "{}")).toMatchObject({
			supersededBy: replacement?.id,
		});
	});

	test("auto-closes a matching todo when a warm commitment becomes done", async () => {
		const fixture = await setup({
			complete: async () =>
				JSON.stringify({
					memories: [],
					state: {
						...warmState("Commitment completed."),
						commitments: [
							{
								key: "bring-notes",
								status: "done",
								text: "Bring notes tomorrow",
							},
						],
					},
				}),
			llmEnabled: () => true,
		});
		await seedConversation(fixture.database, { id: "session-commitment" });
		const todo = await fixture.memory.create({
			conversationId: "session-commitment",
			kind: "todo",
			scope: "conversation",
			summary: "Bring notes tomorrow",
		});
		await seedMessage(fixture.database, {
			conversationId: "session-commitment",
			id: "commitment-message-1",
			text: "I brought the notes and finished that task.",
		});
		await fixture.memory.consolidateConversation("session-commitment");
		const [resolved] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.id, todo.memory.id));
		expect(resolved?.status).toBe("expired");
		expect(JSON.parse(resolved?.evidenceJson ?? "{}")).toMatchObject({
			resolution: "completed",
			resolvedBy: "warm-commitment",
		});
	});
});

describe("embedding reliability", () => {
	test("defers retries with backoff and never persists partial vectors", async () => {
		let embedMode: "error" | "good" | "partial" = "error";
		const fixture = await setup({
			embed: async (texts) => {
				if (embedMode === "error") {
					return { reason: "synthetic embedding outage", status: "error" };
				}
				return {
					modelId: "embed-test",
					status: "ok",
					vectors:
						embedMode === "partial" ? texts.slice(0, 1).map(() => [1, 0]) : texts.map(() => [1, 0]),
				};
			},
			embeddingModelId: async () => "embed-test",
		});
		await fixture.memory.create({
			kind: "fact",
			scope: "global",
			summary: "Synthetic embedding fact one",
		});
		await fixture.memory.create({
			kind: "fact",
			scope: "global",
			summary: "Synthetic embedding fact two",
		});

		const failed = await fixture.memory.embedPending();
		expect(failed).toMatchObject({
			embedded: 0,
			lastError: "synthetic embedding outage",
			pending: 2,
			status: "error",
		});
		expect(await fixture.memory.embeddingStatus()).toMatchObject({
			lastError: "synthetic embedding outage",
			pendingRows: 2,
		});

		embedMode = "partial";
		const partial = await fixture.memory.embedPending();
		expect(partial).toMatchObject({ embedded: 0, pending: 2, status: "error" });
		const unembedded = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.status, "active"));
		expect(unembedded.every((row) => row.embeddingJson === null)).toBe(true);

		const [task] = await fixture.tasks.list("memory", {
			kind: "memory.embed",
			status: "pending",
		});
		if (task === undefined) throw new Error("embed task missing");
		await fixture.tasks.update("memory", task.id, { nextRunAtMs: fixedNow.getTime() });
		expect(await fixture.tasks.tick()).toBeGreaterThan(0);
		const [deferred] = await fixture.tasks.list("memory", {
			kind: "memory.embed",
			status: "pending",
		});
		expect(deferred?.nextRunAtMs).toBeGreaterThan(fixedNow.getTime());

		embedMode = "good";
		const backfilled = await fixture.memory.triggerEmbeddingBackfill();
		expect(backfilled).toMatchObject({
			embedded: 2,
			modelId: "embed-test",
			pending: 0,
			status: "ok",
		});
		const embedded = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.status, "active"));
		expect(embedded.every((row) => row.embeddingJson !== null)).toBe(true);
	});
});

describe("canonical identity anchoring", () => {
	test("keeps every renamed alias and canonicalizes person cards and subjects", async () => {
		const fixture = await setup({
			complete: async () =>
				JSON.stringify({
					memories: [
						{
							confidence: 0.9,
							importance: 0.7,
							kind: "fact",
							subject: "Old Nick",
							summary: "Previously used an older nickname",
						},
					],
					state: {
						...warmState("Identity anchored."),
						people: [
							{
								aliases: [],
								key: "name:Speaker A",
								name: "Speaker A",
								notes: ["Should never become a split card"],
							},
							{
								aliases: ["Old Nick"],
								key: "Old Nick",
								name: "Speaker A",
								notes: ["Canonical alias card"],
							},
						],
					},
				}),
			llmEnabled: () => true,
		});
		const router = new ConversationRouter({
			database: () => fixture.database,
			host: () => undefined,
			logger,
		});
		const first = await router.rememberIdentity({
			displayName: "Old Nick",
			externalId: "platform-user-1",
			kind: "human",
			platform: "onebot",
			platformAccountId: "account-1",
		});
		await router.rememberIdentity({
			displayName: "Speaker A",
			externalId: "platform-user-1",
			kind: "human",
			platform: "onebot",
			platformAccountId: "account-1",
		});
		const canonicalId = first.userId;
		const [user] = await fixture.database.select().from(users).where(eq(users.id, canonicalId));
		expect(user?.displayName).toBe("Speaker A");
		const aliases = await fixture.database
			.select()
			.from(userAliases)
			.where(eq(userAliases.userId, canonicalId));
		expect(aliases.map((row) => row.alias).toSorted()).toEqual(
			["Old Nick", "Speaker A"].toSorted(),
		);

		await seedConversation(fixture.database, { id: "session-identity", kind: "group" });
		await seedMessage(fixture.database, {
			conversationId: "session-identity",
			id: "identity-message-1",
			senderDisplayName: "Speaker A",
			senderUserId: canonicalId,
			text: "Please remember my old nickname.",
		});
		await fixture.memory.consolidateConversation("session-identity");
		const warm = await fixture.memory.warmState("session-identity");
		expect(warm?.state?.people.map((card) => card.key)).toEqual([canonicalId]);
		expect(warm?.state?.people.some((card) => card.key.startsWith("name:"))).toBe(false);
		const [fact] = await fixture.database
			.select()
			.from(memories)
			.where(eq(memories.summary, "Previously used an older nickname"));
		expect(fact).toMatchObject({ subjectUserId: canonicalId });
	});

	test("a malformed identity mapping is rejected instead of creating a split card", async () => {
		const fixture = await setup({
			complete: async () =>
				JSON.stringify({
					memories: [],
					state: {
						...warmState("Unresolved identity rejected."),
						people: [
							{
								aliases: [],
								key: "nickname-with-no-user-row",
								name: "Unknown Speaker",
								notes: ["No canonical user row"],
							},
						],
					},
				}),
			llmEnabled: () => true,
		});
		await seedConversation(fixture.database, { id: "session-unresolved" });
		await seedMessage(fixture.database, {
			conversationId: "session-unresolved",
			id: "unresolved-message-1",
			text: "An unresolved speaker message.",
		});
		await fixture.memory.consolidateConversation("session-unresolved");
		const warm = await fixture.memory.warmState("session-unresolved");
		expect(warm?.state?.people).toEqual([]);
	});
});

describe("timezone-aware expiry", () => {
	test("anchors relative and explicit dates to the configured zone", () => {
		expect(inferExpiry("明天交报告", fixedNow, "todo", "Asia/Taipei")).toBe(
			"2026-11-14T15:59:59.000Z",
		);
		expect(inferExpiry("明天交报告", fixedNow, "todo", "UTC")).toBe("2026-11-14T23:59:59.000Z");
		expect(inferExpiry("Due on 2026-11-20", fixedNow, "todo", "Asia/Taipei")).toBe(
			"2026-11-20T15:59:59.000Z",
		);
	});
});
