import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalBudget, GoalStopPolicy } from "@tsukaima/contracts";
import {
	DEFAULT_REALTIME_CAPABILITIES,
	REALTIME_DENIED_CAPABILITIES,
	type TanStackConversationHost,
} from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { evaluateCallerAuthorization } from "../../../plugins/device-control/src/policy-fence.ts";
import { parseDeviceControlConfig } from "../../../plugins/device-control/src/config.ts";
import { createLogger } from "../src/logging.ts";
import {
	createGoalSessionAuthHandler,
	inspectGoalAuthChainShell,
} from "../src/lifecycle/goal-shell-guard.ts";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { buildRootAuthChainFromCaller } from "../src/services/auth-chain-factory.ts";
import { GoalAdapterRegistry, WorkflowGoalAdapter } from "../src/services/goals/goal-adapter.ts";
import type {
	FrozenGoalOwnership,
	GoalCallerIdentity,
} from "../src/services/goals/goal-authorization.ts";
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
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-realtime-goal-shell-"));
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

function createFakeConversationHost() {
	const toolAccessUpdates: Array<{
		readonly conversationId: string;
		readonly remove: readonly string[];
	}> = [];
	const host = {
		modelToolNamesNotForSurface: () => [] as readonly string[],
		async updateToolAccess(
			conversationId: string,
			options: { readonly remove: readonly string[] },
		) {
			toolAccessUpdates.push({ conversationId, remove: [...options.remove] });
		},
	} as unknown as TanStackConversationHost;
	return { host, toolAccessUpdates };
}

function createTurnAuthTracker(
	db: TsukaimaDatabase,
	host: TanStackConversationHost,
): TurnAuthTracker {
	return new TurnAuthTracker({
		conversationHost: () => host,
		conversationPolicy: () => ({}) as never,
		domainDatabase: () => db,
		pluginHost: () => ({ modelToolNames: () => [] }) as never,
		pluginSettings: () => ({ read: async () => ({}) }) as never,
		promptHooks: () => ({}) as never,
		prompts: () => ({ agentAccess: () => false }) as never,
		replyDispatcher: () => ({ beginTurn: () => {} }) as never,
		runtimeLog: createLogger({ level: "error" }),
		schedules: () => ({}) as never,
		sessionIdForDurableConversation: () => undefined,
	});
}

function createGoalHarness(db: TsukaimaDatabase, turnAuth: TurnAuthTracker) {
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
	const service = new GoalService({
		adapters,
		notifier,
		onSessionStarted: createGoalSessionAuthHandler({ turnAuth }),
		repo,
		runner,
	});
	return { repo, runner, service };
}

function createRealtimeParentChain() {
	return buildRootAuthChainFromCaller({
		rootConversationId: "durable:realtime:1",
		surface: "realtime",
		caller: { chatKind: "webui", isAdmin: true, senderPlatformId: "operator-1" },
		requestedCapabilities: [...REALTIME_DENIED_CAPABILITIES, ...DEFAULT_REALTIME_CAPABILITIES],
	});
}

function snapshotJson(denied: {
	readonly deniedCapabilities?: readonly string[];
	readonly deniedTools?: readonly string[];
}): string {
	return JSON.stringify({
		chainId: "chain_synthetic_goal",
		deniedCapabilities: denied.deniedCapabilities ?? [],
		deniedTools: denied.deniedTools ?? [],
		effectiveCapabilities: ["device.observe", "device.act"],
		inheritedHookIds: [],
		lineage: [
			{
				agentId: "agent_goal_synthetic",
				depth: 0,
				profileId: "goal",
				spawnedAtMs: 1,
				surface: "goal",
			},
		],
		principal: { id: "operator-1", isAdmin: true, kind: "web" },
		rootConversationId: "durable:realtime:1",
		surface: "goal",
		tainted: false,
		version: 1,
	});
}

function createRecoverableGoal(repo: GoalRepository, authChainSnapshotJson: string | null): string {
	const created = repo.create({
		adapterKind: "workflow",
		allowedCapabilities: ["device.control"],
		authChainSnapshotJson,
		budget,
		checklist: [],
		constraints: [],
		objective: "Synthetic recoverable goal",
		ownership,
		parentChatObjectId: null,
		parentSessionId: null,
		stage: "operating",
		stopPolicy,
		targetId: null,
		title: "Synthetic recoverable goal",
	});
	const waiting = repo.transition(created.goal.id, created.goal.version, { status: "waiting" });
	if (waiting === null) throw new Error("failed to park synthetic goal");
	return created.goal.id;
}

