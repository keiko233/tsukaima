import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type {
	GoalRecord,
	InboxListOutput,
	RealtimeSessionSummary,
	UpgradeRecord,
} from "@tsukaima/contracts";
import { createRootAuthChain } from "@tsukaima/core";
import { agentTasks, auditLog, goals, requests, runtimeUpgrades } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import { createLogger } from "../src/logging.ts";
import { createLiveEventStream } from "../src/services/event-stream.ts";
import { HookBus } from "../src/services/hook-bus.ts";
import { InboxChangeNotifier } from "../src/services/inbox/inbox-notifier.ts";
import { InboxService } from "../src/services/inbox/inbox-service.ts";
import { createLocalChat } from "../src/services/webui.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function createTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), prefix));
	directories.push(dir);
	return dir;
}

async function rpc<T = Record<string, unknown>>(
	app: ReturnType<typeof createApp>["app"],
	path: string,
	input: unknown,
	cookie?: string,
): Promise<{ readonly body: T; readonly status: number }> {
	const response = await app.handle(
		new Request(`http://localhost/rpc/${path}`, {
			body: JSON.stringify(input === undefined ? {} : { json: input }),
			headers: {
				"content-type": "application/json",
				...(cookie === undefined ? {} : { cookie }),
			},
			method: "POST",
		}),
	);
	const envelope = (await response.json()) as { json?: unknown };
	const value = (envelope.json ?? envelope) as T;
	return { body: value, status: response.status };
}

function adminEnv(directory: string): Record<string, string> {
	return {
		TSUKAIMA_ADMIN_PASSWORD: "synthetic-inbox-password",
		TSUKAIMA_ADMIN_USERNAME: "operator",
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7421",
	};
}

function fakeVoiceSession(approvalId: string, expiresAt: string): RealtimeSessionSummary {
	return {
		hardDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
		interactionId: "interaction-1",
		modelId: "fake-live",
		pendingApproval: {
			approvalId,
			call: {
				arguments: {
					intentSummary: "Synthetic tap",
					referenceFrameSeq: 1,
					steps: [{ kind: "wait_ui", textContains: "Synthetic", timeoutMs: 1_000 }],
				},
				toolName: "realtime_device_act",
			},
			expiresAt,
		},
		providerId: "fake",
		realtimeSessionId: "rtc_000000000000000000000001",
		targetId: "device-1",
		transport: "server_ws",
	};
}

function fakeGoalRecord(id: string, sessionId: string, updatedAt: string): GoalRecord {
	return {
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: {
			maxActions: 10,
			maxConsecutiveFailures: 3,
			maxIdleMs: 60_000,
			maxModelTurns: 10,
			maxWallTimeMs: 60_000,
		},
		checklist: [],
		checkpoint: { lastReason: "needs review", sideEffectPending: false },
		constraints: [],
		createdAt: updatedAt,
		durableConversationId: `goal:${id}`,
		failureReason: "step stalled",
		id,
		lastHeartbeatAt: updatedAt,
		nextRunAt: null,
		notebookKey: null,
		notificationState: { lastNotifiedEventSeq: 0, terminalNotified: false },
		objective: "Synthetic goal objective",
		originChatKind: "webui",
		ownerDisplayName: "Operator",
		ownerIsAdmin: true,
		ownerPlatformId: null,
		ownerUserId: "operator",
		parentChatObjectId: null,
		parentSessionId: null,
		sessionId,
		stage: "running",
		status: "needs_attention",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		summary: null,
		targetId: null,
		title: "Synthetic Goal",
		updatedAt,
		usage: {
			actions: 1,
			consecutiveFailures: 1,
			estimatedCostUsd: 0,
			fastPathSteps: 0,
			fastPathTurns: 0,
			modelTurns: 1,
			stagnantObservations: 0,
			toolCalls: 0,
			wallTimeMs: 100,
		},
		version: 1,
	};
}

