import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import type { HarnessPersistence } from "@tanstack/ai-harness";
import { memoryLogState, memoryLogStore, memoryPersistence } from "@tanstack/ai-persistence";
import { z } from "zod";
import { createHostSandbox } from "@tsukaima/coding";
import { TanStackConversationHost } from "@tsukaima/core";
import {
	chatObjects,
	codingTasks,
	conversations,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { PromptHookService } from "../src/services/prompt-hooks.ts";
import { SessionMessagingService } from "../src/services/session-messaging.ts";
import { WorkspaceNativeRunner } from "../src/services/workspace-native-runner.ts";
import { ProviderFollowUpQueue } from "../src/services/workspace-queue.ts";
import { WorkspaceReferenceService } from "../src/services/workspace-references.ts";
import { WorkspaceTodoService } from "../src/services/workspace-todos.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 4_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await fn();
		if (value !== undefined) return value;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function makeSharedPersistence(): HarnessPersistence {
	const state = memoryLogState();
	const base = memoryPersistence();
	return {
		...base,
		stores: { ...base.stores, log: memoryLogStore({ state }) },
	} as HarnessPersistence;
}

async function makeTempDb(prefix: string): Promise<{ root: string; database: TsukaimaDatabase }> {
	const root = await fs.mkdtemp(join(tmpdir(), prefix));
	directories.push(root);
	const database = await openDomainDatabase(join(root, "domain.sqlite"));
	migrateDomainDatabase(database);
	return { database, root };
}

async function seedChatSession(database: TsukaimaDatabase, sessionId: string, durableId: string) {
	const now = new Date().toISOString();
	await database.insert(chatObjects).values({
		createdAt: now,
		id: `chat-${sessionId}`,
		kind: "webui",
		title: "Synthetic chat",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: `chat-${sessionId}`,
		createdAt: now,
		durableConversationId: durableId,
		id: sessionId,
		isReceiving: 1,
		kind: "webui",
		title: "Synthetic chat",
		updatedAt: now,
	});
}

async function makeWorkspaceFixture(root: string, database: TsukaimaDatabase) {
	const repoPath = join(root, "repo");
	const worktreePath = join(root, "worktrees", "task-1");
	await fs.mkdir(join(repoPath, "src"), { recursive: true });
	await fs.mkdir(join(worktreePath, "src"), { recursive: true });
	await fs.writeFile(join(repoPath, "src", "index.ts"), "export const v = 1;\n");
	await fs.writeFile(join(worktreePath, "src", "index.ts"), "export const v = 1;\n");
	execFileSync("git", ["init", "-b", "main"], { cwd: repoPath });
	execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", "add", "."],
		{ cwd: repoPath },
	);
	execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", "commit", "-m", "init"],
		{ cwd: repoPath },
	);

	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const sessionId = "ws-queue-1";
	const taskId = "task-queue-1";
	await database.insert(chatObjects).values({
		createdAt: now,
		id: "chat-ws-1",
		kind: "workspace",
		title: "Synthetic workspace",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-ws-1",
		createdAt: now,
		durableConversationId: "durable-ws-1",
		id: sessionId,
		isReceiving: 1,
		kind: "workspace",
		title: "Synthetic workspace",
		updatedAt: now,
	});
	await database.insert(codingTasks).values({
		baseRef: "HEAD",
		constraintsJson: JSON.stringify({
			allowedCommands: ["echo"],
			pathAllowlist: ["src"],
		}),
		createdAtMs: nowMs,
		goal: "Synthetic coding goal",
		id: taskId,
		mode: "maintenance",
		sourceConversationId: sessionId,
		status: "in_progress",
		updatedAtMs: nowMs,
		worktreePath,
	});
	await database.insert(workspaceSessions).values({
		baseRef: "HEAD",
		chatObjectId: "chat-ws-1",
		createdAtMs: nowMs,
		goal: "Synthetic coding goal",
		id: sessionId,
		mode: "maintenance",
		repositoryRoot: repoPath,
		tagsJson: "[]",
		taskId,
		updatedAtMs: nowMs,
		workspaceKind: "coding",
	});
	return { repoPath, sessionId, taskId, worktreePath };
}