describe("Goal AuthChain shell inspection", () => {
	test("keeps legacy rows allowed and denies device.shell or device_exec snapshots", () => {
		for (const legacy of [null, undefined, "", "   "]) {
			expect(inspectGoalAuthChainShell(legacy)).toEqual({
				allowDeviceShell: true,
				denyDeviceShell: false,
			});
		}
		expect(inspectGoalAuthChainShell("{not-json")).toEqual({
			allowDeviceShell: false,
			denyDeviceShell: true,
		});
		expect(
			inspectGoalAuthChainShell(snapshotJson({ deniedCapabilities: ["device.shell"] })),
		).toEqual({ allowDeviceShell: false, denyDeviceShell: true });
		expect(inspectGoalAuthChainShell(snapshotJson({ deniedTools: ["device_exec"] }))).toEqual({
			allowDeviceShell: false,
			denyDeviceShell: true,
		});
		expect(
			inspectGoalAuthChainShell(
				snapshotJson({
					deniedCapabilities: ["device.shell"],
					deniedTools: ["device-control.exec"],
				}),
			),
		).toEqual({ allowDeviceShell: false, denyDeviceShell: true });
		expect(inspectGoalAuthChainShell(snapshotJson({}))).toEqual({
			allowDeviceShell: true,
			denyDeviceShell: false,
		});
	});
});

describe("TurnAuthTracker goalAdminPrincipal shell scoping", () => {
	test("denies only device_exec/device-control.exec when shell is disallowed", async () => {
		const db = await createTestDatabase();
		try {
			const { host } = createFakeConversationHost();
			const tracker = createTurnAuthTracker(db, host);
			tracker.registerGoalPrincipal("goal:shell-denied", {
				allowDeviceShell: false,
				isAdmin: true,
				senderId: "operator-1",
			});
			tracker.registerGoalPrincipal("goal:shell-allowed", {
				allowDeviceShell: true,
				isAdmin: true,
				senderId: "operator-2",
			});
			tracker.registerGoalPrincipal("goal:legacy", {
				isAdmin: true,
				senderId: "operator-3",
			});
			tracker.registerGoalPrincipal("goal:non-admin", {
				allowDeviceShell: false,
				isAdmin: false,
				senderId: "member-1",
			});

			expect(tracker.goalAdminPrincipal("goal:shell-denied")).toEqual({
				admin: true,
				id: "operator-1",
				kind: "im",
			});
			expect(tracker.goalAdminPrincipal("goal:shell-denied", "device_exec")).toBeUndefined();
			expect(
				tracker.goalAdminPrincipal("goal:shell-denied", "device-control.exec"),
			).toBeUndefined();
			expect(tracker.goalAdminPrincipal("goal:shell-denied", "device_act")).toEqual({
				admin: true,
				id: "operator-1",
				kind: "im",
			});
			expect(tracker.goalAdminPrincipal("goal:shell-denied", "device-control.act")).toEqual({
				admin: true,
				id: "operator-1",
				kind: "im",
			});

			expect(tracker.goalAdminPrincipal("goal:shell-allowed", "device_exec")).toEqual({
				admin: true,
				id: "operator-2",
				kind: "im",
			});
			expect(tracker.goalAdminPrincipal("goal:legacy", "device-control.exec")).toEqual({
				admin: true,
				id: "operator-3",
				kind: "im",
			});
			expect(tracker.goalAdminPrincipal("goal:non-admin", "device-control.act")).toBeUndefined();

			const config = parseDeviceControlConfig({});
			expect(
				evaluateCallerAuthorization(
					{
						chatKind: "goal",
						isAdmin:
							tracker.goalAdminPrincipal("goal:shell-denied", "device-control.act") !== undefined,
					},
					config,
					true,
				).allowed,
			).toBe(true);
			expect(
				evaluateCallerAuthorization(
					{
						chatKind: "goal",
						isAdmin:
							tracker.goalAdminPrincipal("goal:shell-denied", "device-control.exec") !== undefined,
					},
					config,
					true,
				).allowed,
			).toBe(false);
		} finally {
			db.$client.close();
		}
	});
});

