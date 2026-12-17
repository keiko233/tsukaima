import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goalBudgetSchema, goalStopPolicySchema, type GoalRecord } from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { notebookProjectOwnerId } from "../src/services/goals/goal-notebook-key.ts";
import { GoalNotebookNudger } from "../src/services/goals/goal-notebook-nudger.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalToolActivityBus } from "../src/services/goals/goal-tool-activity.ts";
import { MemoryService } from "../src/services/memory-service.ts";
import type { NotebookPatchedEvent } from "../src/services/memory/types.ts";
import { NotebookWriteDenied } from "../src/services/memory/vfs/notebook-writes.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error", target: "tsukaima::test::goal-nudge" });

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

function setupNudger(initialThreshold = 2) {
	const activity = new GoalToolActivityBus();
	const audits: AuditEntry[] = [];
	let threshold = initialThreshold;
	const nudger = new GoalNotebookNudger({
		activity,
		audit: async (entry) => {
			audits.push(entry);
		},
		threshold: () => threshold,
	});
	return {
		activity,
		audits,
		dispose: () => nudger.dispose(),
		nudger,
		setThreshold: (value: number) => {
			threshold = value;
		},
	};
}

function finishTool(
	activity: GoalToolActivityBus,
	toolName: string,
	conversationId = "goal:goal-1",
): void {
	activity.emit({ conversationId, phase: "finished", toolName });
}

describe("GoalNotebookNudger", () => {
	test("arms once at the threshold, consumes once, emits an audit entry, and starts a new window", () => {
		const { activity, audits, dispose, nudger } = setupNudger(2);
		try {
			activity.emit({ conversationId: "goal:goal-1", phase: "started", toolName: "device_act" });
			finishTool(activity, "device_observe");
			expect(nudger.consumeNudge("goal:goal-1")).toBeUndefined();
			finishTool(activity, "device_act");
			finishTool(activity, "device_a11y");
			expect(nudger.consumeNudge("goal:goal-1")).toContain("mem_patch");
			expect(nudger.consumeNudge("goal:goal-1")).toBeUndefined();
			expect(audits).toHaveLength(1);
			expect(audits[0]).toMatchObject({
				action: "goal.notebook.nudge",
				actorKind: "system",
				targetId: "goal-1",
				targetKind: "goal",
			});

			finishTool(activity, "device_act");
			expect(nudger.consumeNudge("goal:goal-1")).toBeUndefined();
			finishTool(activity, "device_act");
			expect(nudger.consumeNudge("goal:goal-1")).toContain("pitfalls.md");
		} finally {
			dispose();
		}
	});

	test("does not count memory tool calls and only resets through a confirmed notebook patch", () => {
		const { activity, dispose, nudger } = setupNudger(2);
		try {
			for (const toolName of ["memory.patch", "mem_patch", "memory_save", "memory.patch"]) {
				finishTool(activity, toolName);
			}
			expect(nudger.consumeNudge("goal:goal-1")).toBeUndefined();

			finishTool(activity, "device_act");
			nudger.noteNotebookPatched("goal:goal-1");
			finishTool(activity, "device_observe");
			expect(nudger.consumeNudge("goal:goal-1")).toBeUndefined();
			finishTool(activity, "device_act");
			expect(nudger.consumeNudge("goal:goal-1")).toBeDefined();
			finishTool(activity, "device_act");
			nudger.noteNotebookPatched("goal:goal-1");
			expect(nudger.consumeNudge("goal:goal-1")).toBeUndefined();
		} finally {
			dispose();
		}
	});

	test("zero disables the nudge, forget drops a window, and restart loses only its counters", () => {
		const first = setupNudger(0);
		try {
			finishTool(first.activity, "device_act");
			finishTool(first.activity, "device_act");
			expect(first.nudger.consumeNudge("goal:goal-1")).toBeUndefined();
			first.setThreshold(1);
			finishTool(first.activity, "device_act");
			expect(first.nudger.consumeNudge("goal:goal-1")).toBeDefined();

			first.setThreshold(1);
			finishTool(first.activity, "device_act");
			first.setThreshold(0);
			expect(first.nudger.consumeNudge("goal:goal-1")).toBeUndefined();

			first.setThreshold(1);
			first.nudger.noteNotebookPatched("goal:goal-1");
			finishTool(first.activity, "device_act");
			first.nudger.forget("goal:goal-1");
			expect(first.nudger.consumeNudge("goal:goal-1")).toBeUndefined();
			finishTool(first.activity, "device_act");
			expect(first.nudger.consumeNudge("goal:goal-1")).toBeDefined();
		} finally {
			first.dispose();
		}

		const counts = setupNudger(2);
		try {
			finishTool(counts.activity, "device_act");
			counts.dispose();
			const restarted = new GoalNotebookNudger({
				activity: counts.activity,
				threshold: () => 2,
			});
			finishTool(counts.activity, "device_act");
			expect(restarted.consumeNudge("goal:goal-1")).toBeUndefined();
			finishTool(counts.activity, "device_act");
			expect(restarted.consumeNudge("goal:goal-1")).toBeDefined();
			restarted.dispose();
		} finally {
			counts.dispose();
		}
	});
});

