import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceObservationResult } from "@tsukaima/contracts";
import { filterToolsForSurface } from "../../../packages/core/src/harness/index.ts";
import { ChatToolCatalog } from "../../../packages/core/src/harness/tool-bridge.ts";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { parseDeviceControlConfig } from "../../../plugins/device-control/src/config.ts";
import { evaluateCallerAuthorization } from "../../../plugins/device-control/src/policy-fence.ts";
import { createPluginDeviceGoalPort } from "../src/lifecycle/goal-coordinator.ts";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import {
	DeviceGoalAdapter,
	computeObservationFingerprint,
	type DeviceGoalPort,
} from "../src/services/goals/device-goal-adapter.ts";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { GoalService, GoalServiceError } from "../src/services/goals/goal-service.ts";
import { computeOmittedSessionTools } from "../src/services/session-tool-policy.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goals-sec-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-group-1001",
			kind: "group",
			platformConversationId: "1001",
			status: "active",
			title: "Group 1001",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-group-1001",
			createdAt: now,
			durableConversationId: "group:1001",
			id: "group:1001",
			isReceiving: 1,
			kind: "group",
			platformConversationId: "1001",
			status: "active",
			title: "Group 1001",
			updatedAt: now,
		})
		.run();
	return db;
}

const groupAdmin: GoalCallerIdentity = {
	chatKind: "group",
	isAdmin: true,
	isSystem: false,
	platformId: "qq-admin",
	sessionId: "group:1001",
	userId: "user-admin",
};

const groupMember: GoalCallerIdentity = {
	chatKind: "group",
	isAdmin: false,
	isSystem: false,
	platformId: "qq-member",
	sessionId: "group:1001",
	userId: "user-member",
};

const systemCaller: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	isSystem: true,
	platformId: "system",
	sessionId: "system:cron",
	userId: "system",
};

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function makeFakeObservation(frameData: string): DeviceObservationResult {
	return {
		activeApp: { packageName: "com.example.game", title: "Demo Game" },
		capturedAtMs: Date.now(),
		compactTree: "btn#1 Play",
		frame: {
			base64Data: frameData,
			height: 720,
			mimeType: "image/jpeg",
			width: 1280,
		},
		resolution: { height: 720, width: 1280 },
		targetId: "android:demo-device",
	};
}

function makeStaticDevicePort(frameData: string): DeviceGoalPort {
	return {
		emergencyStop: async () => {},
		hasTarget: () => true,
		observe: async () => makeFakeObservation(frameData),
		stopActionPolicy: async () => undefined,
	};
}

function createDeviceGoalHarness(
	db: TsukaimaDatabase,
	port: DeviceGoalPort,
	runGoalTurn: ConstructorParameters<typeof GoalRunner>[0]["modelPort"]["runGoalTurn"],
	extra?: Partial<ConstructorParameters<typeof GoalRunner>[0]>,
) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new DeviceGoalAdapter(() => port));
	const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
	const runner = new GoalRunner({ adapters, modelPort: { runGoalTurn }, notifier, repo, ...extra });
	const service = new GoalService({ adapters, notifier, repo, runner });
	return { repo, runner, service };
}

function makeTool(name: string, description: string) {
	return {
		description,
		execute: async () => ({ content: [] }),
		name,
		parameters: { properties: {}, type: "object" },
	} as never;
}

