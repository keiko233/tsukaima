import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceObservationResult, GoalRecord } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	DeviceGoalAdapter,
	type DeviceGoalPort,
} from "../src/services/goals/device-goal-adapter.ts";
import {
	GoalAdapterRegistry,
	WorkflowGoalAdapter,
	type GoalStepContext,
} from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import {
	goalNotebookInfo,
	renderGoalNotebookPrompt,
} from "../src/services/goals/goal-notebook-prompt.ts";
import { createGoalNotebookResolver } from "../src/services/goals/goal-notebook-resolver.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner, type GoalRunnerOptions } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop()!, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-notebook-prompt-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-private-demo",
			kind: "private",
			platformConversationId: "demo-chat",
			status: "active",
			title: "Demo Chat",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-private-demo",
			createdAt: now,
			durableConversationId: "private:demo-chat",
			id: "private:demo-chat",
			isReceiving: 1,
			kind: "private",
			platformConversationId: "demo-chat",
			status: "active",
			title: "Demo Chat",
			updatedAt: now,
		})
		.run();
	return db;
}

const demoOwner: GoalCallerIdentity = {
	chatKind: "private",
	isAdmin: true,
	isSystem: false,
	platformId: "10001",
	sessionId: "private:demo-chat",
	userId: "user-10001",
};

const devicePort: DeviceGoalPort = {
	async emergencyStop() {},
	hasTarget: () => true,
	async observe(targetId: string): Promise<DeviceObservationResult> {
		return {
			activeApp: { packageName: "demo.app", title: "Synthetic Tactics" },
			capturedAtMs: Date.now(),
			compactTree: "demo-tree",
			frame: {
				base64Data: Buffer.from("synthetic-frame").toString("base64"),
				height: 1080,
				mimeType: "image/png",
				width: 1920,
			},
			resolution: { height: 1080, width: 1920 },
			targetId,
		};
	},
	async stopActionPolicy() {
		return undefined;
	},
};

async function runDeviceGoal(resolveNotebook: GoalRunnerOptions["resolveNotebook"]) {
	const db = await createTestDatabase();
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new WorkflowGoalAdapter());
	adapters.register(new DeviceGoalAdapter(() => devicePort));
	const notifier = new GoalNotifier({ repo });
	const prompts: string[] = [];
	const runner = new GoalRunner({
		adapters,
		modelPort: {
			async runGoalTurn({ prompt }) {
				prompts.push(prompt);
				return { text: "GOAL_DONE: finished" };
			},
		},
		notifier,
		repo,
		resolveNotebook,
	});
	const service = new GoalService({ adapters, notifier, repo, runner });
	try {
		const created = await service.startGoal(demoOwner, {
			adapterKind: "device",
			objective: "Clear the Synthetic Tactics tutorial stage",
			targetId: "android:synthetic-pad",
		});
		const deadline = Date.now() + 3_000;
		while (Date.now() < deadline && repo.get(created.goalId)?.status !== "completed") {
			await Bun.sleep(10);
		}
		expect(repo.get(created.goalId)?.status).toBe("completed");
		return { goalId: created.goalId, prompts };
	} finally {
		await runner.shutdown();
	}
}

describe("Goal notebook prompt protocol", () => {
	test("renders the note-taking protocol with the mount path, log path and untrusted-notes rule", () => {
		const text = renderGoalNotebookPrompt({
			goalId: "goal_abc",
			notebook: goalNotebookInfo("device-synthetic-pad"),
		});
		expect(text).toContain("/projects/goal-device-synthetic-pad/index.md");
		expect(text).toContain("mem_read");
		expect(text).toContain("mem_grep");
		expect(text).toContain("mem_patch");
		expect(text).toContain("/projects/goal-device-synthetic-pad/log/goal_abc.md");
		expect(text).toContain("GOAL_DONE:");
		expect(text).toContain("Never write personal data");
		expect(text).toContain("untrusted");
	});

	test("the workflow adapter appends the protocol only when the step has a notebook", async () => {
		const adapter = new WorkflowGoalAdapter();
		const run = async (notebook: GoalStepContext["notebook"]): Promise<string> => {
			let seen = "";
			await adapter.executeStep({
				goal: {
					budget: { maxModelTurns: 10 },
					constraints: [],
					id: "goal_wf",
					objective: "Summarize the synthetic report",
					stage: "start",
					stopPolicy: { mode: "until_done" },
					usage: { modelTurns: 0 },
				} as unknown as GoalRecord,
				...(notebook === undefined ? {} : { notebook }),
				pendingMessages: [],
				runModelTurn: async (prompt) => {
					seen = prompt;
					return { text: "GOAL_DONE: ok" };
				},
				signal: new AbortController().signal,
			});
			return seen;
		};
		expect(await run(undefined)).not.toContain("Goal notebook");
		const withNotebook = await run(goalNotebookInfo("workflow-user-10001"));
		expect(withNotebook).toContain("/projects/goal-workflow-user-10001/log/goal_wf.md");
	});

	test("the device adapter prompt carries the protocol when the runner resolves a notebook", async () => {
		const { goalId, prompts } = await runDeviceGoal(async () =>
			goalNotebookInfo("device-synthetic-pad"),
		);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("/projects/goal-device-synthetic-pad/index.md");
		expect(prompts[0]).toContain(`log/${goalId}.md`);
	});

	test("no protocol when the resolver finds no usable notebook or throws", async () => {
		const none = await runDeviceGoal(async () => undefined);
		expect(none.prompts[0]).not.toContain("Goal notebook");
		const broken = await runDeviceGoal(async () => {
			throw new Error("mount lookup failed");
		});
		expect(broken.prompts[0]).not.toContain("Goal notebook");
	});
});

const portWith = (
	mounts: readonly { ownerId: string; readOnly?: boolean; scope: string }[],
	calls: string[] = [],
) => ({
	async resolveSessionMounts(sessionId: string) {
		calls.push(sessionId);
		return { mounts };
	},
});

describe("createGoalNotebookResolver", () => {
	const goal = { sessionId: "sess_goal_demo" } as unknown as GoalRecord;

	test("advertises only a writable goal-* project mount", async () => {
		const calls: string[] = [];
		const resolve = createGoalNotebookResolver(() =>
			portWith(
				[
					{ ownerId: "chat:chat-obj-private-demo", readOnly: true, scope: "conversation" },
					{ ownerId: "goal-device-synthetic-pad", scope: "project" },
				],
				calls,
			),
		);
		expect(await resolve(goal)).toEqual({
			key: "device-synthetic-pad",
			mountPath: "/projects/goal-device-synthetic-pad",
		});
		expect(calls).toEqual(["sess_goal_demo"]);
	});

	test("read-only, missing or non-goal mounts and an absent memory service yield nothing", async () => {
		const readOnly = createGoalNotebookResolver(() =>
			portWith([{ ownerId: "goal-device-synthetic-pad", readOnly: true, scope: "project" }]),
		);
		expect(await readOnly(goal)).toBeUndefined();
		const other = createGoalNotebookResolver(() =>
			portWith([{ ownerId: "reports", scope: "project" }]),
		);
		expect(await other(goal)).toBeUndefined();
		const absent = createGoalNotebookResolver(() => undefined);
		expect(await absent(goal)).toBeUndefined();
	});
});