async function setupMemory() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-goal-nudge-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const policy = new ConversationPolicyService({
		database: () => database,
		host: () => undefined,
		logger,
	});
	const patched: NotebookPatchedEvent[] = [];
	const memory = new MemoryService({
		database: () => database,
		logger,
		onNotebookPatched: (event) => {
			patched.push(event);
		},
		policyService: policy,
	});
	const repo = new GoalRepository(() => database);
	return { database, memory, patched, repo };
}

function createAdminGoal(repo: GoalRepository): GoalRecord {
	return repo.create({
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: goalBudgetSchema.parse({}),
		checklist: [],
		constraints: [],
		objective: "Maintain a synthetic notebook",
		ownership: {
			originChatKind: "webui",
			ownerDisplayName: "Test Admin",
			ownerIsAdmin: true,
			ownerPlatformId: "admin-10001",
			ownerUserId: "user-10001",
		},
		parentChatObjectId: null,
		parentSessionId: null,
		stage: "initializing",
		stopPolicy: goalStopPolicySchema.parse({}),
		targetId: null,
		title: "Synthetic notebook Goal",
	}).goal;
}

describe("notebook patch notification", () => {
	test("calls onNotebookPatched only after a successful non-system notebook write", async () => {
		const { database, memory, patched, repo } = await setupMemory();
		try {
			const goal = createAdminGoal(repo);
			if (goal.notebookKey === null) throw new Error("synthetic Goal notebook key missing");
			const ownerId = notebookProjectOwnerId(goal.notebookKey);
			const successful = await memory.vfs.patch({
				actorKind: "agent",
				content: "# Synthetic Stage Notes\n\n- Tap coordinate 42,84.\n",
				operation: "create",
				path: `/projects/${ownerId}/ui/stage.md`,
				sessionId: goal.sessionId,
			});
			expect(successful.scope).toBe("project");
			expect(successful.status).toBe("active");
			expect(patched).toEqual([{ goalId: goal.id, ownerId, sessionId: goal.sessionId }]);

			patched.length = 0;
			await expect(
				memory.vfs.patch({
					content: "# Denied\n",
					operation: "create",
					path: "/global/synthetic-denied.md",
					sessionId: goal.sessionId,
				}),
			).rejects.toBeInstanceOf(NotebookWriteDenied);
			expect(patched).toHaveLength(0);

			await expect(
				memory.vfs.patch({
					newText: "replacement",
					oldText: "missing text",
					operation: "replace_text",
					path: `/projects/${ownerId}/strategy/missing.md`,
					sessionId: goal.sessionId,
				}),
			).rejects.toThrow(/not found/i);
			expect(patched).toHaveLength(0);

			const systemWrite = await memory.vfs.patch({
				actorKind: "system",
				content: "# Synthetic System Log\n",
				operation: "create",
				path: `/projects/${ownerId}/log/system.md`,
				sessionId: goal.sessionId,
			});
			expect(systemWrite.status).toBe("active");
			expect(patched).toHaveLength(0);
		} finally {
			database.$client.close();
		}
	});
});
