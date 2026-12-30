import { afterEach, describe, expect, test } from "bun:test";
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
import { GoalRunner, type GoalModelTurnPort } from "../src/services/goals/goal-runner.ts";
import { GoalService, GoalServiceError } from "../src/services/goals/goal-service.ts";
import { createGoalToolsExtension } from "../src/services/goals/goal-tools.ts";
import { createLogger } from "../src/logging.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goals-runtime-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-parent-1",
			kind: "webui",
			platformConversationId: "parent-1",
			status: "active",
			title: "Parent Chat",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-parent-1",
			createdAt: now,
			durableConversationId: "chat:parent-1",
			id: "chat:parent-1",
			isReceiving: 1,
			kind: "webui",
			platformConversationId: "parent-1",
			status: "active",
			title: "Parent Chat",
			updatedAt: now,
		})
		.run();
	return db;
}

const webuiAdmin: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	isSystem: false,
	platformId: "admin-1",
	sessionId: "chat:parent-1",
	userId: "user-admin-1",
};

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function buildRuntime(
	db: TsukaimaDatabase,
	modelPort: GoalModelTurnPort,
	options?: {
		readonly onNotify?: (parentSessionId: string, text: string) => void;
		readonly onSessionStarted?: (goal: GoalRecord) => void;
	},
) {
	const notifications: Array<{ readonly parentSessionId: string; readonly text: string }> = [];
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new WorkflowGoalAdapter());
	const notifier = new GoalNotifier({
		port: {
			async notifyParent(input) {
				notifications.push({ parentSessionId: input.parentSessionId, text: input.message });
				options?.onNotify?.(input.parentSessionId, input.message);
			},
		},
		repo,
	});
	const runner = new GoalRunner({ adapters, modelPort, notifier, repo });
	const service = new GoalService({
		adapters,
		notifier,
		onSessionStarted: options?.onSessionStarted,
		repo,
		runner,
	});
	return { adapters, notifications, notifier, repo, runner, service };
}

