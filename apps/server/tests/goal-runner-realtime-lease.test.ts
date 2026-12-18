import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalRecord } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { GoalAdapterRegistry, WorkflowGoalAdapter } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner, type GoalTargetLeasePort } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";

const TARGET_ID = "linux:demo:target";

const ADMIN: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	isSystem: false,
	platformId: "admin-synthetic-1",
	sessionId: "chat:parent-synthetic-1",
	userId: "user-synthetic-1",
};

async function createTestDatabase(): Promise<{
	readonly db: TsukaimaDatabase;
	readonly dir: string;
}> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-reallease-"));
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-parent-synthetic-1",
			kind: "webui",
			platformConversationId: "parent-synthetic-1",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-parent-synthetic-1",
			createdAt: now,
			durableConversationId: "chat:parent-synthetic-1",
			id: "chat:parent-synthetic-1",
			isReceiving: 1,
			kind: "webui",
			platformConversationId: "parent-synthetic-1",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	return { db, dir };
}

function buildRuntime(
	db: TsukaimaDatabase,
	options?: {
		readonly now?: (() => number) | undefined;
		readonly replies?: readonly string[] | undefined;
		readonly targetLease?: GoalTargetLeasePort | undefined;
	},
) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new WorkflowGoalAdapter());
	const notifier = new GoalNotifier({ repo });
	const modelTurns: GoalRecord[] = [];
	const replies = options?.replies ?? ["GOAL_DONE: synthetic deferred completion"];
	const runner = new GoalRunner({
		adapters,
		modelPort: {
			async runGoalTurn({ goal }) {
				modelTurns.push(goal);
				const reply = replies[Math.min(modelTurns.length - 1, replies.length - 1)];
				return { text: reply ?? "GOAL_DONE: synthetic fallback completion" };
			},
		},
		notifier,
		repo,
		...(options?.now === undefined ? {} : { now: options.now }),
		...(options?.targetLease === undefined ? {} : { targetLease: options.targetLease }),
	});
	const service = new GoalService({ adapters, notifier, repo, runner });
	return { modelTurns, repo, runner, service };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for condition");
}

async function withRuntime(
	options: Parameters<typeof buildRuntime>[1],
	run: (runtime: ReturnType<typeof buildRuntime>, db: TsukaimaDatabase) => Promise<void>,
): Promise<void> {
	const { db, dir } = await createTestDatabase();
	const runtime = buildRuntime(db, options);
	try {
		await run(runtime, db);
	} finally {
		await runtime.service.stop();
		db.$client.close();
		await rm(dir, { force: true, recursive: true });
	}
}

describe("GoalRunner realtime target lease deferral", () => {
	test("defers a pending Goal while the target lease is held and resumes after release", async () => {
		let locked = true;
		const leaseChecks: string[] = [];
		await withRuntime(
			{
				targetLease: {
					isLockedByRealtime(targetId) {
						leaseChecks.push(targetId);
						return locked && targetId === TARGET_ID;
					},
				},
			},
			async ({ modelTurns, repo, service }) => {
				const started = await service.startGoal(ADMIN, {
					adapterKind: "workflow",
					budget: { maxIdleMs: 60_000 },
					objective: "Synthetic target-bound realtime deferral",
					targetId: TARGET_ID,
				});

				await Bun.sleep(120);
				expect(modelTurns).toHaveLength(0);
				expect(repo.get(started.goalId)?.status).toBe("pending");
				expect(leaseChecks).toContain(TARGET_ID);

				locked = false;
				await waitFor(() => modelTurns.length === 1);
				await waitFor(() => repo.get(started.goalId)?.status === "completed");
				expect(modelTurns[0]?.targetId).toBe(TARGET_ID);
			},
		);
	});

	test("keeps a waiting Goal out of running while locked and resumes cleanly after release", async () => {
		let locked = false;
		await withRuntime(
			{
				replies: [
					"GOAL_WAIT: synthetic watcher wait",
					"GOAL_DONE: resumed after realtime lease release",
				],
				targetLease: {
					isLockedByRealtime: (targetId) => locked && targetId === TARGET_ID,
				},
			},
			async ({ modelTurns, repo, runner, service }) => {
				const started = await service.startGoal(ADMIN, {
					adapterKind: "workflow",
					budget: { maxIdleMs: 600_000 },
					objective: "Synthetic waiting goal",
					targetId: TARGET_ID,
				});
				await waitFor(
					() => modelTurns.length === 1 && repo.get(started.goalId)?.status === "waiting",
				);

				locked = true;
				await runner.runBoundedStep(started.goalId);
				expect(repo.get(started.goalId)?.status).toBe("waiting");
				await Bun.sleep(80);
				expect(modelTurns).toHaveLength(1);

				locked = false;
				await waitFor(() => modelTurns.length === 2);
				await waitFor(() => repo.get(started.goalId)?.status === "completed");
			},
		);
	});

	test("reschedules with 250 ms instead of a 0 ms idle spin when the idle deadline has passed", async () => {
		const fixedNow = Date.now() + 60_000;
		await withRuntime(
			{
				now: () => fixedNow,
				targetLease: { isLockedByRealtime: () => true },
			},
			async ({ modelTurns, repo, runner, service }) => {
				const delays: number[] = [];
				const originalSchedule = runner.schedule.bind(runner);
				runner.schedule = (goalId, delayMs = 0) => {
					delays.push(delayMs);
					originalSchedule(goalId, delayMs);
				};

				const started = await service.startGoal(ADMIN, {
					adapterKind: "workflow",
					budget: { maxIdleMs: 1_000 },
					objective: "Synthetic idle-expired goal",
					targetId: TARGET_ID,
				});

				await waitFor(() => delays.includes(250));
				await Bun.sleep(80);
				expect(delays.filter((delayMs) => delayMs === 0)).toHaveLength(1);
				expect(delays).toContain(250);
				expect(modelTurns).toHaveLength(0);
				expect(repo.get(started.goalId)?.status).toBe("pending");
			},
		);
	});
});