describe("Goal surface isolation and authorization boundaries", () => {
	test("strictly isolates Goal, Coding Workspace, and IM chat tool surfaces", () => {
		const catalog = new ChatToolCatalog();
		const registrations = [
			{ name: "edit_repo", surface: "coding", tool: makeTool("edit_repo", "coding only") },
			{ name: "goal_start", surface: "chat", tool: makeTool("goal_start", "chat only") },
			{
				name: "device_observe",
				surface: "chat",
				tool: makeTool("device_observe", "device observe"),
			},
			{ name: "shared_tool", surface: "both", tool: makeTool("shared_tool", "shared") },
		] as const;
		catalog.setNativeRegistrations([...registrations]);

		// Goal surface must omit coding-only tools
		expect(catalog.modelToolNamesNotForSurface("goal")).toContain("edit_repo");
		expect(catalog.modelToolNamesNotForSurface("goal")).not.toContain("device_observe");
		expect(filterToolsForSurface([...registrations], "goal").map((tool) => tool.name)).toEqual([
			"goal_start",
			"device_observe",
			"shared_tool",
		]);

		const basePolicy = {
			agentAccess: true,
			capabilities: [] as readonly string[],
			chatSurfaceOmitted: catalog.modelToolNamesNotForSurface("chat"),
			codingSurfaceOmitted: catalog.modelToolNamesNotForSurface("coding"),
			goalSurfaceOmitted: catalog.modelToolNamesNotForSurface("goal"),
			proactiveTools: ["proactive_schedule"],
			workspaceDelegationEnabled: false,
		};

		// Session tool policy: Goal sessions omit coding/workspace/admin-ops/prompt/schedule tools
		const goalOmitted = computeOmittedSessionTools({ ...basePolicy, kind: "goal" });
		expect(goalOmitted).toContain("edit_repo");
		expect(goalOmitted).toContain("read");
		expect(goalOmitted).toContain("bash");
		expect(goalOmitted).toContain("proactive_schedule");
		expect(goalOmitted).toContain("goal_start");
		expect(goalOmitted).toContain("goal_pause");
		expect(goalOmitted).not.toContain("device_observe");

		// Coding Workspace sessions omit Goal tools and chat-only tools
		const workspaceOmitted = computeOmittedSessionTools({
			...basePolicy,
			capabilities: ["coding"],
			kind: "workspace",
		});
		expect(workspaceOmitted).toContain("goal_start");
		expect(workspaceOmitted).toContain("goal_pause");
		expect(workspaceOmitted).toContain("goal_stop");
		expect(workspaceOmitted).toContain("device_observe");

		// Ordinary IM group chat omits coding tools
		const imOmitted = computeOmittedSessionTools({ ...basePolicy, kind: "group" });
		expect(imOmitted).toContain("edit_repo");
	});

	test("blocks group non-admin from creating device Goals or controlling admin Goals, and blocks system caller escalation", async () => {
		const db = await createTestDatabase();
		try {
			const repo = new GoalRepository(() => db);
			const adapters = new GoalAdapterRegistry();
			const fakePort: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: () => true,
				observe: async () => makeFakeObservation("frame-1"),
				stopActionPolicy: async () => undefined,
			};
			adapters.register(new DeviceGoalAdapter(() => fakePort));
			const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
			const runner = new GoalRunner({
				adapters,
				modelPort: {
					async runGoalTurn() {
						return { text: "GOAL_WAIT: ready" };
					},
				},
				notifier,
				repo,
			});
			const service = new GoalService({ adapters, notifier, repo, runner });

			// Group non-admin cannot create device Goal
			await expect(
				service.startGoal(groupMember, {
					adapterKind: "device",
					objective: "Control game",
					targetId: "android:demo-device",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);

			// System caller cannot escalate privileges to create device Goal
			await expect(
				service.startGoal(systemCaller, {
					adapterKind: "device",
					objective: "System escalated goal",
					targetId: "android:demo-device",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);

			// Goal sessions cannot recursively create another Goal.
			await expect(
				service.startGoal(
					{
						chatKind: "goal",
						isAdmin: true,
						platformId: "goal-parent",
						sessionId: "sess_goal_parent",
					},
					{
						adapterKind: "device",
						objective: "Recursive goal",
						targetId: "android:demo-device-2",
					},
				),
			).rejects.toBeInstanceOf(GoalServiceError);

			// Group admin creates device Goal
			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Farm daily stage",
				targetId: "android:demo-device",
			});
			await waitFor(() => service.getGoal(groupAdmin, created.goalId).status === "waiting");

			// Group non-admin cannot steer, pause, or stop admin's Goal
			await expect(
				service.sendToGoal(groupMember, {
					goalId: created.goalId,
					message: "Do something else",
					mode: "steer",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);
			await expect(
				service.pauseGoal(groupMember, { goalId: created.goalId }),
			).rejects.toBeInstanceOf(GoalServiceError);
			await expect(
				service.stopGoal(groupMember, { goalId: created.goalId }),
			).rejects.toBeInstanceOf(GoalServiceError);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("fails closed when a required capability is revoked before step or resume", async () => {
		const db = await createTestDatabase();
		try {
			const activeCaps = new Set<string>(["device.control"]);
			const repo = new GoalRepository(() => db);
			const adapters = new GoalAdapterRegistry();
			const fakePort: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: () => true,
				observe: async () => makeFakeObservation("frame-cap"),
				stopActionPolicy: async () => undefined,
			};
			adapters.register(new DeviceGoalAdapter(() => fakePort));
			const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
			const runner = new GoalRunner({
				activeCapabilities: () => activeCaps,
				adapters,
				modelPort: {
					async runGoalTurn() {
						return { text: "GOAL_WAIT: ok" };
					},
				},
				notifier,
				repo,
			});
			const service = new GoalService({
				activeCapabilities: () => activeCaps,
				adapters,
				notifier,
				repo,
				runner,
			});

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Check screen",
				targetId: "android:demo-device",
			});
			await waitFor(() => service.getGoal(groupAdmin, created.goalId).status === "waiting");
			await service.pauseGoal(groupAdmin, { goalId: created.goalId });

			// Revoke device.control capability -> resume must fail closed
			activeCaps.delete("device.control");
			await expect(
				service.resumeGoal(groupAdmin, { goalId: created.goalId }),
			).rejects.toBeInstanceOf(GoalServiceError);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});
});

describe("DeviceGoalAdapter and external device events", () => {
	test("handles stagnant screen detection, stale executionId filtering, human takeover pause, and node disconnect", async () => {
		const db = await createTestDatabase();
		try {
			const stopCalls: Array<{ targetId: string; executionId?: string }> = [];
			const fakePort: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: () => true,
				observe: async () => makeFakeObservation("IDENTICAL_FRAME_BYTES"),
				stopActionPolicy: async (targetId, executionId) => {
					stopCalls.push({ ...(executionId === undefined ? {} : { executionId }), targetId });
					return undefined;
				},
			};
			const repo = new GoalRepository(() => db);
			const adapters = new GoalAdapterRegistry();
			adapters.register(new DeviceGoalAdapter(() => fakePort));
			const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
			let mode: "wait" | "continue" = "wait";
			const runner = new GoalRunner({
				adapters,
				modelPort: {
					async runGoalTurn() {
						return mode === "wait"
							? { text: "GOAL_WAIT: Waiting for battle end" }
							: { text: "GOAL_CONTINUE: Still fighting" };
					},
				},
				notifier,
				repo,
			});
			const service = new GoalService({ adapters, notifier, repo, runner });

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Play mission 1-7",
				targetId: "android:demo-device",
			});
			await waitFor(() => service.getGoal(groupAdmin, created.goalId).status === "waiting");

			// Bind an activeExecutionId on the goal
			const waiting = repo.get(created.goalId)!;
			repo.transition(waiting.id, waiting.version, { activeExecutionId: "exec-current-1" });

			// Stale executionId on legacy autopilot.status must be ignored
			await service.handleExternalEvent({
				executionId: "exec-stale-0",
				kind: "autopilot.status",
				payload: { status: "failed" },
				targetId: "android:demo-device",
			});
			expect(repo.get(created.goalId)!.activeExecutionId).toBe("exec-current-1");

			// Matching executionId on action_policy.status clears activeExecutionId
			await service.handleExternalEvent({
				executionId: "exec-current-1",
				kind: "action_policy.status",
				payload: { status: "completed" },
				targetId: "android:demo-device",
			});
			expect(repo.get(created.goalId)!.activeExecutionId).toBeNull();

			// Human intervention safely pauses the Goal
			await service.handleExternalEvent({
				kind: "human.intervened",
				reason: "physical_mouse_moved",
				targetId: "android:demo-device",
			});
			expect(repo.get(created.goalId)!.status).toBe("paused");
			expect(stopCalls.length).toBeGreaterThanOrEqual(1);

			// Resume and simulate node disconnect -> needs_attention
			await service.resumeGoal(groupAdmin, { goalId: created.goalId });
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");
			await service.handleExternalEvent({
				kind: "node.disconnected",
				reason: "websocket_closed",
				targetIds: ["android:demo-device"],
			});
			expect(repo.get(created.goalId)!.status).toBe("needs_attention");

			// Resume in continue mode with identical frames -> stagnant screen triggers needs_attention
			mode = "continue";
			await service.resumeGoal(groupAdmin, { goalId: created.goalId });
			await waitFor(() => repo.get(created.goalId)!.status === "needs_attention", 4_000);
			expect(repo.get(created.goalId)!.failureReason).toContain("stagnant_screen_detected");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("moves an active action-policy failure or budget exhaustion to needs_attention", async () => {
		const db = await createTestDatabase();
		try {
			const { repo, service } = createDeviceGoalHarness(
				db,
				makeStaticDevicePort("action-policy-frame"),
				async () => ({ text: "GOAL_WAIT: Waiting for action-policy" }),
			);

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Run a local action-policy loop",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");
			const waiting = repo.get(created.goalId)!;
			repo.transition(waiting.id, waiting.version, { activeExecutionId: "exec-failed" });

			await service.handleExternalEvent({
				executionId: "exec-failed",
				kind: "action_policy.status",
				payload: { status: "failed" },
				targetId: "android:demo-device",
			});
			const failed = repo.get(created.goalId)!;
			expect(failed.status).toBe("needs_attention");
			expect(failed.failureReason).toBe("device_action_failed");
			expect(failed.activeExecutionId).toBeNull();

			await service.resumeGoal(groupAdmin, { goalId: created.goalId });
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");
			const resumed = repo.get(created.goalId)!;
			repo.transition(resumed.id, resumed.version, { activeExecutionId: "exec-budget" });
			await service.handleExternalEvent({
				executionId: "exec-budget",
				kind: "action_policy.status",
				payload: { status: "budget_exhausted" },
				targetId: "android:demo-device",
			});
			expect(repo.get(created.goalId)!.status).toBe("needs_attention");
			expect(repo.get(created.goalId)!.failureReason).toBe("device_action_budget_exhausted");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("correlates watcher events by goalId and deduplicates by occurredAtMs", async () => {
		const db = await createTestDatabase();
		try {
			let turns = 0;
			const { repo, service } = createDeviceGoalHarness(
				db,
				makeStaticDevicePort("watcher-frame"),
				async () => {
					turns += 1;
					return { text: "GOAL_WAIT: Waiting for watcher" };
				},
			);

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Wait for a synthetic watcher",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");
			const watcherEvent = {
				goalId: created.goalId,
				kind: "watcher.triggered" as const,
				payload: {
					detail: "synthetic watcher matched",
					occurredAtMs: 1_700_000_000_000,
					watcherId: "watch-synthetic",
				},
				targetId: "android:demo-device",
			};

			await service.handleExternalEvent(watcherEvent);
			await waitFor(() => turns === 2 && repo.get(created.goalId)!.status === "waiting");
			const watcherEvents = repo
				.listEvents(created.goalId)
				.filter((event) => event.eventType === "watcher_triggered");
			expect(watcherEvents).toHaveLength(1);

			await service.handleExternalEvent(watcherEvent);
			await Bun.sleep(50);
			expect(
				repo.listEvents(created.goalId).filter((event) => event.eventType === "watcher_triggered"),
			).toHaveLength(1);
			expect(turns).toBe(2);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("persists sideEffectPending before a device model turn and clears it on a safe outcome", async () => {
		const db = await createTestDatabase();
		try {
			let releaseTurn!: () => void;
			const turnGate = new Promise<void>((resolve) => {
				releaseTurn = resolve;
			});
			const { repo, service } = createDeviceGoalHarness(
				db,
				makeStaticDevicePort("side-effect-frame"),
				async () => {
					await turnGate;
					return { text: "GOAL_WAIT: Safe observation complete" };
				},
			);

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Observe before acting",
				targetId: "android:demo-device",
			});
			await waitFor(() => {
				const goal = repo.get(created.goalId);
				return goal?.status === "running" && goal.checkpoint.sideEffectPending;
			});

			releaseTurn();
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");
			expect(repo.get(created.goalId)!.checkpoint.sideEffectPending).toBe(false);

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("keeps a Goal paused and cancels it even when device cleanup throws", async () => {
		const db = await createTestDatabase();
		try {
			let failCleanup = true;
			const fakePort: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: () => true,
				observe: async () => makeFakeObservation("cleanup-frame"),
				stopActionPolicy: async () => {
					if (failCleanup) {
						failCleanup = false;
						throw new Error("synthetic_cleanup_failure");
					}
					return undefined;
				},
			};
			const repo = new GoalRepository(() => db);
			const adapters = new GoalAdapterRegistry();
			adapters.register(new DeviceGoalAdapter(() => fakePort));
			const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
			const runner = new GoalRunner({
				adapters,
				modelPort: {
					async runGoalTurn() {
						return { text: "GOAL_WAIT: Waiting before pause" };
					},
				},
				notifier,
				repo,
			});
			const service = new GoalService({ adapters, notifier, repo, runner });

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Pause safely",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");

			await expect(service.pauseGoal(groupAdmin, { goalId: created.goalId })).rejects.toThrow(
				"synthetic_cleanup_failure",
			);
			expect(repo.get(created.goalId)!.status).toBe("paused");

			await service.resumeGoal(groupAdmin, { goalId: created.goalId });
			await waitFor(() => repo.get(created.goalId)!.status === "waiting");
			failCleanup = true;
			await expect(service.stopGoal(groupAdmin, { goalId: created.goalId })).rejects.toThrow(
				"synthetic_cleanup_failure",
			);
			expect(repo.get(created.goalId)!.status).toBe("cancelled");
			expect(repo.get(created.goalId)!.failureReason).toBe("stopped_by_user");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("hashes full-frame head/mid/tail + activeApp + frameUnavailableReason, detects frame unavailability & process changes, attaches images, checks snapshot hasTarget, and propagates admin auth for Goal device_exec", async () => {
		// 1. Full-frame fingerprint hashing detects middle/tail differences even with identical first 2048 bytes
		const sharedHead = "A".repeat(2_200);
		const obsA = makeFakeObservation(`${sharedHead}${"B".repeat(2_200)}${"C".repeat(2_200)}`);
		const obsB = makeFakeObservation(`${sharedHead}${"X".repeat(2_200)}${"C".repeat(2_200)}`);
		const obsC = makeFakeObservation(`${sharedHead}${"B".repeat(2_200)}${"Z".repeat(2_200)}`);
		expect(computeObservationFingerprint(obsA)).not.toBe(computeObservationFingerprint(obsB));
		expect(computeObservationFingerprint(obsA)).not.toBe(computeObservationFingerprint(obsC));

		const obsOtherApp: DeviceObservationResult = {
			...obsA,
			activeApp: { packageName: "com.android.launcher3", title: "Launcher" },
		};
		expect(computeObservationFingerprint(obsA)).not.toBe(
			computeObservationFingerprint(obsOtherApp),
		);

		const obsUnavailable: DeviceObservationResult = {
			activeApp: { packageName: "com.hypergryph.arknights", title: "Arknights" },
			capturedAtMs: Date.now(),
			frameUnavailableReason: "waydroid_screencap_timeout",
			resolution: { height: 720, width: 1280 },
			targetId: "android:demo-device",
		};
		expect(computeObservationFingerprint(obsA)).not.toBe(
			computeObservationFingerprint(obsUnavailable),
		);

		// 2. createPluginDeviceGoalPort().hasTarget checks device-control.snapshot instead of hardcoding true
		let snapshotTargets = [{ targetId: "android:demo-device" }];
		const fakePluginHost = {
			async invokeRpc(name: string) {
				if (name === "device-control.snapshot") {
					return { enabled: true, nodes: [{ targets: snapshotTargets }] };
				}
				return undefined;
			},
		};
		const livePort = createPluginDeviceGoalPort(() => fakePluginHost as never);
		expect(await livePort.hasTarget("android:demo-device")).toBe(true);
		snapshotTargets = [];
		expect(await livePort.hasTarget("android:demo-device")).toBe(false);

		// 3. DeviceGoalAdapter attaches frame images, detects activeApp exit/change, and triggers needs_attention on consecutive frame_unavailable
		const db = await createTestDatabase();
		try {
			const capturedPrompts: string[] = [];
			const capturedImages: Array<
				readonly { readonly data: string; readonly mimeType: string }[] | undefined
			> = [];
			let stepIndex = 0;
			const scriptedObs: Array<DeviceObservationResult & { readonly mediaId?: string }> = [
				{
					...makeFakeObservation("FRAME_ARKNIGHTS_1"),
					activeApp: { packageName: "com.hypergryph.arknights", title: "Arknights" },
					mediaId: "media-som-1",
				},
				{
					...makeFakeObservation("FRAME_LAUNCHER_2"),
					activeApp: { packageName: "com.android.launcher3", title: "Launcher" },
					mediaId: "media-som-2",
				},
				obsUnavailable,
				obsUnavailable,
			];
			const fakePort: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: async () => true,
				observe: async () => {
					const obs = scriptedObs[Math.min(stepIndex, scriptedObs.length - 1)]!;
					stepIndex += 1;
					return obs;
				},
				stopActionPolicy: async () => undefined,
			};
			const repo = new GoalRepository(() => db);
			const adapters = new GoalAdapterRegistry();
			adapters.register(new DeviceGoalAdapter(() => fakePort));
			const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
			const runner = new GoalRunner({
				adapters,
				modelPort: {
					async runGoalTurn({ images, prompt }) {
						capturedPrompts.push(prompt);
						capturedImages.push(images);
						return { text: "GOAL_CONTINUE: next step" };
					},
				},
				notifier,
				repo,
			});
			const service = new GoalService({ adapters, notifier, repo, runner });

			const created = await service.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Monitor Arknights battle",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(created.goalId)?.status === "needs_attention", 4_000);

			// Step 1 attached the SoM frame image and persisted mediaId
			expect(capturedImages[0]).toEqual([{ data: "FRAME_ARKNIGHTS_1", mimeType: "image/jpeg" }]);
			expect(capturedPrompts[0]).toContain("mediaId=media-som-1");
			expect(capturedPrompts[0]).toContain("device_observe");

			// Step 2 reported [PROCESS_CHANGED: previous=... -> current=...] when foreground app switched to launcher
			expect(capturedPrompts[1]).toContain(
				"[PROCESS_CHANGED: previous=com.hypergryph.arknights -> current=com.android.launcher3]",
			);

			// Step 3 surfaced frameUnavailableReason without attaching an image; step 4 triggered needs_attention
			expect(capturedPrompts[2]).toContain("frameUnavailableReason=waydroid_screencap_timeout");
			expect(capturedImages[2]).toBeUndefined();
			expect(repo.get(created.goalId)?.failureReason).toBe(
				"frame_unavailable:waydroid_screencap_timeout",
			);

			await service.stop();
		} finally {
			db.$client.close();
		}

		// 4. Goal admin principal propagation allows device_exec for admin-owned Goals and blocks non-admin/group callers
		const tracker = new TurnAuthTracker({} as never);
		tracker.registerGoalPrincipal("goal:admin-owned", { isAdmin: true, senderId: "qq-admin" });
		tracker.registerGoalPrincipal("goal:member-owned", { isAdmin: false, senderId: "qq-member" });
		expect(tracker.goalAdminPrincipal("goal:admin-owned")).toEqual({
			admin: true,
			id: "qq-admin",
			kind: "im",
		});
		expect(tracker.goalAdminPrincipal("goal:member-owned")).toBeUndefined();
		expect(tracker.goalAdminPrincipal("goal:unknown")).toBeUndefined();

		const fenceConfig = parseDeviceControlConfig({});
		expect(
			evaluateCallerAuthorization({ chatKind: "goal", isAdmin: true }, fenceConfig, true),
		).toEqual({ allowed: true });
		expect(
			evaluateCallerAuthorization({ chatKind: "goal", isAdmin: false }, fenceConfig, true),
		).toEqual({ allowed: false, reason: "admin_required" });
		expect(
			evaluateCallerAuthorization({ chatKind: "group", isAdmin: false }, fenceConfig, true),
		).toEqual({ allowed: false, reason: "admin_required" });
	});

	test("aborts hung model turn via stepTimeoutMs, bounds hung observe without deadlocking, and reschedules after version-mismatch throw", async () => {
		const db = await createTestDatabase();
		try {
			const repo = new GoalRepository(() => db);

			// 1. Hung runModelTurn is aborted by stepTimeoutMs, records failureReason, and clears sideEffectPending
			let aborted = false;
			const stepErrors: string[] = [];
			const { service: s1 } = createDeviceGoalHarness(
				db,
				makeStaticDevicePort("watchdog-frame"),
				({ signal }) =>
					new Promise((_r, reject) => {
						signal.addEventListener("abort", () => {
							aborted = true;
							reject(signal.reason ?? new Error("aborted"));
						});
					}),
				{ heartbeatIntervalMs: 25, onStepError: (_id, r) => stepErrors.push(r), stepTimeoutMs: 60 },
			);
			const g1 = await s1.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Watchdog",
				targetId: "android:demo-device",
			});
			await waitFor(() => repo.get(g1.goalId)?.status === "needs_attention", 2_000);
			expect(aborted).toBe(true);
			expect(repo.get(g1.goalId)!.failureReason).toContain("step_timeout:60ms");
			expect(repo.get(g1.goalId)!.checkpoint.sideEffectPending).toBe(false);
			expect(stepErrors.some((r) => r.includes("step_timeout:60ms"))).toBe(true);
			await s1.stop();

			// 2. Hung devicePort.observe times out and does not deadlock subsequent steps
			let observeCalls = 0;
			const flakyPort = createPluginDeviceGoalPort(
				() =>
					({
						invokeRpc: async (name: string) =>
							name === "device-control.snapshot"
								? { enabled: true, nodes: [{ targets: [{ targetId: "android:flaky" }] }] }
								: ++observeCalls === 1
									? await new Promise(() => {})
									: makeFakeObservation("recovered-frame"),
					}) as never,
				{ hasTargetTimeoutMs: 40, observeTimeoutMs: 40 },
			);
			const { service: s2 } = createDeviceGoalHarness(db, flakyPort, async () => ({
				text: "GOAL_DONE: recovered",
			}));
			const g2 = await s2.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Recover observe",
				targetId: "android:flaky",
			});
			await waitFor(() => repo.get(g2.goalId)?.status === "completed", 3_000);
			expect(observeCalls).toBe(2);
			await s2.stop();

			// 3. Version bump (update_objective) while a step throws reschedules cleanly instead of stranding in running
			let turnCalls = 0;
			let releaseFirst!: () => void;
			const gate = new Promise<void>((r) => {
				releaseFirst = r;
			});
			const { service: s3 } = createDeviceGoalHarness(
				db,
				makeStaticDevicePort("race-frame"),
				async ({ goal }) => {
					if (++turnCalls === 1) {
						await gate;
						throw new Error("mid_step_failure");
					}
					return { text: `GOAL_DONE: ${goal.objective}` };
				},
			);
			const g3 = await s3.startGoal(groupAdmin, {
				adapterKind: "device",
				objective: "Initial",
				targetId: "android:demo-device",
			});
			await waitFor(() => turnCalls === 1 && repo.get(g3.goalId)?.status === "running");
			const cur = repo.get(g3.goalId)!;
			repo.transition(cur.id, cur.version, { objective: "Updated objective" });
			releaseFirst();
			await waitFor(() => repo.get(g3.goalId)?.status === "completed", 2_000);
			expect(turnCalls).toBe(2);
			expect(repo.get(g3.goalId)?.summary).toBe("Updated objective");
			await s3.stop();
		} finally {
			db.$client.close();
		}
	});
});