function fakeUpgradeRecord(id: string, updatedAt: string): UpgradeRecord {
	return {
		ahead: 0,
		autoFinalize: false,
		behind: 2,
		branch: "main",
		completedAt: null,
		createdAt: updatedAt,
		currentCommit: "aaaaaaa",
		currentVersion: "1.0.0",
		error: null,
		id,
		mode: "fast_forward",
		remote: "origin",
		restartId: null,
		status: "ready",
		targetCommit: "bbbbbbb",
		targetVersion: "1.1.0",
		taskId: null,
		updatedAt,
		upstreamRef: "refs/remotes/origin/main",
		workspaceSessionId: null,
		worktreePath: null,
	};
}

describe("admin.inbox", () => {
	test("rejects unauthenticated callers", async () => {
		const dir = await createTempDir("tsukaima-inbox-auth-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const res = await rpc<{ code?: string }>(app, "admin/inbox/list", {});
			expect(res.status).toBe(401);
			expect(res.body.code).toBe("UNAUTHENTICATED");
		} finally {
			await lifecycle.stop();
		}
	});

	test("returns one item per source and removes each when answered", async () => {
		const dir = await createTempDir("tsukaima-inbox-all-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "operator", "synthetic-inbox-password");
			const db = lifecycle.domainDatabase!;
			const chat = await createLocalChat(lifecycle, {
				sessionTitle: "Inbox Test Session",
				title: "Inbox Test Chat",
			});
			const durableConversationId = lifecycle.durableConversationIdForSession(chat.sessionId)!;

			// 1. Task source (live waiting_input waiter)
			let releaseTask!: () => void;
			const taskPaused = new Promise<void>((resolve) => {
				releaseTask = resolve;
			});
			const authChain = createRootAuthChain({
				principal: { chatKind: "webui", id: "operator", isAdmin: true, kind: "web" },
				profileId: "workspace",
				requestedCapabilities: [],
				rootConversationId: chat.sessionId,
				surface: "workspace",
			});
			const outcome = await lifecycle.agentTasks.executeManaged({
				args: { command: "echo ok" },
				authChain,
				blockingMode: "always_async",
				canonicalName: "synthetic.approval_tool",
				driver: "plugin_tool",
				execute: async (_signal, reporter) => {
					const answer = await reporter.requestInput({
						kind: "approval",
						prompt: "Run synthetic command?",
					});
					releaseTask();
					return {
						output: [{ text: answer.approved ? "approved" : "denied", type: "text" }],
					};
				},
				ownerDurableConversationId: durableConversationId,
				sideEffect: "mutating",
				toolName: "synthetic_shell",
			});
			const taskId = outcome.taskId;
			for (let i = 0; i < 40; i += 1) {
				const rec = await lifecycle.agentTaskStore.getById(taskId);
				if (rec?.status === "waiting_input") break;
				await Bun.sleep(10);
			}

			// 2. Contact request source
			const channelId = "fake-inbox-channel";
			lifecycle.channels.register({
				capabilities: () => ["send.text"],
				diagnostics: () => ({ connected: true, id: channelId, kind: "fake", state: "connected" }),
				id: channelId,
				kind: "fake",
				onEnvelope: () => undefined,
				resolveRequest: async () => undefined,
				send: async () => ({ platformMessageId: "msg-1" }),
				start: async () => undefined,
				stop: async () => undefined,
			});
			await lifecycle.processRequest({
				accountId: "bot-acct",
				channelId,
				comment: "PRIVATE_REQUEST_COMMENT_SHOULD_NOT_LEAK",
				flag: "flag-inbox-1",
				kind: "friend",
				receivedAtMs: Date.now() - 5_000,
				requesterDisplayName: "Synthetic Friend",
				requesterId: "user-ext-1",
			});
			const [requestRow] = await db
				.select()
				.from(requests)
				.where(eq(requests.flag, "flag-inbox-1"));
			expect(requestRow).toBeDefined();

			// 3. Memory source (two pending rows aggregate into one item)
			const m1 = await lifecycle.memory.create({
				kind: "fact",
				scope: "global",
				status: "pending",
				summary: "Pending memory one",
			});
			const m2 = await lifecycle.memory.create({
				kind: "fact",
				scope: "global",
				status: "pending",
				summary: "Pending memory two",
			});

			// 4. Goal source (needs_attention)
			const goalId = `goal_${randomUUID().slice(0, 8)}`;
			const nowIso = new Date().toISOString();
			await db.insert(goals).values({
				adapterKind: "workflow",
				allowedCapabilitiesJson: "[]",
				budgetJson: "{}",
				checklistJson: "[]",
				checkpointJson: "{}",
				constraintsJson: "[]",
				createdAt: nowIso,
				durableConversationId: `goal:${goalId}`,
				failureReason: "synthetic pause reason",
				id: goalId,
				notificationStateJson: "{}",
				objective: "Synthetic objective",
				ownerIsAdmin: 1,
				sessionId: chat.sessionId,
				stage: "running",
				status: "needs_attention",
				stopPolicyJson: "{}",
				title: "Synthetic Goal",
				updatedAt: nowIso,
				usageJson: "{}",
				version: 1,
			});

			// 5. Upgrade source (newest record is ready)
			const upgradeId = `upg_${randomUUID().slice(0, 8)}`;
			const nowMs = Date.now();
			await db.insert(runtimeUpgrades).values({
				ahead: 0,
				autoFinalize: false,
				behind: 1,
				branch: "main",
				createdAtMs: nowMs,
				currentCommit: "1111111",
				currentVersion: "1.0.0",
				id: upgradeId,
				mode: "fast_forward",
				remote: "origin",
				status: "ready",
				targetCommit: "2222222",
				targetVersion: "1.0.1",
				updatedAtMs: nowMs,
				upstreamRef: "refs/remotes/origin/main",
			});

			// Verify all 5 live-DB sources through the RPC endpoint
			const listRes = await rpc<InboxListOutput>(app, "admin/inbox/list", {}, cookie);
			expect(listRes.status).toBe(200);
			expect(listRes.body.failedSources).toEqual([]);

			const sources = new Set(listRes.body.items.map((item) => item.source));
			expect(sources).toEqual(new Set(["task", "goal", "request", "memory", "upgrade"]));

			const taskItem = listRes.body.items.find((item) => item.source === "task");
			expect(taskItem?.source === "task" && taskItem.resumable).toBe(true);
			expect(taskItem?.kind).toBe("approval");
			expect(taskItem?.blocking).toBe(true);
			expect(taskItem?.context.sessionTitle).toBe("Inbox Test Session");
			expect(taskItem?.context.chatTitle).toBe("Inbox Test Chat");

			const goalItem = listRes.body.items.find((item) => item.source === "goal");
			expect(goalItem?.source === "goal" && goalItem.goal.id).toBe(goalId);
			expect(goalItem?.source === "goal" && goalItem.goal.authChainSnapshotJson).toBeUndefined();

			const requestItem = listRes.body.items.find((item) => item.source === "request");
			expect(requestItem?.source === "request" && requestItem.channelConnected).toBe(true);

			const memoryItem = listRes.body.items.find((item) => item.source === "memory");
			expect(memoryItem?.source === "memory" && memoryItem.id).toBe("memory:pending");
			expect(memoryItem?.source === "memory" && memoryItem.total).toBe(2);
			expect(memoryItem?.source === "memory" && memoryItem.memories.length).toBe(2);

			const upgradeItem = listRes.body.items.find((item) => item.source === "upgrade");
			expect(upgradeItem?.source === "upgrade" && upgradeItem.upgrade.id).toBe(upgradeId);

			// Also verify the voice source & disappearance via InboxService directly
			let voicePending: RealtimeSessionSummary[] = [
				fakeVoiceSession("approval-1", new Date(Date.now() + 15_000).toISOString()),
			];
			const voiceInbox = new InboxService({
				logger: createLogger({ level: "error" }),
				ports: {
					channels: { get: () => undefined },
					database: () => db,
					goals: { listNeedsAttention: () => [fakeGoalRecord("g-1", chat.sessionId, nowIso)] },
					realtime: { listSessions: () => voicePending },
					tasks: { hasLiveInputWaiter: () => false, listWaitingInput: async () => [] },
					upgrades: { status: async () => fakeUpgradeRecord("u-1", nowIso) },
				},
			});
			const withVoice = await voiceInbox.list();
			expect(withVoice.items.some((item) => item.id === "voice:approval-1")).toBe(true);
			voicePending = [];
			const withoutVoice = await voiceInbox.list();
			expect(withoutVoice.items.some((item) => item.source === "voice")).toBe(false);

			// Answer task, request, memories, goal, and upgrade — each should disappear
			await rpc(app, "admin/tasks/supplyInput", { approved: true, taskId }, cookie);
			await taskPaused;

			await rpc(
				app,
				"admin/requests/respond",
				{ action: "approve", reason: "SECRET_REASON", requestId: requestRow!.id },
				cookie,
			);
			await rpc(app, "admin/memory/approve", { id: m1.memory.id }, cookie);
			await rpc(app, "admin/memory/reject", { id: m2.memory.id }, cookie);
			await db.update(goals).set({ status: "paused" }).where(eq(goals.id, goalId));
			await db
				.update(runtimeUpgrades)
				.set({ status: "completed" })
				.where(eq(runtimeUpgrades.id, upgradeId));

			const after = await rpc<InboxListOutput>(app, "admin/inbox/list", {}, cookie);
			expect(after.status).toBe(200);
			expect(after.body.items).toEqual([]);
			expect(after.body.handled.length).toBe(2);
			expect(
				after.body.handled.some((h) => h.source === "request" && h.outcome === "approved"),
			).toBe(true);
			expect(after.body.handled.some((h) => h.source === "task" && h.outcome === "allowed")).toBe(
				true,
			);
			const serializedHandled = JSON.stringify(after.body.handled);
			expect(serializedHandled).not.toContain("PRIVATE_REQUEST_COMMENT_SHOULD_NOT_LEAK");
			expect(serializedHandled).not.toContain("SECRET_REASON");
		} finally {
			await lifecycle.stop();
		}
	});

	test("isolates failing sources into failedSources without failing the call", async () => {
		const dir = await createTempDir("tsukaima-inbox-fail-");
		const { lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const db = lifecycle.domainDatabase!;
			const nowIso = new Date().toISOString();
			const service = new InboxService({
				logger: lifecycle.logger,
				ports: {
					channels: { get: () => undefined },
					database: () => db,
					goals: {
						listNeedsAttention: () => {
							throw new Error("goals adapter boom");
						},
					},
					realtime: {
						listSessions: () => [
							fakeVoiceSession("approval-ok", new Date(Date.now() + 10_000).toISOString()),
						],
					},
					tasks: {
						hasLiveInputWaiter: () => false,
						listWaitingInput: async () => {
							throw new Error("tasks adapter boom");
						},
					},
					upgrades: {
						status: async () => fakeUpgradeRecord("upg-ok", nowIso),
					},
				},
			});

			const out = await service.list();
			expect(new Set(out.failedSources)).toEqual(new Set(["goal", "task"]));
			expect(out.items.map((item) => item.source).toSorted()).toEqual(["upgrade", "voice"]);
		} finally {
			await lifecycle.stop();
		}
	});

	test("marks persisted waiting_input tasks as resumable false after restart", async () => {
		const dir = await createTempDir("tsukaima-inbox-restart-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "operator", "synthetic-inbox-password");
			const db = lifecycle.domainDatabase!;
			const chat = await createLocalChat(lifecycle, {
				sessionTitle: "Restart Test Session",
				title: "Restart Test",
			});
			const durableConversationId = lifecycle.durableConversationIdForSession(chat.sessionId)!;
			const nowMs = Date.now();
			const taskId = "tsk_00000000dead";
			await db.insert(agentTasks).values({
				argsSummaryJson: JSON.stringify({ step: 1 }),
				authChainSnapshotJson: "{}",
				blockingMode: "always_async",
				cancelOnParentInterrupt: 0,
				canonicalName: "synthetic.restart_tool",
				createdAtMs: nowMs,
				deadlineAtMs: nowMs + 60_000,
				detached: 1,
				driver: "plugin_tool",
				heartbeatAtMs: nowMs,
				id: taskId,
				idempotencyKey: "idem-restart-1",
				inlineGraceMs: 0,
				inputRequestJson: JSON.stringify({ kind: "approval", prompt: "Continue?" }),
				maxDurationMs: 60_000,
				originMessageSeq: 0,
				ownerDurableConversationId: durableConversationId,
				ownerSessionId: chat.sessionId,
				ownerSurface: "workspace",
				retryable: 0,
				rootConversationId: chat.sessionId,
				sideEffect: "mutating",
				status: "waiting_input",
				toolName: "restart_tool",
				traceId: "trace-restart-1",
				updatedAtMs: nowMs,
				wakeupPolicy: "auto_wake",
			});

			const res = await rpc<InboxListOutput>(app, "admin/inbox/list", {}, cookie);
			expect(res.status).toBe(200);
			const taskItem = res.body.items.find((item) => item.id === `task:${taskId}`);
			expect(taskItem).toBeDefined();
			expect(taskItem?.source === "task" && taskItem.resumable).toBe(false);
		} finally {
			await lifecycle.stop();
		}
	});

	test("caps handled window at 7 days, limits to 50 newest first, and excludes message content", async () => {
		const dir = await createTempDir("tsukaima-inbox-handled-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "operator", "synthetic-inbox-password");
			const db = lifecycle.domainDatabase!;
			const nowMs = Date.now();

			// Insert 1 record older than 7 days (must be excluded even if handledSince is 30 days ago)
			const tenDaysAgo = new Date(nowMs - 10 * 24 * 60 * 60_000).toISOString();
			await db.insert(requests).values({
				accountId: "bot",
				channelId: "ch",
				comment: "OLD_COMMENT",
				createdAt: tenDaysAgo,
				flag: "flag-old",
				id: "req-old",
				kind: "friend",
				requesterDisplayName: "Old Requester",
				requesterExternalId: "old-ext",
				resolutionAction: "approve",
				resolvedAt: tenDaysAgo,
				status: "approved",
				updatedAt: tenDaysAgo,
			});

			// Insert 30 resolved requests and 30 task audit rows within 2 days -> total 60, capped at 50
			for (let i = 0; i < 30; i += 1) {
				const ts = new Date(nowMs - (i + 1) * 60_000).toISOString();
				await db.insert(requests).values({
					accountId: "bot",
					channelId: "ch",
					comment: `PRIVATE_COMMENT_${i}`,
					createdAt: ts,
					flag: `flag-${i}`,
					id: `req-${i}`,
					kind: "friend",
					requesterDisplayName: `Friend ${i}`,
					requesterExternalId: `ext-${i}`,
					resolutionAction: i % 2 === 0 ? "approve" : "reject",
					resolutionReason: `PRIVATE_REASON_${i}`,
					resolvedAt: ts,
					status: i % 2 === 0 ? "approved" : "rejected",
					updatedAt: ts,
				});
				await db.insert(auditLog).values({
					action: "agent_task.input_supplied",
					actorId: "operator",
					actorKind: "user",
					id: `aud-${i}`,
					occurredAt: new Date(nowMs - (i + 1) * 60_000 - 1_000).toISOString(),
					payloadJson: JSON.stringify({
						approved: true,
						inputSummary: { secret: `SECRET_INPUT_${i}` },
					}),
					result: "ok",
					targetId: `tsk_00000000${String(i).padStart(4, "0")}`,
					targetKind: "agent-task",
				});
			}

			const thirtyDaysAgo = new Date(nowMs - 30 * 24 * 60 * 60_000).toISOString();
			const res = await rpc<InboxListOutput>(
				app,
				"admin/inbox/list",
				{ handledSince: thirtyDaysAgo },
				cookie,
			);
			expect(res.status).toBe(200);
			expect(res.body.handled.length).toBe(50);
			expect(res.body.handled.some((h) => h.id === "request:req-old")).toBe(false);

			for (let i = 1; i < res.body.handled.length; i += 1) {
				expect(Date.parse(res.body.handled[i - 1]!.handledAt)).toBeGreaterThanOrEqual(
					Date.parse(res.body.handled[i]!.handledAt),
				);
			}
			const serialized = JSON.stringify(res.body.handled);
			expect(serialized).not.toContain("PRIVATE_COMMENT_");
			expect(serialized).not.toContain("PRIVATE_REASON_");
			expect(serialized).not.toContain("SECRET_INPUT_");
		} finally {
			await lifecycle.stop();
		}
	});

	test("coalesces bursts and emits inbox.changed over the live event stream", async () => {
		const hooks = new HookBus(createLogger({ level: "error" }));
		const events: unknown[] = [];
		hooks.on("inbox.changed", (payload) => {
			events.push(payload);
		});
		const notifier = new InboxChangeNotifier({ coalesceMs: 25, hooks });
		notifier.notify();
		notifier.notify();
		notifier.notify();
		await Bun.sleep(60);
		expect(events.length).toBe(1);
		notifier.dispose();

		const dir = await createTempDir("tsukaima-inbox-sse-");
		const { lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		const controller = new AbortController();
		try {
			const response = createLiveEventStream(
				lifecycle,
				new Request("http://localhost/api/events", { signal: controller.signal }),
				{ heartbeatMs: 60_000 },
			);
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();

			// Trigger two rapid pending memory creates; expect a single coalesced inbox.changed frame
			await lifecycle.memory.create({
				kind: "fact",
				scope: "global",
				status: "pending",
				summary: "Burst item 1",
			});
			await lifecycle.memory.create({
				kind: "fact",
				scope: "global",
				status: "pending",
				summary: "Burst item 2",
			});

			let buffer = "";
			const deadline = Date.now() + 2_000;
			while (Date.now() < deadline) {
				const chunk = await Promise.race([
					reader.read(),
					Bun.sleep(150).then(() => ({ done: false, value: undefined })),
				]);
				if (chunk.value !== undefined) buffer += decoder.decode(chunk.value, { stream: true });
				if (buffer.includes("event: inbox.changed")) break;
			}
			expect(buffer).toContain("event: inbox.changed");
		} finally {
			controller.abort();
			await lifecycle.stop();
		}
	});

	test("memory.update({status: 'pending'}) restores only that memory after approve or reject", async () => {
		const dir = await createTempDir("tsukaima-inbox-memory-undo-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "operator", "synthetic-inbox-password");
			const a = await lifecycle.memory.create({
				content: "Operator prefers dark mode in the editor",
				kind: "preference",
				scope: "global",
				status: "pending",
				summary: "Operator prefers dark mode",
			});
			const b = await lifecycle.memory.create({
				content: "Operator does not prefer dark mode in the editor",
				kind: "preference",
				scope: "global",
				status: "active",
				summary: "Operator does not prefer dark mode",
			});
			const c = await lifecycle.memory.create({
				content: "Operator uses UTC timestamps",
				kind: "preference",
				scope: "global",
				status: "pending",
				summary: "Operator uses UTC timestamps",
			});

			// Approve a, then undo back to pending
			await rpc(app, "admin/memory/approve", { id: a.memory.id }, cookie);
			await rpc(app, "admin/memory/update", { id: a.memory.id, status: "pending" }, cookie);
			expect((await lifecycle.memory.get(a.memory.id))?.status).toBe("pending");
			expect((await lifecycle.memory.get(b.memory.id))?.status).toBe("active");
			expect((await lifecycle.memory.get(c.memory.id))?.status).toBe("pending");

			// Reject c, then undo back to pending
			await rpc(app, "admin/memory/reject", { id: c.memory.id }, cookie);
			expect((await lifecycle.memory.get(c.memory.id))?.status).toBe("rejected");
			await rpc(app, "admin/memory/update", { id: c.memory.id, status: "pending" }, cookie);
			expect((await lifecycle.memory.get(c.memory.id))?.status).toBe("pending");
			expect((await lifecycle.memory.get(a.memory.id))?.status).toBe("pending");
			expect((await lifecycle.memory.get(b.memory.id))?.status).toBe("active");
		} finally {
			await lifecycle.stop();
		}
	});
});
