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
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier, formatGoalNotification } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { GoalService, GoalServiceError } from "../src/services/goals/goal-service.ts";
import { createGoalStepWatchdog } from "../src/services/goals/goal-step-watchdog.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop()!, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-watchdog-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-private-2001",
			kind: "private",
			platformConversationId: "2001",
			status: "active",
			title: "Private 2001",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-private-2001",
			createdAt: now,
			durableConversationId: "private:2001",
			id: "private:2001",
			isReceiving: 1,
			kind: "private",
			platformConversationId: "2001",
			status: "active",
			title: "Private 2001",
			updatedAt: now,
		})
		.run();
	return db;
}

const owner: GoalCallerIdentity = {
	chatKind: "private",
	isAdmin: true,
	platformId: "qq-owner",
	sessionId: "private:2001",
};

// The system notification turn that reports a Goal outcome has no identified sender.
const notificationTurn: GoalCallerIdentity = {
	chatKind: "private",
	sessionId: "private:2001",
};

const strangerTurn: GoalCallerIdentity = {
	chatKind: "private",
	isAdmin: false,
	platformId: "qq-stranger",
	sessionId: "private:2001",
};

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for condition");
}

function observation(): DeviceObservationResult {
	return {
		activeApp: { packageName: "com.example.game", title: "Demo Game" },
		capturedAtMs: Date.now(),
		compactTree: "btn#1 Play",
		frame: { base64Data: "frame", height: 720, mimeType: "image/jpeg", width: 1280 },
		resolution: { height: 720, width: 1280 },
		targetId: "android:demo-device",
	};
}

const port: DeviceGoalPort = {
	emergencyStop: async () => {},
	hasTarget: () => true,
	observe: async () => observation(),
	stopActionPolicy: async () => undefined,
};

function createHarness(
	db: TsukaimaDatabase,
	runGoalTurn: ConstructorParameters<typeof GoalRunner>[0]["modelPort"]["runGoalTurn"],
	extra: Partial<ConstructorParameters<typeof GoalRunner>[0]>,
) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new DeviceGoalAdapter(() => port));
	const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
	const runner = new GoalRunner({ adapters, modelPort: { runGoalTurn }, notifier, repo, ...extra });
	return { repo, service: new GoalService({ adapters, notifier, repo, runner }) };
}

describe("createGoalStepWatchdog", () => {
	test("trips on idle, and activity re-arms the idle window", async () => {
		const reasons: string[] = [];
		const watchdog = createGoalStepWatchdog({
			idleMs: 60,
			maxMs: 1_000,
			onExpire: (reason) => reasons.push(reason),
		});
		try {
			for (let i = 0; i < 4; i += 1) {
				await Bun.sleep(30);
				watchdog.touch();
			}
			expect(reasons).toEqual([]);
			expect(watchdog.signals()).toBe(4);
			await expect(watchdog.expired).rejects.toThrow("step_timeout:60ms");
			expect(reasons).toEqual(["step_timeout:60ms"]);
		} finally {
			watchdog.dispose();
		}
	});

	test("hard cap trips even while activity continues", async () => {
		const reasons: string[] = [];
		const watchdog = createGoalStepWatchdog({
			idleMs: 50,
			maxMs: 120,
			onExpire: (reason) => reasons.push(reason),
		});
		const ticker = setInterval(() => watchdog.touch(), 15);
		try {
			await expect(watchdog.expired).rejects.toThrow("step_timeout:cap_120ms");
			expect(reasons).toEqual(["step_timeout:cap_120ms"]);
		} finally {
			clearInterval(ticker);
			watchdog.dispose();
		}
	});

	test("dispose prevents a late trip", async () => {
		const reasons: string[] = [];
		const watchdog = createGoalStepWatchdog({
			idleMs: 20,
			maxMs: 40,
			onExpire: (reason) => reasons.push(reason),
		});
		watchdog.dispose();
		await Bun.sleep(80);
		expect(reasons).toEqual([]);
	});
});

