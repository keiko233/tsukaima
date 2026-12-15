import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { createLogger } from "../src/logging.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

describe("Goal turn authorization", () => {
	test("uses the frozen Goal owner principal for the dedicated session", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-turn-auth-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		try {
			migrateDomainDatabase(db);
			const repo = new GoalRepository(() => db);
			const goal = repo.create({
				adapterKind: "device",
				allowedCapabilities: ["device.control"],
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
				objective: "Synthetic device Goal",
				ownership: {
					originChatKind: "webui",
					ownerDisplayName: "Admin",
					ownerIsAdmin: true,
					ownerPlatformId: "admin-1",
					ownerUserId: "user-admin-1",
				},
				parentChatObjectId: null,
				parentSessionId: null,
				stage: "operating",
				stopPolicy: {
					mode: "complete_when_done",
					onBudgetExhausted: "pause",
					pauseOnHumanTakeover: true,
				},
				targetId: "android:synthetic",
				title: "Synthetic device Goal",
			}).goal;

			const tracker = new TurnAuthTracker({
				conversationHost: () => undefined,
				conversationPolicy: () => ({}) as never,
				domainDatabase: () => db,
				pluginHost: () => ({}) as never,
				pluginSettings: () => ({ read: async () => ({}) }) as never,
				promptHooks: () => ({}) as never,
				prompts: () => ({}) as never,
				replyDispatcher: () => ({}) as never,
				runtimeLog: createLogger({ level: "error" }),
				schedules: () => ({}) as never,
				sessionIdForDurableConversation: () => undefined,
			});
			tracker.registerGoalPrincipal(goal.durableConversationId, {
				isAdmin: true,
				senderId: "admin-1",
			});

			const caller = await tracker.resolveToolCallerContext(goal.durableConversationId);
			expect(caller.chatKind).toBe("goal");
			expect(caller.isAdmin).toBe(true);
			expect(caller.senderPlatformId).toBe("admin-1");
		} finally {
			db.$client.close();
		}
	});
});
