import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goalRecordSchema, type GoalBudget, type GoalStopPolicy } from "@tsukaima/contracts";
import {
	goals,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { eq } from "drizzle-orm";
import type { FrozenGoalOwnership } from "../src/services/goals/goal-authorization.ts";
import { GoalRepository, type CreateGoalRowInput } from "../src/services/goals/goal-repository.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-auth-record-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	return db;
}

const budget: GoalBudget = {
	maxActions: 10,
	maxConsecutiveFailures: 3,
	maxIdleMs: 60_000,
	maxModelTurns: 10,
	maxWallTimeMs: 60_000,
};

const stopPolicy: GoalStopPolicy = {
	mode: "complete_when_done",
	onBudgetExhausted: "pause",
	pauseOnHumanTakeover: true,
};

const ownership: FrozenGoalOwnership = {
	originChatKind: "webui",
	ownerDisplayName: "Synthetic Operator",
	ownerIsAdmin: true,
	ownerPlatformId: "operator-1",
	ownerUserId: "user-1",
};

function goalInput(overrides: Partial<CreateGoalRowInput> = {}): CreateGoalRowInput {
	return {
		adapterKind: "device",
		allowedCapabilities: ["device.control"],
		budget,
		checklist: [],
		constraints: [],
		objective: "Synthetic authenticated goal",
		ownership,
		parentChatObjectId: null,
		parentSessionId: null,
		stage: "operating",
		stopPolicy,
		targetId: "android:synthetic-device",
		title: "Synthetic authenticated goal",
		...overrides,
	};
}

describe("GoalRecord auth chain snapshot", () => {
	test("accepts a stored snapshot, null, or an omitted legacy value", () => {
		const base = {
			activeExecutionId: null,
			activeJobId: null,
			adapterKind: "device",
			allowedCapabilities: ["device.control"],
			budget: {},
			checklist: [],
			checkpoint: {},
			constraints: [],
			createdAt: "2026-01-01T00:00:00.000Z",
			durableConversationId: "goal:goal_synthetic",
			failureReason: null,
			id: "goal_synthetic",
			lastHeartbeatAt: null,
			nextRunAt: null,
			notebookKey: null,
			notificationState: {},
			objective: "Synthetic authenticated goal",
			originChatKind: "webui",
			ownerDisplayName: "Synthetic Operator",
			ownerIsAdmin: true,
			ownerPlatformId: "operator-1",
			ownerUserId: "user-1",
			parentChatObjectId: null,
			parentSessionId: null,
			sessionId: "sess_goal_synthetic",
			stage: "operating",
			status: "pending",
			stopPolicy: {},
			summary: null,
			targetId: "android:synthetic-device",
			title: "Synthetic authenticated goal",
			updatedAt: "2026-01-01T00:00:00.000Z",
			usage: {},
			version: 1,
		};

		expect(goalRecordSchema.parse(base).authChainSnapshotJson).toBeUndefined();
		expect(
			goalRecordSchema.parse({ ...base, authChainSnapshotJson: null }).authChainSnapshotJson,
		).toBeNull();
		expect(
			goalRecordSchema.parse({ ...base, authChainSnapshotJson: '{"version":1}' })
				.authChainSnapshotJson,
		).toBe('{"version":1}');
	});

	test("persists the snapshot on create and maps the existing repository column back", async () => {
		const db = await createTestDatabase();
		try {
			const repo = new GoalRepository(() => db);
			const snapshot = JSON.stringify({
				version: 1,
				chainId: "chain_synthetic",
				rootConversationId: "durable_synthetic",
				principal: { isAdmin: false, kind: "web", id: "operator-1" },
				surface: "goal",
				effectiveCapabilities: ["device.observe", "device.act"],
				deniedCapabilities: ["device.shell"],
				deniedTools: ["device_exec", "device-control.exec"],
				inheritedHookIds: [],
				lineage: [],
				tainted: false,
			});

			const created = repo.create(goalInput({ authChainSnapshotJson: snapshot }));
			expect(created.created).toBe(true);
			expect(created.goal.authChainSnapshotJson).toBe(snapshot);

			const stored = db.select().from(goals).where(eq(goals.id, created.goal.id)).get();
			expect(stored?.authChainSnapshotJson).toBe(snapshot);
			expect(repo.get(created.goal.id)?.authChainSnapshotJson).toBe(snapshot);
			expect(repo.list({ adapterKind: "device" })[0]?.authChainSnapshotJson).toBe(snapshot);

			const legacy = repo.create(goalInput());
			expect(legacy.goal.authChainSnapshotJson).toBeNull();
			expect(repo.get(legacy.goal.id)?.authChainSnapshotJson).toBeNull();
		} finally {
			db.$client.close();
		}
	});
});
