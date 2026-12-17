import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceObservationResult } from "@tsukaima/contracts";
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
import { GoalAdapterRegistry, WorkflowGoalAdapter } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-watcher-"));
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
	platformId: "demo-owner-1",
	sessionId: "private:demo-chat",
	userId: "user-demo-owner",
};

function makeFramePort(frames: () => string): DeviceGoalPort {
	return {
		async emergencyStop() {},
		hasTarget: () => true,
		async observe(targetId: string): Promise<DeviceObservationResult> {
			return {
				activeApp: { packageName: "demo.app", title: "Demo App" },
				capturedAtMs: Date.now(),
				compactTree: "demo-tree",
				frame: {
					base64Data: Buffer.from(frames()).toString("base64"),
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
}

function createHarness(
	db: TsukaimaDatabase,
	runGoalTurn: (input: { readonly prompt: string; readonly turn: number }) => Promise<{
		readonly text: string;
	}>,
	options?: { readonly frameFactory?: () => string },
) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	let frameCounter = 0;
	const frameFactory = options?.frameFactory ?? (() => `synthetic-frame-${++frameCounter}`);
	adapters.register(new WorkflowGoalAdapter());
	adapters.register(new DeviceGoalAdapter(() => makeFramePort(frameFactory)));
	const notifier = new GoalNotifier({ repo });
	let turn = 0;
	const runner = new GoalRunner({
		adapters,
		modelPort: {
			async runGoalTurn({ prompt }) {
				turn += 1;
				return runGoalTurn({ prompt, turn });
			},
		},
		notifier,
		repo,
	});
	const service = new GoalService({ adapters, notifier, repo, runner });
	return { notifier, repo, runner, service };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for condition");
}

describe("Goal watcher wakeup race prevention", () => {
	test("does not lose watcher.triggered when it fires while a step is still running before GOAL_WAIT", async () => {
		const db = await createTestDatabase();
		try {
			const prompts: string[] = [];
			let turn1Entered!: () => void;
			let releaseTurn1!: () => void;
			const turn1Started = new Promise<void>((resolve) => {
				turn1Entered = resolve;
			});
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve;
			});

			const { repo, service } = createHarness(db, async ({ prompt, turn }) => {
				prompts.push(prompt);
				if (turn === 1) {
					turn1Entered();
					await turn1Gate;
					return { text: "GOAL_WAIT: Waiting for transition watcher" };
				}
				return { text: "GOAL_DONE: Continued after watcher fired" };
			});

			const created = await service.startGoal(demoOwner, {
				adapterKind: "device",
				budget: { maxIdleMs: 240_000 },
				objective: "Wait for screen transition and finish",
				targetId: "linux:demo:remote",
			});

			await turn1Started;
			expect(repo.get(created.goalId)!.status).toBe("running");

			// Edge watcher fires BEFORE the LLM finishes replying GOAL_WAIT:
			await service.handleExternalEvent({
				eventSeq: 1,
				goalId: created.goalId,
				kind: "watcher.triggered",
				payload: {
					detail: "frame_delta=0.0413 >= threshold=0.0200",
					occurredAtMs: 1_700_000_001_000,
					watcherId: "watch-demo-1",
				},
				targetId: "linux:demo:remote",
			});

			// Now the LLM finishes turn 1 with GOAL_WAIT:
			releaseTurn1();

			// Goal must wake immediately for turn 2 instead of parking for 240s maxIdleMs.
			await waitFor(() => repo.get(created.goalId)!.status === "completed");
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toContain("Wakeup events since last step:");
			expect(prompts[1]).toContain(
				"watcher.triggered watcherId=watch-demo-1 target=linux:demo:remote: frame_delta=0.0413 >= threshold=0.0200",
			);

			const waitingEvents = repo
				.listEvents(created.goalId)
				.filter((event) => event.eventType === "waiting");
			expect(waitingEvents).toHaveLength(1);
			expect(waitingEvents[0]!.payload.immediateWakeup).toBe(true);
			expect(typeof waitingEvents[0]!.payload.nextRunAt).toBe("string");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("passes watcher detail into the next turn when watcher triggers while waiting and keeps idempotency", async () => {
		const db = await createTestDatabase();
		try {
			const prompts: string[] = [];
			const { repo, service } = createHarness(db, async ({ prompt, turn }) => {
				prompts.push(prompt);
				if (turn === 1) return { text: "GOAL_WAIT: Waiting for screen change" };
				return { text: "GOAL_WAIT: Waiting again" };
			});

			const created = await service.startGoal(demoOwner, {
				adapterKind: "device",
				budget: { maxIdleMs: 240_000 },
				objective: "Wake on watcher while parked",
				targetId: "linux:demo:remote",
			});
			await waitFor(() => prompts.length === 1 && repo.get(created.goalId)!.status === "waiting");

			const watcherEvent = {
				eventSeq: 7,
				goalId: created.goalId,
				kind: "watcher.triggered" as const,
				payload: {
					detail: "roi_luma=210.5 gt threshold=120.0",
					occurredAtMs: 1_700_000_002_000,
					watcherId: "watch-luma-1",
				},
				targetId: "linux:demo:remote",
			};
			await service.handleExternalEvent(watcherEvent);
			await waitFor(() => prompts.length === 2 && repo.get(created.goalId)!.status === "waiting");
			expect(prompts[1]).toContain(
				"watcher.triggered watcherId=watch-luma-1 target=linux:demo:remote: roi_luma=210.5 gt threshold=120.0",
			);

			// Duplicate delivery must not trigger a third turn.
			await service.handleExternalEvent(watcherEvent);
			await Bun.sleep(40);
			expect(prompts).toHaveLength(2);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("clears pending wakeups when a running step finishes with needs_attention or complete", async () => {
		const db = await createTestDatabase();
		try {
			const prompts: string[] = [];
			let turn1Entered!: () => void;
			let releaseTurn1!: () => void;
			const turn1Started = new Promise<void>((resolve) => {
				turn1Entered = resolve;
			});
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve;
			});

			const { repo, service } = createHarness(db, async ({ prompt, turn }) => {
				prompts.push(prompt);
				if (turn === 1) {
					turn1Entered();
					await turn1Gate;
					return { text: "GOAL_ATTENTION: Need user check" };
				}
				return { text: "GOAL_DONE: Resumed cleanly" };
			});

			const created = await service.startGoal(demoOwner, {
				adapterKind: "device",
				objective: "Stop cleanly even if watcher fires mid-turn",
				targetId: "linux:demo:remote",
			});

			await turn1Started;
			await service.handleExternalEvent({
				eventSeq: 1,
				goalId: created.goalId,
				kind: "watcher.triggered",
				payload: {
					detail: "stale trigger",
					occurredAtMs: 1_700_000_003_000,
					watcherId: "watch-stale",
				},
				targetId: "linux:demo:remote",
			});
			releaseTurn1();

			await waitFor(() => repo.get(created.goalId)!.status === "needs_attention");
			await Bun.sleep(40);
			expect(prompts).toHaveLength(1);

			// Manual resume later must not carry the stale pre-attention watcher event.
			await service.resumeGoal(demoOwner, { goalId: created.goalId });
			await waitFor(() => repo.get(created.goalId)!.status === "completed");
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).not.toContain("watch-stale");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("does not strand a waiting Goal when a steer arrives during a running step before GOAL_WAIT", async () => {
		const db = await createTestDatabase();
		try {
			const prompts: string[] = [];
			let turn1Entered!: () => void;
			let releaseTurn1!: () => void;
			const turn1Started = new Promise<void>((resolve) => {
				turn1Entered = resolve;
			});
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve;
			});

			const { repo, service } = createHarness(db, async ({ prompt, turn }) => {
				prompts.push(prompt);
				if (turn === 1) {
					turn1Entered();
					await turn1Gate;
					return { text: "GOAL_WAIT: Waiting on external event" };
				}
				return { text: "GOAL_DONE: Handled steer" };
			});

			const created = await service.startGoal(demoOwner, {
				adapterKind: "workflow",
				budget: { maxIdleMs: 240_000 },
				objective: "Wait then receive steer",
			});

			await turn1Started;
			await service.sendToGoal(demoOwner, {
				goalId: created.goalId,
				message: "Proceed immediately",
				mode: "steer",
			});
			releaseTurn1();

			await waitFor(() => repo.get(created.goalId)!.status === "completed");
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toContain("[steer] Proceed immediately");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("persists immediate nextRunAt so startup recovery wakes immediately after a mid-step watcher", async () => {
		const db = await createTestDatabase();
		try {
			let turn1Entered!: () => void;
			let releaseTurn1!: () => void;
			const turn1Started = new Promise<void>((resolve) => {
				turn1Entered = resolve;
			});
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve;
			});

			const first = createHarness(db, async ({ turn }) => {
				if (turn === 1) {
					turn1Entered();
					await turn1Gate;
					return { text: "GOAL_WAIT: Waiting for watcher" };
				}
				// Simulate process shutdown before turn 2 runs
				await new Promise(() => {});
				return { text: "GOAL_DONE: unreachable" };
			});

			const created = await first.service.startGoal(demoOwner, {
				adapterKind: "device",
				budget: { maxIdleMs: 240_000 },
				objective: "Survive restart right after immediate wakeup transition",
				targetId: "linux:demo:remote",
			});

			await turn1Started;
			await first.service.handleExternalEvent({
				eventSeq: 1,
				goalId: created.goalId,
				kind: "watcher.triggered",
				payload: {
					detail: "frame_delta=0.1000 >= threshold=0.0200",
					occurredAtMs: 1_700_000_004_000,
					watcherId: "watch-restart",
				},
				targetId: "linux:demo:remote",
			});

			// Prevent the scheduled immediate timer from executing before shutdown by overriding schedule
			const origSchedule = first.runner.schedule.bind(first.runner);
			let capturedDelay: number | undefined;
			first.runner.schedule = (_goalId: string, delayMs?: number) => {
				capturedDelay = delayMs;
			};
			releaseTurn1();
			await waitFor(() => first.repo.get(created.goalId)!.status === "waiting");
			expect(capturedDelay).toBe(0);
			const parked = first.repo.get(created.goalId)!;
			expect(parked.nextRunAt).not.toBeNull();
			first.runner.schedule = origSchedule;
			await first.service.stop();

			// Restart with a fresh runner: recoverOnStartup must run immediately instead of idling 240s.
			const second = createHarness(db, async () => ({ text: "GOAL_DONE: Recovered immediately" }));
			await second.service.start();
			await waitFor(() => second.repo.get(created.goalId)!.status === "completed");
			await second.service.stop();
		} finally {
			db.$client.close();
		}
	});
});
