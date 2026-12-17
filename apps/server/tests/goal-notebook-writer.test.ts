import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalRecord, GoalStatus } from "@tsukaima/contracts";
import { goalBudgetSchema, goalStopPolicySchema } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import {
	goals,
	memoryVfsNodes,
	memoryVfsRevisions,
	migrateDomainDatabase,
	openDomainDatabase,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { and, eq } from "drizzle-orm";
import { createGoalUpdateSink } from "../src/lifecycle/goal-coordinator.ts";
import { createGoalNotebookWriterPort } from "../src/lifecycle/goal-notebook-writer-port.ts";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import { notebookProjectOwnerId } from "../src/services/goals/goal-notebook-key.ts";
import { GoalNotebookWriter } from "../src/services/goals/goal-notebook-writer.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { MemoryService } from "../src/services/memory-service.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error" });

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

interface Harness {
	readonly audits: AuditEntry[];
	readonly database: TsukaimaDatabase;
	readonly memory: MemoryService;
	readonly policy: ConversationPolicyService;
	readonly repo: GoalRepository;
	readonly writer: GoalNotebookWriter;
}

async function setupHarness(): Promise<Harness> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-goal-notebook-writer-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	await database
		.insert(users)
		.values({ displayName: "Test Admin", id: "user-10001", kind: "human" })
		.run();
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
	const repo = new GoalRepository(() => database);
	const audits: AuditEntry[] = [];
	const writer = new GoalNotebookWriter(
		createGoalNotebookWriterPort({
			audit: (entry) => {
				audits.push(entry);
			},
			database: () => database,
			log: logger,
			memory: () => memory,
		}),
	);
	return { audits, database, memory, policy, repo, writer };
}

function createGoal(
	harness: Harness,
	input: {
		readonly notebook: string;
		readonly ownerIsAdmin?: boolean;
	},
): GoalRecord {
	const { goal } = harness.repo.create({
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: goalBudgetSchema.parse({}),
		checklist: [],
		constraints: [],
		notebook: input.notebook,
		objective: "Clear the synthetic tactical stage",
		ownership: {
			originChatKind: "webui",
			ownerDisplayName: "Test Admin",
			ownerIsAdmin: input.ownerIsAdmin ?? true,
			ownerPlatformId: "10001",
			ownerUserId: "user-10001",
		},
		parentChatObjectId: null,
		parentSessionId: null,
		stage: "planning",
		stopPolicy: goalStopPolicySchema.parse({}),
		targetId: "android:synthetic-pad",
		title: "Synthetic Tactics",
	});
	return goal;
}

function setGoalStatus(
	harness: Harness,
	goalId: string,
	status: GoalStatus,
	version: number,
	updatedAt = new Date().toISOString(),
): GoalRecord {
	harness.database
		.update(goals)
		.set({ status, updatedAt, version })
		.where(eq(goals.id, goalId))
		.run();
	const goal = harness.repo.get(goalId);
	if (goal === null) throw new Error(`missing synthetic goal ${goalId}`);
	return goal;
}

function logNode(harness: Harness, goal: GoalRecord) {
	if (goal.notebookKey === null) throw new Error("synthetic goal has no notebook key");
	return harness.database
		.select()
		.from(memoryVfsNodes)
		.where(
			and(
				eq(memoryVfsNodes.scope, "project"),
				eq(memoryVfsNodes.ownerId, notebookProjectOwnerId(goal.notebookKey)),
				eq(memoryVfsNodes.vfsPath, `log/${goal.id}.md`),
			),
		)
		.get();
}

function revisionRows(harness: Harness, nodeId: string) {
	return harness.database
		.select()
		.from(memoryVfsRevisions)
		.where(eq(memoryVfsRevisions.nodeId, nodeId))
		.all();
}

