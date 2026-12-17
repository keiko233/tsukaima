import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import {
	authorizeGoalControl,
	isGoalOwner,
	isParentSessionObserver,
	type GoalCallerIdentity,
} from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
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

const PARENT_CHAT_ID = "chat-object-private-synthetic";
const PARENT_DURABLE_ID = "durable-parent-day-1";
const PARENT_SESSION_ID = "sess-parent-day-1";
const ROTATED_DURABLE_ID = "durable-parent-day-2";
const ROTATED_SESSION_ID = "sess-parent-day-2";
const OWNER_PLATFORM_ID = "synthetic-owner-peer";
const SYSTEM_NOTIFICATION_SENDER = "tsukaima-system";

async function createParentDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-turn-auth-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: PARENT_CHAT_ID,
			kind: "private",
			platformConversationId: OWNER_PLATFORM_ID,
			status: "active",
			title: "Synthetic private chat",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: PARENT_CHAT_ID,
			createdAt: now,
			durableConversationId: PARENT_DURABLE_ID,
			id: PARENT_SESSION_ID,
			isReceiving: 1,
			kind: "private",
			platformConversationId: OWNER_PLATFORM_ID,
			status: "active",
			title: "Synthetic day 1",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: PARENT_CHAT_ID,
			createdAt: now,
			durableConversationId: ROTATED_DURABLE_ID,
			id: ROTATED_SESSION_ID,
			isReceiving: 0,
			kind: "private",
			platformConversationId: OWNER_PLATFORM_ID,
			status: "active",
			title: "Synthetic day 2",
			updatedAt: now,
		})
		.run();
	return db;
}

function createParentGoal(
	db: TsukaimaDatabase,
	overrides: {
		readonly ownerPlatformId?: string | null;
		readonly ownerUserId?: string | null;
		readonly parentSessionId?: string | null;
	} = {},
) {
	const repo = new GoalRepository(() => db);
	return repo.create({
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
		objective: "Synthetic parent-observed Goal",
		ownership: {
			originChatKind: "private",
			ownerDisplayName: "Synthetic Admin",
			ownerIsAdmin: true,
			ownerPlatformId:
				"ownerPlatformId" in overrides ? overrides.ownerPlatformId! : OWNER_PLATFORM_ID,
			ownerUserId: "ownerUserId" in overrides ? overrides.ownerUserId! : null,
		},
		parentChatObjectId: PARENT_CHAT_ID,
		parentSessionId:
			"parentSessionId" in overrides ? overrides.parentSessionId! : PARENT_SESSION_ID,
		stage: "operating",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		targetId: "android:synthetic",
		title: "Synthetic parent-observed Goal",
	}).goal;
}

function createTracker(
	db: TsukaimaDatabase,
	options: { readonly adminUsers?: readonly string[] } = {},
): TurnAuthTracker {
	const adminUsers = options.adminUsers ?? [OWNER_PLATFORM_ID];
	return new TurnAuthTracker({
		conversationHost: () => undefined,
		conversationPolicy: () => ({}) as never,
		domainDatabase: () => db,
		pluginHost: () => ({}) as never,
		pluginSettings: () => ({ read: async () => ({ adminUsers }) }) as never,
		promptHooks: () => ({}) as never,
		prompts: () => ({}) as never,
		replyDispatcher: () => ({}) as never,
		runtimeLog: createLogger({ level: "error" }),
		schedules: () => ({}) as never,
		sessionIdForDurableConversation: () => undefined,
	});
}

/**
 * Mirrors goalToolsExtension.resolveCaller in lifecycle/tool-extensions.ts so the test covers the
 * same identity projection the model tool sees.
 */
async function resolveGoalCaller(
	tracker: TurnAuthTracker,
	durableConversationId: string,
): Promise<GoalCallerIdentity> {
	const caller = await tracker.resolveToolCallerContext(durableConversationId);
	return {
		...(caller.chatKind === undefined ? {} : { chatKind: caller.chatKind }),
		...(caller.isAdmin === undefined ? {} : { isAdmin: caller.isAdmin }),
		...(caller.senderPlatformId === undefined ? {} : { platformId: caller.senderPlatformId }),
		...(caller.domainConversationId === undefined
			? {}
			: { sessionId: caller.domainConversationId }),
	};
}

