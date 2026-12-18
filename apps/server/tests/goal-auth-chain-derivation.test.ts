import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_REALTIME_CAPABILITIES,
	REALTIME_DENIED_CAPABILITIES,
	REALTIME_DENIED_TOOLS,
	parseAuthChainSnapshot,
	rehydrateAuthChain,
} from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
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
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-auth-derive-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-object-parent-1",
			kind: "webui",
			platformConversationId: "parent-1",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-object-parent-1",
			createdAt: now,
			durableConversationId: "durable:parent-1",
			id: "chat:parent-1",
			isReceiving: 1,
			kind: "webui",
			platformConversationId: "parent-1",
			status: "active",
			title: "Synthetic Parent",
			updatedAt: now,
		})
		.run();
	return db;
}

const webuiAdmin: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	platformId: "operator-1",
	sessionId: "chat:parent-1",
	userId: "user-1",
};

function createGoalHarness(db: TsukaimaDatabase) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new WorkflowGoalAdapter());
	const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
	const runner = new GoalRunner({
		adapters,
		modelPort: {
			async runGoalTurn() {
				return { text: "GOAL_WAIT: synthetic parked" };
			},
		},
		notifier,
		repo,
	});
	const service = new GoalService({ adapters, notifier, repo, runner });
	return { repo, runner, service };
}

function createRealtimeChain() {
	return buildRootAuthChainFromCaller({
		rootConversationId: "durable:realtime:synthetic",
		surface: "realtime",
		caller: { chatKind: "webui", isAdmin: true, senderPlatformId: "operator-1" },
		requestedCapabilities: [...REALTIME_DENIED_CAPABILITIES, ...DEFAULT_REALTIME_CAPABILITIES],
		deniedTools: ["device-control.synthetic-extra"],
	});
}

describe("GoalService realtime parent auth chain derivation", () => {
	test("derives, persists, and attenuates the child AuthChainSnapshot for a realtime parent", async () => {
		const db = await createTestDatabase();
		const { repo, service } = createGoalHarness(db);
		try {
			const parent = createRealtimeChain();
			const started = await service.startGoal(
				webuiAdmin,
				{
					adapterKind: "workflow",
					allowedCapabilities: ["device.control", "device.shell"],
					objective: "Synthetic realtime-spawned goal",
				},
				{ parentAuthChain: parent },
			);

			const goal = repo.get(started.goalId);
			expect(goal).not.toBeNull();
			expect(goal?.allowedCapabilities).toEqual(["device.control"]);
			expect(typeof goal?.authChainSnapshotJson).toBe("string");

			const snapshot = parseAuthChainSnapshot(goal?.authChainSnapshotJson);
			if (snapshot === undefined) throw new Error("expected persisted auth chain snapshot");
			expect(snapshot?.surface).toBe("goal");
			expect(snapshot?.rootConversationId).toBe("durable:realtime:synthetic");
			expect(snapshot?.lineage.map((entry) => entry.surface)).toEqual(["realtime", "goal"]);
			expect(snapshot?.deniedCapabilities).toEqual(
				expect.arrayContaining([...REALTIME_DENIED_CAPABILITIES]),
			);
			expect(snapshot?.deniedTools).toEqual(
				expect.arrayContaining([...REALTIME_DENIED_TOOLS, "device-control.synthetic-extra"]),
			);
			expect(snapshot?.effectiveCapabilities).toEqual(
				expect.arrayContaining(["device.observe", "device.act"]),
			);
			expect(snapshot?.effectiveCapabilities).not.toContain("device.shell");
			expect(snapshot?.effectiveCapabilities).not.toContain("plugin.invoke");
			expect(snapshot?.effectiveCapabilities).not.toContain("workspace.write");

			const rehydrated = rehydrateAuthChain(snapshot);
			expect(rehydrated.deniedCapabilities.has("device.shell")).toBe(true);
			expect(rehydrated.deniedTools.has("device_exec")).toBe(true);
			expect(rehydrated.deniedTools.has("device-control.exec")).toBe(true);
			expect(rehydrated.deniedTools.has("device-control.synthetic-extra")).toBe(true);
		} finally {
			await service.stop();
			db.$client.close();
		}
	});

	test("keeps goal capabilities and snapshot behavior unchanged without a parent chain", async () => {
		const db = await createTestDatabase();
		const { repo, service } = createGoalHarness(db);
		try {
			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				allowedCapabilities: ["device.control", "device.shell"],
				objective: "Synthetic legacy goal",
			});

			const goal = repo.get(started.goalId);
			expect(goal?.allowedCapabilities).toEqual(["device.control", "device.shell"]);
			expect(goal?.authChainSnapshotJson).toBeNull();
		} finally {
			await service.stop();
			db.$client.close();
		}
	});
});