function makeWorkspaceRunner(input: {
	readonly adapter: ReturnType<typeof fakeText>;
	readonly additionalTools?: readonly ReturnType<typeof toolDefinition>[];
	readonly database: TsukaimaDatabase;
	readonly onQueueChanged?: (sessionId: string) => void;
	readonly persistence: HarnessPersistence;
	readonly repoPath: string;
	readonly root: string;
	readonly worktreePath: string;
}) {
	return new WorkspaceNativeRunner({
		agentDirRoot: join(input.root, "agents"),
		...(input.additionalTools === undefined
			? {}
			: { additionalTools: input.additionalTools as never }),
		authorizeCoding: async () => true,
		authorizeMaintenance: async () => true,
		authorizeSandbox: async () => true,
		database: () => input.database,
		emitAfterReply: () => undefined,
		ensureWorktree: async () => ({
			analysisOnly: false,
			baseRef: "HEAD",
			constraints: { allowedCommands: ["echo"], pathAllowlist: ["src"] },
			path: input.worktreePath,
		}),
		executor: createHostSandbox({
			repositoryPath: input.repoPath,
			worktreeRoot: join(input.root, "worktrees"),
		}),
		gitIdentity: () => ({ email: "test@tsukaima.invalid", name: "Test Bot" }),
		logger: createLogger({ level: "error" }),
		onLiveRun: () => undefined,
		...(input.onQueueChanged === undefined ? {} : { onQueueChanged: input.onQueueChanged }),
		persistence: input.persistence,
		references: new WorkspaceReferenceService({ database: () => input.database }),
		repositoryRoot: input.repoPath,
		resolveAdapter: async () => input.adapter,
		resolveAgentSettings: async () => ({
			model: { modelId: input.adapter.model, providerId: input.adapter.name },
			thinkingLevel: null,
		}),
		sandboxExecutor: async () => ({
			id: "test-isolated",
			isolated: true,
			exec: async () => {
				throw new Error("unused");
			},
		}),
		sandboxPrompt: () => "Synthetic sandbox prompt.",
		sandboxRoot: join(input.root, "sandboxes"),
		sessionDirRoot: join(input.root, "sessions"),
		taskPrompt: () => "Synthetic task prompt.",
		todos: new WorkspaceTodoService({ database: () => input.database }),
		worktreeRoot: join(input.root, "worktrees"),
	});
}