describe("GoalNotebookWriter", () => {
	test("writes one active log section for each settled status", async () => {
		const harness = await setupHarness();
		const statuses: readonly GoalStatus[] = ["completed", "failed", "cancelled", "needs_attention"];
		for (const status of statuses) {
			const created = createGoal(harness, { notebook: `synthetic-${status.replaceAll("_", "-")}` });
			const goal = setGoalStatus(harness, created.id, status, 2);
			await harness.writer.maybeWriteFallbackLog(goal);
			const node = logNode(harness, goal);
			expect(node?.status).toBe("active");
			expect(node?.markdownBody).toContain(`## ${status} (v2, ${goal.updatedAt})`);
			expect(node?.markdownBody).toContain("Synthetic Tactics");
			expect(node?.markdownBody).toContain("Clear the synthetic tactical stage");
		}
		expect(harness.audits).toHaveLength(statuses.length);
		expect(harness.audits.every((entry) => entry.action === "goal.notebook.log")).toBe(true);
		expect(harness.audits[0]).toMatchObject({
			actorKind: "system",
			result: "ok",
			targetKind: "goal",
			targetId: expect.any(String),
		});
	});

	test("resume-then-complete appends a second section to the existing log", async () => {
		const harness = await setupHarness();
		const created = createGoal(harness, { notebook: "synthetic-resume" });
		const attention = setGoalStatus(harness, created.id, "needs_attention", 2);
		await harness.writer.maybeWriteFallbackLog(attention);
		const completed = setGoalStatus(harness, created.id, "completed", 3);
		await harness.writer.maybeWriteFallbackLog(completed);

		const node = logNode(harness, completed);
		if (node === undefined) throw new Error("expected fallback log");
		expect(node.revision).toBe(2);
		expect(node.markdownBody).toContain(`## needs_attention (v2, ${attention.updatedAt})`);
		expect(node.markdownBody).toContain(`## completed (v3, ${completed.updatedAt})`);
		expect(revisionRows(harness, node.id)).toHaveLength(2);
	});

	test("duplicate emits for the same status and version write once", async () => {
		const harness = await setupHarness();
		const created = createGoal(harness, { notebook: "synthetic-duplicate" });
		const goal = setGoalStatus(harness, created.id, "completed", 2);
		await harness.writer.maybeWriteFallbackLog(goal);
		await harness.writer.maybeWriteFallbackLog(goal);

		const node = logNode(harness, goal);
		if (node === undefined) throw new Error("expected fallback log");
		expect(node.revision).toBe(1);
		expect(revisionRows(harness, node.id)).toHaveLength(1);
		expect(harness.audits).toHaveLength(1);
	});

	test("a model-authored entry does not suppress the fallback", async () => {
		const harness = await setupHarness();
		const created = createGoal(harness, { notebook: "synthetic-model-log" });
		const goal = setGoalStatus(harness, created.id, "failed", 2);
		if (goal.notebookKey === null) throw new Error("synthetic goal has no notebook key");
		await harness.memory.vfs.patch({
			actorId: goal.id,
			actorKind: "agent",
			content: "# Synthetic model notes\n\n- Tried the left route.",
			operation: "create",
			path: `/projects/${notebookProjectOwnerId(goal.notebookKey)}/log/${goal.id}.md`,
			sessionId: goal.sessionId,
		});
		await harness.writer.maybeWriteFallbackLog(goal);

		const node = logNode(harness, goal);
		if (node === undefined) throw new Error("expected fallback log");
		expect(node.revision).toBe(2);
		expect(node.markdownBody).toContain("# Synthetic model notes");
		expect(node.markdownBody).toContain("## failed (v2,");
		const fallback = revisionRows(harness, node.id).find(
			(row) => row.actorId === `goal-log:${goal.id}:failed:v2`,
		);
		expect(fallback?.actorKind).toBe("system");
	});

	test("non-admin-owned Goals write nothing", async () => {
		const harness = await setupHarness();
		const created = createGoal(harness, {
			notebook: "synthetic-non-admin",
			ownerIsAdmin: false,
		});
		const goal = setGoalStatus(harness, created.id, "completed", 2);
		await harness.writer.maybeWriteFallbackLog(goal);
		expect(logNode(harness, goal)).toBeUndefined();
		expect(harness.audits).toHaveLength(0);
	});

	test("memory disabled writes nothing and never throws", async () => {
		const harness = await setupHarness();
		await harness.policy.update({ policy: { memoryEnabled: false }, scope: "global" });
		const created = createGoal(harness, { notebook: "synthetic-memory-disabled" });
		const goal = setGoalStatus(harness, created.id, "completed", 2);
		await expect(harness.writer.maybeWriteFallbackLog(goal)).resolves.toBeUndefined();
		expect(logNode(harness, goal)).toBeUndefined();
		expect(harness.audits).toHaveLength(0);
	});

	test("startup sweep recovers a missing settled log and is a no-op when repeated", async () => {
		const harness = await setupHarness();
		const created = createGoal(harness, { notebook: "synthetic-startup" });
		const goal = setGoalStatus(harness, created.id, "completed", 2);
		const oldCreated = createGoal(harness, { notebook: "synthetic-startup-old" });
		const oldGoal = setGoalStatus(
			harness,
			oldCreated.id,
			"completed",
			2,
			new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
		);
		const runner = new GoalRunner({
			adapters: new GoalAdapterRegistry(),
			modelPort: {
				async runGoalTurn() {
					throw new Error("model should not run during startup sweep");
				},
			},
			notifier: new GoalNotifier({
				port: {
					async notifyParent() {},
				},
				repo: harness.repo,
			}),
			onSettledGoal: (settled) => harness.writer.maybeWriteFallbackLog(settled),
			repo: harness.repo,
		});
		await runner.recoverOnStartup();
		const first = logNode(harness, goal);
		if (first === undefined) throw new Error("expected startup fallback log");
		expect(revisionRows(harness, first.id)).toHaveLength(1);
		expect(logNode(harness, oldGoal)).toBeUndefined();

		await runner.recoverOnStartup();
		const second = logNode(harness, goal);
		if (second === undefined) throw new Error("expected startup fallback log");
		expect(second.revision).toBe(1);
		expect(revisionRows(harness, second.id)).toHaveLength(1);
	});

	test("the goal update sink fires the writer only for the four settled statuses", async () => {
		const harness = await setupHarness();
		const base = createGoal(harness, { notebook: "synthetic-sink" });
		const calls: GoalStatus[] = [];
		const sink = createGoalUpdateSink({
			hooks: { emitDetached() {} },
			log: logger,
			writer: {
				maybeWriteFallbackLog: async (goal) => {
					calls.push(goal.status);
				},
			},
		});
		const statuses: readonly GoalStatus[] = [
			"pending",
			"running",
			"waiting",
			"paused",
			"needs_attention",
			"completed",
			"failed",
			"cancelling",
			"cancelled",
		];
		for (const status of statuses) sink({ ...base, status });
		expect(calls).toEqual(["needs_attention", "completed", "failed", "cancelled"]);
	});
});