describe("GoalRunner activity-aware step timeout", () => {
	test("a busy turn outlives the idle window; the goal keeps running to completion", async () => {
		const db = await createTestDatabase();
		const listeners = new Set<() => void>();
		const { repo, service } = createHarness(
			db,
			async () => {
				for (let i = 0; i < 6; i += 1) {
					await Bun.sleep(30);
					for (const listener of listeners) listener();
				}
				return { text: "GOAL_DONE: finished after a long busy turn" };
			},
			{
				stepMaxMs: 2_000,
				stepTimeoutMs: 80,
				subscribeToolActivity: (_conversationId, listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
		);
		try {
			const started = await service.startGoal(owner, {
				adapterKind: "device",
				objective: "Synthetic long busy turn",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(started.goalId)?.status === "completed");
			expect(repo.get(started.goalId)!.failureReason).toBeNull();
			expect(listeners.size).toBe(0);
		} finally {
			await service.stop();
		}
	});

	test("a quiet turn times out with diagnostics, and the consumed model turn is counted", async () => {
		const db = await createTestDatabase();
		const { repo, service } = createHarness(
			db,
			({ signal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")));
				}),
			{ stepTimeoutMs: 60, subscribeToolActivity: () => () => {} },
		);
		try {
			const started = await service.startGoal(owner, {
				adapterKind: "device",
				objective: "Synthetic hung turn",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(started.goalId)?.status === "needs_attention");
			const goal = repo.get(started.goalId)!;
			expect(goal.failureReason).toContain("step_timeout:60ms");
			expect(goal.usage.modelTurns).toBe(1);
			const event = service
				.listEvents(owner, started.goalId)
				.find((e) => e.eventType === "needs_attention")!;
			expect(event.payload.toolCalls).toBe(0);
			expect(typeof event.payload.ranMs).toBe("number");
		} finally {
			await service.stop();
		}
	});
});

describe("Goal parent-session read access", () => {
	test("the sender-less notification turn can view and list, but never control", async () => {
		const db = await createTestDatabase();
		const { service } = createHarness(db, async () => ({ text: "GOAL_WAIT: parked" }), {});
		try {
			const started = await service.startGoal(owner, {
				adapterKind: "device",
				objective: "Synthetic observer check",
				targetId: "android:demo-device",
			});
			expect(service.getGoal(notificationTurn, started.goalId).id).toBe(started.goalId);
			expect(service.listEvents(notificationTurn, started.goalId).length).toBeGreaterThan(0);
			expect(service.listGoals(notificationTurn).map((goal) => goal.id)).toContain(started.goalId);

			await expect(
				service.stopGoal(notificationTurn, { goalId: started.goalId }),
			).rejects.toBeInstanceOf(GoalServiceError);
			await expect(
				service.sendToGoal(notificationTurn, {
					goalId: started.goalId,
					message: "steer",
					mode: "steer",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);
		} finally {
			await service.stop();
		}
	});

	test("an identified non-owner and a different session stay forbidden", async () => {
		const db = await createTestDatabase();
		const { service } = createHarness(db, async () => ({ text: "GOAL_WAIT: parked" }), {});
		try {
			const started = await service.startGoal(owner, {
				adapterKind: "device",
				objective: "Synthetic isolation check",
				targetId: "android:demo-device",
			});
			expect(() => service.getGoal(strangerTurn, started.goalId)).toThrow(GoalServiceError);
			expect(() =>
				service.getGoal({ chatKind: "private", sessionId: "private:other" }, started.goalId),
			).toThrow(GoalServiceError);
			expect(service.listGoals(strangerTurn)).toEqual([]);
			expect(service.listGoals({ chatKind: "private", sessionId: "private:other" })).toEqual([]);
		} finally {
			await service.stop();
		}
	});
});

describe("formatGoalNotification diagnostics", () => {
	test("tells the parent chat the executor was busy when tool calls were observed", () => {
		const goal = {
			failureReason: "step_timeout:180000ms",
			id: "goal_x",
			status: "needs_attention",
			title: "T",
			usage: { modelTurns: 1, toolCalls: 52, wallTimeMs: 181_000 },
		};
		const text = formatGoalNotification(
			goal as never,
			{ eventType: "needs_attention", payload: { ranMs: 181_000, toolCalls: 52 }, seq: 3 } as never,
		);
		expect(text).toContain("52 observed over 181s");
		expect(text).toContain("not dead");
		const quiet = formatGoalNotification(
			goal as never,
			{ eventType: "needs_attention", payload: { toolCalls: 0 }, seq: 3 } as never,
		);
		expect(quiet).not.toContain("not dead");
	});

	test("reports real tool calls so a one-turn Goal is not read as one action", () => {
		const text = formatGoalNotification(
			{
				id: "goal_x",
				status: "completed",
				summary: "done",
				title: "T",
				usage: { modelTurns: 1, toolCalls: 50, wallTimeMs: 198_000 },
			} as never,
			{ eventType: "completed", payload: {}, seq: 4 } as never,
		);
		expect(text).toContain("1 model turn(s), 50 tool call(s)");
		expect(text).toContain("198s");
	});
});

describe("GoalRunner tool-call accounting and cut-off turns", () => {
	const started = {
		conversationId: "c",
		phase: "started",
		toolName: "device-control.act",
	} as const;

	test("counts started tool calls into usage and treats a cut-off turn as progress", async () => {
		const db = await createTestDatabase();
		const listeners = new Set<(activity?: unknown) => void>();
		let turns = 0;
		const { repo, service } = createHarness(
			db,
			async () => {
				turns += 1;
				if (turns === 1) {
					// Three calls start and settle, then the turn ends with narration and no verdict.
					for (let i = 0; i < 3; i += 1) {
						for (const listener of listeners) listener(started);
						for (const listener of listeners) listener({ ...started, ok: true, phase: "finished" });
					}
					return { text: "Before I can click on anything I need to verify the tap." };
				}
				return { text: "GOAL_DONE: finished" };
			},
			{
				subscribeToolActivity: (_conversationId, listener) => {
					listeners.add(listener as (activity?: unknown) => void);
					return () => listeners.delete(listener as (activity?: unknown) => void);
				},
			},
		);
		try {
			const goal = await service.startGoal(owner, {
				adapterKind: "device",
				objective: "Synthetic cut-off turn",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(goal.goalId)?.status === "completed", 5_000);
			const record = repo.get(goal.goalId)!;
			expect(turns).toBe(2);
			expect(record.usage.modelTurns).toBe(2);
			expect(record.usage.toolCalls).toBe(3);
			expect(record.summary).toBe("finished");
		} finally {
			await service.stop();
		}
	});

	test("an unprefixed reply with no tool calls still completes the Goal", async () => {
		const db = await createTestDatabase();
		const { repo, service } = createHarness(db, async () => ({ text: "Everything is done." }), {
			subscribeToolActivity: () => () => {},
		});
		try {
			const goal = await service.startGoal(owner, {
				adapterKind: "device",
				objective: "Synthetic prose-only turn",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(goal.goalId)?.status === "completed");
			expect(repo.get(goal.goalId)!.usage.toolCalls).toBe(0);
		} finally {
			await service.stop();
		}
	});
});