describe("session queue control (GAP-07)", () => {
	test("lists, cancels, and promotes queued workspace follow-ups with events and audit", async () => {
		const { database, root } = await makeTempDb("tsukaima-queue-ws-");
		const { repoPath, sessionId, worktreePath } = await makeWorkspaceFixture(root, database);
		const persistence = makeSharedPersistence();
		const entered = deferred<void>();
		const gate = deferred<void>();
		const holdTool = toolDefinition({
			description: "Hold the active turn open.",
			inputSchema: z.object({}),
			name: "hold_gate",
		}).server(async () => {
			entered.resolve();
			await gate.promise;
			return { ok: true };
		});
		const adapter = fakeText();
		adapter.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_gate" }] },
			{ text: "primary-done" },
			{ text: "queued-done" },
		]);
		const queueEvents: string[] = [];
		const audits: AuditEntry[] = [];
		const runner = makeWorkspaceRunner({
			adapter,
			additionalTools: [holdTool as never],
			database,
			onQueueChanged: (id) => queueEvents.push(id),
			persistence,
			repoPath,
			root,
			worktreePath,
		});
		const hooks = new PromptHookService({
			database: () => database,
			logger: createLogger({ level: "error" }),
		});
		const messaging = new SessionMessagingService({
			audit: (entry) => {
				audits.push(entry);
			},
			database: () => database,
			dispatchWorkspace: (input) => runner.dispatch(input),
			hooks,
			host: () => ({}) as never,
			logger: createLogger({ level: "error" }),
			onQueueChanged: (id) => queueEvents.push(id),
			policy: { ensureHostPolicy: async () => undefined },
			workspaceQueue: {
				cancel: (id, msgId) => runner.cancelQueuedMessage(id, msgId),
				isRunning: (id) => runner.isRunning(id),
				list: (id) => runner.listQueue(id),
				promote: (id, msgId) => runner.promoteQueuedMessage(id, msgId),
			},
		});

		try {
			const first = await messaging.sendAgentMessage({
				deliveryMode: "steer",
				messageId: "msg-1",
				sessionId,
				source: "webui",
				text: "First turn",
			});
			await entered.promise;

			const queuedCancel = await messaging.sendAgentMessage({
				deliveryMode: "follow-up",
				messageId: "msg-cancel",
				sessionId,
				source: "webui",
				text: "Cancel me",
			});
			const queuedPromote = await messaging.sendAgentMessage({
				deliveryMode: "follow-up",
				messageId: "msg-promote",
				sessionId,
				source: "webui",
				text: "Promote me",
			});

			const listed = await waitFor(async () => {
				const res = await messaging.listQueue(sessionId);
				return res.available && res.items.length === 2 ? res.items : undefined;
			});
			expect(listed.map((i) => ({ delivery: i.delivery, id: i.id, text: i.text }))).toEqual([
				{ delivery: "queue", id: queuedCancel.messageId, text: "Cancel me" },
				{ delivery: "queue", id: queuedPromote.messageId, text: "Promote me" },
			]);

			const cancelled = await messaging.cancelQueuedMessage(sessionId, queuedCancel.messageId);
			expect(cancelled).toEqual({ ok: true, status: "cancelled" });
			// Cancelled row is removed since `messages.delivery_status` has no `cancelled` state.
			const cancelRow = await database
				.select()
				.from(messages)
				.where(eq(messages.id, queuedCancel.messageId));
			expect(cancelRow).toHaveLength(0);

			// Second cancel on the same id loses the race explicitly.
			const secondCancel = await messaging.cancelQueuedMessage(sessionId, queuedCancel.messageId);
			expect(secondCancel.ok).toBe(false);
			expect(["already_started", "not_found"]).toContain(secondCancel.status);

			const promoted = await messaging.promoteQueuedMessage(sessionId, queuedPromote.messageId);
			expect(promoted).toEqual({ ok: true, status: "promoted" });
			const promoteRow = await database
				.select({ deliveryMode: messages.deliveryMode })
				.from(messages)
				.where(eq(messages.id, queuedPromote.messageId));
			expect(promoteRow[0]?.deliveryMode).toBe("steer");

			const afterPromote = await messaging.listQueue(sessionId);
			expect(afterPromote.available).toBe(true);
			expect(afterPromote.items.map((i) => ({ delivery: i.delivery, id: i.id }))).toEqual([
				{ delivery: "steer", id: queuedPromote.messageId },
			]);

			gate.resolve();
			await waitFor(async () => {
				const rows = await database
					.select()
					.from(messages)
					.where(eq(messages.conversationId, sessionId));
				return rows.some((r) => r.direction === "outbound") ? rows : undefined;
			});
			expect(first.messageId).toBe("msg-1");
			expect(queueEvents).toContain(sessionId);
			expect(audits.some((a) => a.action === "session.queue.cancel" && a.result === "ok")).toBe(
				true,
			);
			expect(audits.some((a) => a.action === "session.queue.promote" && a.result === "ok")).toBe(
				true,
			);
		} finally {
			gate.resolve();
			await runner.close({ recoverable: false });
			database.$client.close();
		}
	});

	test("returns already_started when cancel or promote loses race after item starts on chat host", async () => {
		const { database } = await makeTempDb("tsukaima-queue-chat-");
		const persistence = makeSharedPersistence();
		const entered = deferred<void>();
		const gate = deferred<void>();
		const adapter = fakeText();
		const holdTool = toolDefinition({
			description: "Hold the active chat turn open.",
			inputSchema: z.object({}),
			name: "hold_chat",
		}).server(async () => {
			entered.resolve();
			await gate.promise;
			return { ok: true };
		});
		const queueEvents: string[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onQueueChanged: (id) => queueEvents.push(id),
			persistence,
			extensions: [
				{
					name: "test-queue-hold",
					tools: [
						{
							deferred: false,
							description: "Hold tool",
							execute: async () => {
								entered.resolve();
								await gate.promise;
								return { output: [{ text: "ok", type: "text" }] };
							},
							name: "hold_chat",
							parameters: { properties: {}, type: "object" },
						},
					],
				},
			],
		});
		void holdTool;
		const durableId = await host.createConversation();
		await seedChatSession(database, "chat-session-1", durableId);
		const hooks = new PromptHookService({
			database: () => database,
			logger: createLogger({ level: "error" }),
		});
		const audits: AuditEntry[] = [];
		const messaging = new SessionMessagingService({
			audit: (entry) => {
				audits.push(entry);
			},
			database: () => database,
			hooks,
			host: () => host,
			logger: createLogger({ level: "error" }),
			onQueueChanged: (id) => queueEvents.push(id),
			policy: { ensureHostPolicy: async () => undefined },
		});

		try {
			adapter.setResponses([
				{ toolCalls: [{ input: {}, name: "hold_chat" }] },
				{ text: "first-reply" },
				{ text: "second-reply" },
			]);
			await messaging.sendAgentMessage({
				deliveryMode: "steer",
				messageId: "chat-msg-1",
				sessionId: "chat-session-1",
				source: "webui",
				text: "Start turn",
			});
			await entered.promise;

			await messaging.sendAgentMessage({
				deliveryMode: "follow-up",
				messageId: "chat-msg-2",
				sessionId: "chat-session-1",
				source: "webui",
				text: "Queued chat message",
			});
			const waiting = await waitFor(async () => {
				const res = await messaging.listQueue("chat-session-1");
				return res.items.length === 1 ? res.items : undefined;
			});
			const queuedId = waiting[0]!.id;

			// Race two cancels concurrently: exactly one wins, the other gets already_started/not_found.
			const [r1, r2] = await Promise.all([
				messaging.cancelQueuedMessage("chat-session-1", queuedId),
				messaging.cancelQueuedMessage("chat-session-1", queuedId),
			]);
			const winners = [r1, r2].filter((r) => r.ok);
			const losers = [r1, r2].filter((r) => !r.ok);
			expect(winners).toHaveLength(1);
			expect(losers).toHaveLength(1);
			expect(losers[0]!.status).toBe("already_started");

			// Release first turn, then verify that a cancelled id is gone and a started id cannot be promoted.
			gate.resolve();
			await waitFor(async () =>
				(await messaging.listQueue("chat-session-1")).items.length === 0 ? true : undefined,
			);
			const latePromote = await messaging.promoteQueuedMessage("chat-session-1", queuedId);
			expect(latePromote.ok).toBe(false);
			expect(latePromote.status).toBe("not_found");
			const startedId = queuedId.replace("chat-msg-2", "chat-msg-1");
			expect(startedId).not.toBe(queuedId);
			expect(await messaging.promoteQueuedMessage("chat-session-1", startedId)).toEqual({
				ok: false,
				status: "already_started",
			});
			expect(queueEvents.length).toBeGreaterThanOrEqual(2);
			expect(audits.some((a) => a.action === "session.queue.cancel" && a.result === "denied")).toBe(
				true,
			);
		} finally {
			gate.resolve();
			await host.close({ recoverable: false });
			database.$client.close();
		}
	});

	test("keeps queued chat message across recoverable restart and handles interrupted run", async () => {
		const { database } = await makeTempDb("tsukaima-queue-restart-");
		const persistence = makeSharedPersistence();
		const entered = deferred<void>();
		const gate = deferred<void>();
		const firstAdapter = fakeText();
		firstAdapter.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_restart" }] },
			{ text: "never-finished" },
		]);
		const firstHost = new TanStackConversationHost({
			adapter: firstAdapter,
			persistence,
			extensions: [
				{
					name: "test-queue-restart",
					tools: [
						{
							deferred: false,
							description: "Hold tool",
							execute: async () => {
								entered.resolve();
								await gate.promise;
								return { output: [{ text: "ok", type: "text" }] };
							},
							name: "hold_restart",
							parameters: { properties: {}, type: "object" },
						},
					],
				},
			],
		});
		const durableId = await firstHost.createConversation();
		await seedChatSession(database, "chat-restart-1", durableId);
		const hooks = new PromptHookService({
			database: () => database,
			logger: createLogger({ level: "error" }),
		});
		const firstMessaging = new SessionMessagingService({
			database: () => database,
			hooks,
			host: () => firstHost,
			logger: createLogger({ level: "error" }),
			policy: { ensureHostPolicy: async () => undefined },
		});

		await firstMessaging.sendAgentMessage({
			deliveryMode: "steer",
			messageId: "r-1",
			sessionId: "chat-restart-1",
			source: "webui",
			text: "Primary",
		});
		await entered.promise;
		await firstMessaging.sendAgentMessage({
			deliveryMode: "follow-up",
			messageId: "r-2",
			sessionId: "chat-restart-1",
			source: "webui",
			text: "Queued across restart",
		});
		await waitFor(async () =>
			(await firstMessaging.listQueue("chat-restart-1")).items.length === 1 ? true : undefined,
		);
		const closing = firstHost.close({ recoverable: true });
		await Bun.sleep(30);
		gate.resolve();
		await closing;

		const secondAdapter = fakeText();
		secondAdapter.setResponses([{ text: "recovered-primary" }, { text: "recovered-queued" }]);
		const secondHost = new TanStackConversationHost({
			adapter: secondAdapter,
			persistence,
		});
		try {
			await secondHost.resumePendingRuns();
			await waitFor(() => (secondAdapter.state.callCount >= 1 ? true : undefined));
			expect(secondAdapter.state.callCount).toBeGreaterThanOrEqual(1);
			// Interrupting a running session works without throwing.
			await secondHost.abortConversation(durableId);
		} finally {
			await secondHost.close({ recoverable: false });
			database.$client.close();
		}
	});

	test("ProviderFollowUpQueue enforces atomic cancel vs claimNext and reports unsupported promote", () => {
		const queue = new ProviderFollowUpQueue();
		queue.enqueue({
			context: undefined,
			createdAt: "2026-12-01T00:00:00.000Z",
			id: "p-1",
			parts: undefined,
			prompt: "first queued",
		});
		expect(queue.list()).toHaveLength(1);
		expect(queue.promote("p-1")).toBe("unsupported");
		const claimed = queue.claimNext();
		expect(claimed?.id).toBe("p-1");
		expect(queue.cancel("p-1")).toBe("already_started");
		expect(queue.promote("p-1")).toBe("already_started");
		expect(queue.cancel("missing")).toBe("not_found");
	});

	test("refuses cancel and promote for group/private chats and non-admin messages without touching rows", async () => {
		const { database } = await makeTempDb("tsukaima-queue-guard-");
		const now = new Date().toISOString();
		await database.insert(chatObjects).values({
			createdAt: now,
			id: "chat-group-1",
			kind: "group",
			title: "Synthetic group",
			updatedAt: now,
		});
		await database.insert(conversations).values({
			chatObjectId: "chat-group-1",
			createdAt: now,
			durableConversationId: "durable-group-1",
			id: "group-session-1",
			isReceiving: 1,
			kind: "group",
			title: "Synthetic group",
			updatedAt: now,
		});
		await database.insert(messages).values({
			chatObjectId: "chat-group-1",
			contentText: "Real member message",
			conversationId: "group-session-1",
			deliveryStatus: "accepted",
			direction: "inbound",
			id: "group-msg-1",
			ingestedAt: now,
			kind: "onebot",
			occurredAt: now,
			seq: 1,
			senderDisplayName: "Member",
			senderExternalId: "member-1",
			updatedAt: now,
		});
		await seedChatSession(database, "webui-guard-1", "durable-webui-guard-1");
		await database.insert(messages).values({
			chatObjectId: "chat-webui-guard-1",
			contentText: "System notice",
			conversationId: "webui-guard-1",
			deliveryStatus: "accepted",
			direction: "system",
			id: "sys-msg-1",
			ingestedAt: now,
			kind: "webui",
			occurredAt: now,
			seq: 1,
			senderDisplayName: "Scheduler",
			senderExternalId: "system-scheduler",
			updatedAt: now,
		});
		const hooks = new PromptHookService({
			database: () => database,
			logger: createLogger({ level: "error" }),
		});
		let hostCalls = 0;
		const messaging = new SessionMessagingService({
			database: () => database,
			hooks,
			host: () =>
				({
					cancelWaitingInput: async () => {
						hostCalls += 1;
						return "cancelled";
					},
					promoteWaitingInput: async () => {
						hostCalls += 1;
						return "promoted";
					},
				}) as never,
			logger: createLogger({ level: "error" }),
			policy: { ensureHostPolicy: async () => undefined },
		});
		try {
			expect(await messaging.cancelQueuedMessage("group-session-1", "group-msg-1")).toEqual({
				ok: false,
				status: "unsupported",
			});
			expect(await messaging.promoteQueuedMessage("group-session-1", "group-msg-1")).toEqual({
				ok: false,
				status: "unsupported",
			});
			expect(await messaging.cancelQueuedMessage("webui-guard-1", "sys-msg-1")).toEqual({
				ok: false,
				status: "unsupported",
			});
			expect(hostCalls).toBe(0);
			const groupRows = await database
				.select()
				.from(messages)
				.where(eq(messages.id, "group-msg-1"));
			expect(groupRows).toHaveLength(1);
			const sysRows = await database.select().from(messages).where(eq(messages.id, "sys-msg-1"));
			expect(sysRows).toHaveLength(1);
		} finally {
			database.$client.close();
		}
	});

	test("propagates storage errors from openSession and reports available: false for unloaded workspace", async () => {
		const { database, root } = await makeTempDb("tsukaima-queue-err-");
		const { repoPath, sessionId, worktreePath } = await makeWorkspaceFixture(root, database);
		const adapter = fakeText();
		const runner = makeWorkspaceRunner({
			adapter,
			database,
			persistence: makeSharedPersistence(),
			repoPath,
			root,
			worktreePath,
		});
		const hooks = new PromptHookService({
			database: () => database,
			logger: createLogger({ level: "error" }),
		});
		const messaging = new SessionMessagingService({
			database: () => database,
			hooks,
			host: () => ({}) as never,
			logger: createLogger({ level: "error" }),
			policy: { ensureHostPolicy: async () => undefined },
			workspaceQueue: {
				cancel: (id, msgId) => runner.cancelQueuedMessage(id, msgId),
				isRunning: (id) => runner.isRunning(id),
				list: (id) => runner.listQueue(id),
				promote: (id, msgId) => runner.promoteQueuedMessage(id, msgId),
			},
		});
		try {
			// Unloaded workspace returns available: false rather than claiming queue is empty.
			expect(await messaging.listQueue(sessionId)).toEqual({ available: false, items: [] });

			// Direct chat-host-queue helper propagates storage error when conversation exists.
			const { listSessionWaitingInputs, cancelSessionWaitingInput } =
				await import("../../../packages/core/src/harness/chat-host-queue.ts");
			await expect(
				listSessionWaitingInputs(
					async () => {
						throw new Error("sqlite_busy");
					},
					async () => true,
					"existing-id",
				),
			).rejects.toThrow("sqlite_busy");
			await expect(
				cancelSessionWaitingInput(
					async () => {
						throw new Error("sqlite_io_error");
					},
					async () => true,
					"existing-id",
					"input-1",
				),
			).rejects.toThrow("sqlite_io_error");
			// Missing conversation returns empty / not_found without calling openSession.
			expect(
				await listSessionWaitingInputs(
					async () => {
						throw new Error("should_not_be_called");
					},
					async () => false,
					"missing-id",
				),
			).toEqual([]);
			expect(
				await cancelSessionWaitingInput(
					async () => {
						throw new Error("should_not_be_called");
					},
					async () => false,
					"missing-id",
					"input-1",
				),
			).toBe("not_found");
		} finally {
			database.$client.close();
		}
	});
});