describe("Goal runtime, non-blocking tools, budgets, and recovery", () => {
	test("goal_start returns immediately without blocking parent chat and completes asynchronously via workflow adapter", async () => {
		const db = await createTestDatabase();
		try {
			let releaseModel!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseModel = resolve;
			});
			const { notifications, service } = buildRuntime(db, {
				async runGoalTurn() {
					await gate;
					return { text: "GOAL_DONE: Downloaded and indexed 42 files." };
				},
			});

			const ext = createGoalToolsExtension({
				audit: async () => {},
				logger: createLogger({ level: "error" }),
				resolveCaller: async () => webuiAdmin,
				service,
			});
			const startTool = ext.tools!.find((t) => t.name === "goal_start")!;

			const t0 = Date.now();
			const raw = await startTool.execute(
				{
					adapterKind: "workflow",
					objective: "Download and organize release assets",
					title: "Asset sync",
				},
				{ conversationId: "chat:parent-1" } as never,
				new AbortController().signal,
			);
			const elapsedMs = Date.now() - t0;
			expect(elapsedMs).toBeLessThan(150);
			const parsed = JSON.parse(raw.output[0]!.text!) as {
				goalId: string;
				ok: boolean;
				sessionId: string;
				status: string;
			};
			expect(parsed.ok).toBe(true);
			expect(parsed.status).toBe("pending");
			expect(parsed.sessionId).toStartWith("sess_goal_");

			// Release the async model turn; Goal completes and notifies parent exactly once.
			releaseModel();
			await waitFor(
				() =>
					service.getGoal(webuiAdmin, parsed.goalId).status === "completed" &&
					notifications.length === 1,
			);
			const finished = service.getGoal(webuiAdmin, parsed.goalId);
			expect(finished.summary).toContain("Downloaded and indexed 42 files");
			expect(notifications).toHaveLength(1);
			expect(notifications[0]!.parentSessionId).toBe("chat:parent-1");
			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("enforces idempotencyKey on startGoal and single active Goal conflict per targetId", async () => {
		const db = await createTestDatabase();
		try {
			const { service } = buildRuntime(db, {
				async runGoalTurn() {
					return { text: "GOAL_WAIT: Waiting for remote service" };
				},
			});

			const first = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				idempotencyKey: "idem-start-1",
				objective: "Wait for service A",
				targetId: "linux:box-a",
			});
			const replay = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				idempotencyKey: "idem-start-1",
				objective: "Wait for service A",
				targetId: "linux:box-a",
			});
			expect(first.created).toBe(true);
			expect(replay.created).toBe(false);
			expect(replay.goalId).toBe(first.goalId);

			await expect(
				service.startGoal(webuiAdmin, {
					adapterKind: "workflow",
					objective: "Competing task on same target",
					targetId: "linux:box-a",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);
			await expect(
				service.startGoal(webuiAdmin, {
					adapterKind: "workflow",
					idempotencyKey: "idem-competing-2",
					objective: "Competing task with a different idempotency key",
					targetId: "linux:box-a",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);

			expect(
				service.listGoals(webuiAdmin, { sessionId: first.sessionId }).map((goal) => goal.id),
			).toEqual([first.goalId]);
			expect(service.listGoals(webuiAdmin, { sessionId: "sess_missing" })).toEqual([]);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("handles goal_send (steer, update_objective, idempotency) and pause/resume/stop lifecycle", async () => {
		const db = await createTestDatabase();
		try {
			const prompts: string[] = [];
			const { service } = buildRuntime(db, {
				async runGoalTurn({ prompt }) {
					prompts.push(prompt);
					return { text: "GOAL_WAIT: Standing by" };
				},
			});

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				objective: "Initial objective",
			});
			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "waiting");

			const send1 = await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				idempotencyKey: "steer-1",
				message: "Switch to chapter 2",
				mode: "steer",
			});
			const send1Dup = await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				idempotencyKey: "steer-1",
				message: "Switch to chapter 2",
				mode: "steer",
			});
			expect(send1.duplicate).toBe(false);
			expect(send1Dup.duplicate).toBe(true);
			expect(send1Dup.event.seq).toBe(send1.event.seq);

			await waitFor(() => prompts.length >= 2);
			expect(prompts[1]).toContain("[steer] Switch to chapter 2");

			const objUpdate = await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				message: "New objective: collect logs only",
				mode: "update_objective",
			});
			expect(objUpdate.goal.objective).toBe("New objective: collect logs only");

			const paused = await service.pauseGoal(webuiAdmin, {
				goalId: started.goalId,
				reason: "user_pause",
			});
			expect(paused.status).toBe("paused");
			// Idempotent pause
			const pausedAgain = await service.pauseGoal(webuiAdmin, { goalId: started.goalId });
			expect(pausedAgain.status).toBe("paused");

			const resumed = await service.resumeGoal(webuiAdmin, { goalId: started.goalId });
			expect(resumed.status).toBe("waiting");

			const stopped = await service.stopGoal(webuiAdmin, {
				goalId: started.goalId,
				reason: "user_done",
			});
			expect(stopped.status).toBe("cancelled");
			// Idempotent stop
			const stoppedAgain = await service.stopGoal(webuiAdmin, { goalId: started.goalId });
			expect(stoppedAgain.status).toBe("cancelled");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("consumes steering and objective updates that arrive during a live step", async () => {
		const db = await createTestDatabase();
		try {
			let releaseFirstTurn!: () => void;
			const firstTurnGate = new Promise<void>((resolve) => {
				releaseFirstTurn = resolve;
			});
			const prompts: string[] = [];
			const { service } = buildRuntime(db, {
				async runGoalTurn({ prompt }) {
					prompts.push(prompt);
					if (prompts.length === 1) await firstTurnGate;
					return { text: "GOAL_WAIT: Standing by" };
				},
			});

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				objective: "Initial objective",
			});
			await waitFor(
				() =>
					prompts.length === 1 && service.getGoal(webuiAdmin, started.goalId).status === "running",
			);

			await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				message: "Switch to lane B",
				mode: "steer",
			});
			const updated = await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				message: "Do not fight the boss",
				mode: "update_objective",
			});
			expect(updated.goal.objective).toBe("Do not fight the boss");
			expect(updated.goal.status).toBe("running");

			releaseFirstTurn();
			await waitFor(
				() =>
					prompts.length >= 2 && service.getGoal(webuiAdmin, started.goalId).status === "waiting",
				4_000,
			);
			expect(prompts[1]).toContain("[steer] Switch to lane B");
			expect(prompts[1]).toContain("Objective: Do not fight the boss");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("initializes the dedicated Goal session before the first scheduled step", async () => {
		const db = await createTestDatabase();
		try {
			let initialized = false;
			const initializedWhenTurnStarted: boolean[] = [];
			const { service } = buildRuntime(
				db,
				{
					async runGoalTurn() {
						initializedWhenTurnStarted.push(initialized);
						return { text: "GOAL_WAIT: Waiting for session policy" };
					},
				},
				{
					onSessionStarted: () => {
						initialized = true;
					},
				},
			);

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				objective: "Wait for initialization",
			});
			await waitFor(() => initializedWhenTurnStarted.length === 1);
			expect(initializedWhenTurnStarted[0]).toBe(true);
			expect(service.getGoal(webuiAdmin, started.goalId).durableConversationId).toBe(
				`goal:${started.goalId}`,
			);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("waiting Goal without nextRunAt still enforces maxIdleMs", async () => {
		const db = await createTestDatabase();
		try {
			const { service } = buildRuntime(db, {
				async runGoalTurn() {
					return { text: "GOAL_WAIT: Waiting forever" };
				},
			});

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				budget: { maxIdleMs: 1_000 },
				objective: "Wait without a timer",
				stopPolicy: { onBudgetExhausted: "pause" },
			});
			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "waiting");
			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "paused", 3_000);
			expect(service.getGoal(webuiAdmin, started.goalId).checkpoint.lastReason).toContain(
				"max_idle_reached",
			);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("GOAL_WAIT(<delay>) schedules a self-recheck wakeup and wakes up automatically", async () => {
		const db = await createTestDatabase();
		try {
			let turn = 0;
			let capturedPrompt = "";
			const { service } = buildRuntime(db, {
				async runGoalTurn({ prompt }) {
					turn += 1;
					capturedPrompt = prompt;
					if (turn === 1) return { text: "GOAL_WAIT(120ms): Waiting on async MCP render" };
					return { text: "GOAL_DONE: Async render finished" };
				},
			});

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				budget: { maxIdleMs: 10_000 },
				objective: "Poll an async MCP job",
			});
			await waitFor(
				() => service.getGoal(webuiAdmin, started.goalId).status === "completed",
				3_000,
			);
			expect(turn).toBe(2);
			expect(capturedPrompt).toContain("do not have admin_host");
			expect(capturedPrompt).toContain("GOAL_WAIT(<delay>):");
			expect(service.getGoal(webuiAdmin, started.goalId).summary).toBe("Async render finished");

			const events = service.listEvents(webuiAdmin, started.goalId, 0, 20);
			const waitEvent = events.find((e) => e.eventType === "waiting");
			expect(waitEvent?.payload.nextRunAt).toEqual(expect.any(String));
			expect(waitEvent?.payload.reason).toBe("Waiting on async MCP render");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("retries a transient Goal notification delivery failure", async () => {
		const db = await createTestDatabase();
		try {
			const repo = new GoalRepository(() => db);
			let attempts = 0;
			const notifier = new GoalNotifier({
				port: {
					async notifyParent() {
						attempts += 1;
						if (attempts === 1) throw new Error("synthetic_delivery_failure");
					},
				},
				repo,
			});
			const created = repo.create({
				adapterKind: "workflow",
				allowedCapabilities: [],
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
				objective: "Notify once",
				ownership: {
					originChatKind: "webui",
					ownerDisplayName: "Admin",
					ownerIsAdmin: true,
					ownerPlatformId: "admin-1",
					ownerUserId: "user-admin-1",
				},
				parentChatObjectId: null,
				parentSessionId: "chat:parent-1",
				stage: "operating",
				stopPolicy: {
					mode: "complete_when_done",
					onBudgetExhausted: "pause",
					pauseOnHumanTakeover: true,
				},
				targetId: null,
				title: "Notification retry",
			}).goal;
			const running = repo.transition(created.id, created.version, { status: "running" });
			const completed = repo.transition(
				running!.goal.id,
				running!.goal.version,
				{ status: "completed" },
				{ eventType: "completed", payload: { summary: "done" } },
			);
			expect(completed?.event).toBeDefined();

			await expect(notifier.maybeNotify(completed!.goal, completed!.event!)).rejects.toThrow(
				"synthetic_delivery_failure",
			);
			const retried = await notifier.maybeNotify(repo.get(created.id)!, completed!.event!);
			expect(retried).toBe(true);
			expect(attempts).toBe(2);
		} finally {
			db.$client.close();
		}
	});

	test("open-ended Goal pauses cleanly when maxModelTurns budget is exhausted without spamming parent chat", async () => {
		const db = await createTestDatabase();
		try {
			let turnCount = 0;
			const { notifications, service } = buildRuntime(db, {
				async runGoalTurn() {
					turnCount += 1;
					return { text: `GOAL_CONTINUE: Step ${turnCount} progress` };
				},
			});

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				budget: { maxModelTurns: 2 },
				objective: "Explore freely until budget limit",
				stopPolicy: { mode: "open_ended", onBudgetExhausted: "pause" },
			});

			await waitFor(
				() =>
					service.getGoal(webuiAdmin, started.goalId).status === "paused" &&
					notifications.length === 1,
				6_000,
			);
			const paused = service.getGoal(webuiAdmin, started.goalId);
			expect(paused.usage.modelTurns).toBe(2);
			// Low-signal progress events must not spam parent chat; only budget_exhausted notifies once.
			expect(notifications).toHaveLength(1);
			expect(notifications[0]!.text).toContain("budget");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("crash recovery moves sideEffectPending running Goal to needs_attention without replaying action, and finishes cancelling Goals", async () => {
		const db = await createTestDatabase();
		try {
			const replayed: string[] = [];
			const { repo, service } = buildRuntime(db, {
				async runGoalTurn({ goal }) {
					replayed.push(goal.id);
					return { text: "GOAL_DONE: done" };
				},
			});

			// Seed three Goals directly in crash-interrupted states
			const ownership = {
				originChatKind: "webui",
				ownerDisplayName: "Admin",
				ownerIsAdmin: true,
				ownerPlatformId: "admin-1",
				ownerUserId: "user-admin-1",
			};
			const gSideEffect = repo.create({
				adapterKind: "workflow",
				allowedCapabilities: [],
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
				objective: "Mutating step interrupted",
				ownership,
				parentChatObjectId: null,
				parentSessionId: "chat:parent-1",
				stage: "operating",
				stopPolicy: {
					mode: "complete_when_done",
					onBudgetExhausted: "pause",
					pauseOnHumanTakeover: true,
				},
				targetId: null,
				title: "Interrupted action",
			}).goal;
			repo.transition(gSideEffect.id, gSideEffect.version, {
				checkpoint: {
					lastReason: "clicking_confirm",
					sideEffectPending: true,
					updatedAt: new Date().toISOString(),
				},
				status: "running",
			});

			const gCancelling = repo.create({
				adapterKind: "workflow",
				allowedCapabilities: [],
				budget: gSideEffect.budget,
				checklist: [],
				constraints: [],
				objective: "Cancelling before crash",
				ownership,
				parentChatObjectId: null,
				parentSessionId: "chat:parent-1",
				stage: "cancelling",
				stopPolicy: gSideEffect.stopPolicy,
				targetId: null,
				title: "Cancelling goal",
			}).goal;
			repo.transition(gCancelling.id, gCancelling.version, { status: "cancelling" });

			await service.start();

			expect(repo.get(gSideEffect.id)!.status).toBe("needs_attention");
			expect(repo.get(gSideEffect.id)!.failureReason).toBe("unknown_action_outcome_after_restart");
			expect(repo.get(gCancelling.id)!.status).toBe("cancelled");
			// Neither goal was auto-replayed into the model.
			expect(replayed).toEqual([]);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});
});