describe("realtime-spawned Goal shell stripping", () => {
	test("strips device_exec and device-control.exec on start while retaining policy omissions", async () => {
		const db = await createTestDatabase();
		const { host, toolAccessUpdates } = createFakeConversationHost();
		const turnAuth = createTurnAuthTracker(db, host);
		const { repo, service } = createGoalHarness(db, turnAuth);
		try {
			const started = await service.startGoal(
				webuiAdmin,
				{ adapterKind: "workflow", objective: "Synthetic realtime goal" },
				{ parentAuthChain: createRealtimeParentChain() },
			);
			const goal = repo.get(started.goalId);
			if (goal === null) throw new Error("expected created goal");
			const update = toolAccessUpdates.find(
				(entry) => entry.conversationId === goal.durableConversationId,
			);
			expect(update).toBeDefined();
			expect(update?.remove).toEqual(
				expect.arrayContaining(["device_exec", "device-control.exec", "goal_start"]),
			);
			expect(update?.remove).not.toContain("device_act");
			expect(update?.remove).not.toContain("device-control.act");

			expect(
				turnAuth.goalAdminPrincipal(goal.durableConversationId, "device_exec"),
			).toBeUndefined();
			expect(
				turnAuth.goalAdminPrincipal(goal.durableConversationId, "device-control.exec"),
			).toBeUndefined();
			expect(turnAuth.goalAdminPrincipal(goal.durableConversationId, "device-control.act")).toEqual(
				{ admin: true, id: "operator-1", kind: "im" },
			);
		} finally {
			await service.stop();
			db.$client.close();
		}
	});

	test("strips device_exec on startup recovery when the snapshot denies the shell tool", async () => {
		const db = await createTestDatabase();
		const initialRepo = new GoalRepository(() => db);
		const goalId = createRecoverableGoal(
			initialRepo,
			snapshotJson({ deniedTools: ["device_exec"] }),
		);
		const { host, toolAccessUpdates } = createFakeConversationHost();
		const turnAuth = createTurnAuthTracker(db, host);
		const { repo, service } = createGoalHarness(db, turnAuth);
		try {
			await service.start();
			const goal = repo.get(goalId);
			if (goal === null) throw new Error("expected recovered goal");
			const update = toolAccessUpdates.find(
				(entry) => entry.conversationId === goal.durableConversationId,
			);
			expect(update?.remove).toEqual(
				expect.arrayContaining(["device_exec", "device-control.exec", "goal_start"]),
			);
			expect(
				turnAuth.goalAdminPrincipal(goal.durableConversationId, "device_exec"),
			).toBeUndefined();
			expect(turnAuth.goalAdminPrincipal(goal.durableConversationId, "device-control.act")).toEqual(
				{ admin: true, id: "operator-1", kind: "im" },
			);
		} finally {
			await service.stop();
			db.$client.close();
		}
	});

	test("keeps device_exec for goals without a shell denial on start and recovery", async () => {
		const db = await createTestDatabase();
		const { host, toolAccessUpdates } = createFakeConversationHost();
		const turnAuth = createTurnAuthTracker(db, host);
		const { repo, service } = createGoalHarness(db, turnAuth);
		try {
			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "workflow",
				objective: "Synthetic non-realtime goal",
			});
			const startedGoal = repo.get(started.goalId);
			if (startedGoal === null) throw new Error("expected created goal");
			const startUpdate = toolAccessUpdates.find(
				(entry) => entry.conversationId === startedGoal.durableConversationId,
			);
			expect(startUpdate?.remove).not.toContain("device_exec");
			expect(startUpdate?.remove).not.toContain("device-control.exec");
			expect(turnAuth.goalAdminPrincipal(startedGoal.durableConversationId, "device_exec")).toEqual(
				{ admin: true, id: "operator-1", kind: "im" },
			);

			const recoveredId = createRecoverableGoal(repo, null);
			const recoveredHost = createFakeConversationHost();
			const recoveredAuth = createTurnAuthTracker(db, recoveredHost.host);
			const recoveredHarness = createGoalHarness(db, recoveredAuth);
			await recoveredHarness.service.start();
			const recoveredGoal = recoveredHarness.repo.get(recoveredId);
			if (recoveredGoal === null) throw new Error("expected recovered goal");
			const recoveryUpdate = recoveredHost.toolAccessUpdates.find(
				(entry) => entry.conversationId === recoveredGoal.durableConversationId,
			);
			expect(recoveryUpdate?.remove).not.toContain("device_exec");
			expect(recoveryUpdate?.remove).not.toContain("device-control.exec");
			expect(
				recoveredAuth.goalAdminPrincipal(recoveredGoal.durableConversationId, "device_exec"),
			).toEqual({ admin: true, id: "operator-1", kind: "im" });
			await recoveredHarness.service.stop();
		} finally {
			await service.stop();
			db.$client.close();
		}
	});
});