function createGoalService(db: TsukaimaDatabase): GoalService {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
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
	return new GoalService({ adapters, notifier, repo, runner });
}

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

	test("lets the system notification turn in the parent private session view its Goal", async () => {
		const db = await createParentDatabase();
		try {
			const goal = createParentGoal(db);
			const tracker = createTracker(db);
			tracker.noteTurnSender({
				conversationId: PARENT_DURABLE_ID,
				senderExternalId: SYSTEM_NOTIFICATION_SENDER,
				submissionRequestId: `goal-notify:${goal.id}:terminal`,
				whenBusy: "follow-up",
			});

			const caller = await resolveGoalCaller(tracker, PARENT_DURABLE_ID);
			expect(caller.sessionId).toBe(PARENT_SESSION_ID);
			expect(isParentSessionObserver(caller, goal)).toBe(true);
			expect(authorizeGoalControl(caller, goal, "view")).toEqual({ allowed: true });

			const service = createGoalService(db);
			const ext = createGoalToolsExtension({
				audit: async () => {},
				logger: createLogger({ level: "error" }),
				resolveCaller: async () => resolveGoalCaller(tracker, PARENT_DURABLE_ID),
				service,
			});
			const statusTool = ext.tools!.find((tool) => tool.name === "goal_status")!;
			const statusResult = await statusTool.execute(
				{ goalId: goal.id },
				{ conversationId: PARENT_DURABLE_ID } as never,
				new AbortController().signal,
			);
			const statusPayload = JSON.parse(statusResult.output[0]!.text!) as {
				goal?: { goalId?: string };
				ok?: boolean;
			};
			expect(statusPayload.ok).toBe(true);
			expect(statusPayload.goal?.goalId).toBe(goal.id);
		} finally {
			db.$client.close();
		}
	});

	test("lets a sender-less notification binding in the parent private session view its Goal", async () => {
		const db = await createParentDatabase();
		try {
			const goal = createParentGoal(db);
			const tracker = createTracker(db);
			tracker.noteTurnSender({
				conversationId: PARENT_DURABLE_ID,
				submissionRequestId: `goal-notify:${goal.id}:resumed`,
				whenBusy: "follow-up",
			});

			const caller = await resolveGoalCaller(tracker, PARENT_DURABLE_ID);
			expect(caller.platformId).toBeUndefined();
			expect(isParentSessionObserver(caller, goal)).toBe(true);
			expect(authorizeGoalControl(caller, goal, "view")).toEqual({ allowed: true });
		} finally {
			db.$client.close();
		}
	});

	test("lets the owner's normal turn in the parent private session view and control its Goal", async () => {
		const db = await createParentDatabase();
		try {
			const goal = createParentGoal(db);
			const tracker = createTracker(db);
			tracker.noteTurnSender({
				conversationId: PARENT_DURABLE_ID,
				senderExternalId: OWNER_PLATFORM_ID,
				submissionRequestId: "req-owner-normal",
				whenBusy: "follow-up",
			});

			const caller = await resolveGoalCaller(tracker, PARENT_DURABLE_ID);
			expect(isGoalOwner(caller, goal)).toBe(true);
			expect(authorizeGoalControl(caller, goal, "view")).toEqual({ allowed: true });
			expect(authorizeGoalControl(caller, goal, "pause")).toEqual({ allowed: true });
		} finally {
			db.$client.close();
		}
	});

	test("compares the caller domain session id with goal.parentSessionId across day rotation", async () => {
		const db = await createParentDatabase();
		try {
			const goal = createParentGoal(db);
			const tracker = createTracker(db);

			tracker.noteTurnSender({
				conversationId: PARENT_DURABLE_ID,
				senderExternalId: SYSTEM_NOTIFICATION_SENDER,
				submissionRequestId: `goal-notify:${goal.id}:day-1`,
				whenBusy: "follow-up",
			});
			const dayOneCaller = await resolveGoalCaller(tracker, PARENT_DURABLE_ID);
			expect(dayOneCaller.sessionId).toBe(PARENT_SESSION_ID);
			expect(authorizeGoalControl(dayOneCaller, goal, "view")).toEqual({ allowed: true });

			tracker.noteTurnSender({
				conversationId: ROTATED_DURABLE_ID,
				senderExternalId: SYSTEM_NOTIFICATION_SENDER,
				submissionRequestId: "req-rotation-day-2",
				whenBusy: "follow-up",
			});
			const rotatedCaller = await resolveGoalCaller(tracker, ROTATED_DURABLE_ID);
			expect(rotatedCaller.sessionId).toBe(ROTATED_SESSION_ID);
			expect(rotatedCaller.sessionId).not.toBe(goal.parentSessionId);
			expect(authorizeGoalControl(rotatedCaller, goal, "view").allowed).toBe(false);
		} finally {
			db.$client.close();
		}
	});

	test("keeps the parent observer read-only and denies identified non-owners, group members, and system callers", async () => {
		const db = await createParentDatabase();
		try {
			const goal = createParentGoal(db);
			const tracker = createTracker(db);
			tracker.noteTurnSender({
				conversationId: PARENT_DURABLE_ID,
				senderExternalId: SYSTEM_NOTIFICATION_SENDER,
				submissionRequestId: `goal-notify:${goal.id}:read-only`,
				whenBusy: "follow-up",
			});
			const observer = await resolveGoalCaller(tracker, PARENT_DURABLE_ID);
			for (const action of [
				"send",
				"pause",
				"resume",
				"stop",
				"takeover",
				"emergency_stop",
			] as const) {
				expect(authorizeGoalControl(observer, goal, action).allowed).toBe(false);
			}

			const nonOwner: GoalCallerIdentity = {
				chatKind: "private",
				isAdmin: false,
				platformId: "synthetic-stranger",
				sessionId: PARENT_SESSION_ID,
			};
			expect(authorizeGoalControl(nonOwner, goal, "view").allowed).toBe(false);

			const groupMember: GoalCallerIdentity = {
				chatKind: "group",
				isAdmin: false,
				platformId: "synthetic-member",
				sessionId: PARENT_SESSION_ID,
			};
			expect(authorizeGoalControl(groupMember, goal, "view").allowed).toBe(false);

			const systemCaller: GoalCallerIdentity = {
				chatKind: "webui",
				isAdmin: true,
				isSystem: true,
				platformId: OWNER_PLATFORM_ID,
				sessionId: PARENT_SESSION_ID,
				userId: "synthetic-system",
			};
			expect(authorizeGoalControl(systemCaller, goal, "view").allowed).toBe(false);
			expect(authorizeGoalControl(systemCaller, goal, "send").allowed).toBe(false);
		} finally {
			db.$client.close();
		}
	});

	test("returns an actionable denial hint without leaking platform ids", async () => {
		const db = await createParentDatabase();
		try {
			const goal = createParentGoal(db);
			const service = createGoalService(db);
			const nonOwner: GoalCallerIdentity = {
				chatKind: "private",
				isAdmin: false,
				platformId: "synthetic-stranger",
				sessionId: PARENT_SESSION_ID,
			};

			expect(() => service.getGoal(nonOwner, goal.id)).toThrow(GoalServiceError);
			let message = "";
			try {
				service.getGoal(nonOwner, goal.id);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain("forbidden_not_goal_owner");
			expect(message).toContain("callerSessionMatchesParent=true");
			expect(message).toContain("callerHasIdentifiedSender=true");
			expect(message).toContain("callerIsAdmin=false");
			expect(message).not.toContain("synthetic-stranger");
			expect(message).not.toContain(OWNER_PLATFORM_ID);

			const ext = createGoalToolsExtension({
				audit: async () => {},
				logger: createLogger({ level: "error" }),
				resolveCaller: async () => nonOwner,
				service,
			});
			const statusTool = ext.tools!.find((tool) => tool.name === "goal_status")!;
			const statusResult = await statusTool.execute(
				{ goalId: goal.id },
				{ conversationId: PARENT_DURABLE_ID } as never,
				new AbortController().signal,
			);
			expect(statusResult.isError).toBe(true);
			const statusPayload = JSON.parse(statusResult.output[0]!.text!) as { error?: string };
			expect(statusPayload.error).toContain("callerSessionMatchesParent=true");
			expect(statusPayload.error).not.toContain("synthetic-stranger");

			const listTool = ext.tools!.find((tool) => tool.name === "goal_list")!;
			const listResult = await listTool.execute(
				{ parentSessionId: PARENT_SESSION_ID },
				{ conversationId: PARENT_DURABLE_ID } as never,
				new AbortController().signal,
			);
			const listPayload = JSON.parse(listResult.output[0]!.text!) as {
				goals?: unknown[];
				hint?: string;
			};
			expect(listPayload.goals).toEqual([]);
			expect(listPayload.hint).toContain("callerSessionMatchesParent=true");
			expect(listPayload.hint).not.toContain("synthetic-stranger");
		} finally {
			db.$client.close();
		}
	});
});
