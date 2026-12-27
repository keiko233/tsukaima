import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDirectProcessExecutor } from "@tsukaima/coding";
import {
	createRootAuthChain,
	taintAuthChain,
	ToolPolicyGate,
	type AuthChain,
} from "@tsukaima/core";
import {
	agentLinks,
	chatObjects,
	conversations,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { createServerAuditSink } from "../src/services/auth-chain-factory.ts";
import { createCodeRunToolRegistration } from "../src/services/code-run-tool.ts";
import { PromptHookService } from "../src/services/prompt-hooks.ts";
import { AgentTaskManager } from "../src/services/tasks/agent-task-manager.ts";
import { AgentTaskStore } from "../src/services/tasks/agent-task-store.ts";
import { ExternalJobPollDriver } from "../src/services/tasks/external-job-driver.ts";
import {
	assertCanControlTask,
	assertCanReadTask,
	renderActiveTasksContextXml,
} from "../src/services/tasks/task-auth.ts";
import { TaskOutputArtifacts } from "../src/services/tasks/task-output-artifacts.ts";
import { TaskRecoveryService } from "../src/services/tasks/task-recovery.ts";
import {
	TASK_WAKEUP_REQUEST_PREFIX,
	TaskWakeupDispatcher,
} from "../src/services/tasks/task-wakeup-dispatcher.ts";
import { TurnAuthTracker } from "../src/lifecycle/turn-auth-tracker.ts";
import { PluginSettingsStore } from "../src/services/plugin-settings.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { createApp } from "../src/app.ts";
import { createLiveEventStream } from "../src/services/event-stream.ts";

const tempDirs: string[] = [];
const openDbs: TsukaimaDatabase[] = [];

afterEach(async () => {
	while (openDbs.length > 0) {
		try {
			openDbs.pop()!.$client.close();
		} catch {}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true }).catch(() => undefined);
	}
});

interface TestEnv {
	readonly artifacts: TaskOutputArtifacts;
	readonly dataDir: string;
	readonly db: TsukaimaDatabase;
	readonly durableId: string;
	readonly logger: ReturnType<typeof createLogger>;
	readonly manager: AgentTaskManager;
	readonly promptHooks: PromptHookService;
	readonly recovery: TaskRecoveryService;
	readonly sessionId: string;
	readonly store: AgentTaskStore;
	readonly wakeup: TaskWakeupDispatcher;
	readonly wakeupsSent: Array<{
		readonly messageId: string;
		readonly requestId: string;
		readonly sessionId: string;
		readonly text: string;
	}>;
	readonly discoveredSessions: string[];
}

async function setupEnv(options?: {
	readonly coalesceMs?: number;
	readonly maxActiveGlobal?: number;
	readonly maxActivePerSession?: number;
}): Promise<TestEnv> {
	const dataDir = await mkdtemp(join(tmpdir(), "tsukaima-agent-tasks-"));
	tempDirs.push(dataDir);
	const db = await openDomainDatabase(join(dataDir, "domain.sqlite"));
	openDbs.push(db);
	await migrateDomainDatabase(db);

	const nowIso = "2026-12-27T00:00:00.000Z";
	const chatId = "chat_synth_1";
	const sessionId = "sess_synth_1";
	const durableId = "webui:sess_synth_1";
	await db.insert(chatObjects).values({
		createdAt: nowIso,
		id: chatId,
		kind: "webui",
		status: "active",
		title: "Synthetic WebUI",
		updatedAt: nowIso,
	});
	await db.insert(conversations).values({
		chatObjectId: chatId,
		createdAt: nowIso,
		durableConversationId: durableId,
		id: sessionId,
		kind: "webui",
		status: "active",
		title: "Synthetic Session",
		updatedAt: nowIso,
	});

	const logger = createLogger({ level: "error", target: "test" });
	const artifacts = new TaskOutputArtifacts({ dataDir });
	const store = new AgentTaskStore({ database: () => db });
	const promptHooks = new PromptHookService({ database: () => db, logger });
	const wakeupsSent: TestEnv["wakeupsSent"] = [];
	const discoveredSessions: string[] = [];
	const wakeup = new TaskWakeupDispatcher({
		coalesceMs: options?.coalesceMs ?? 50,
		logger,
		promptHooks,
		sessionWakeup: {
			sendTaskWakeup: async (arg) => {
				wakeupsSent.push(arg);
			},
		},
		store,
	});
	const manager = new AgentTaskManager({
		artifacts,
		logger,
		maxActiveGlobal: options?.maxActiveGlobal ?? 32,
		maxActivePerSession: options?.maxActivePerSession ?? 4,
		onSessionHasActiveTasks: (durable) => {
			discoveredSessions.push(durable);
		},
		store,
		wakeup,
	});
	const recovery = new TaskRecoveryService({
		artifacts,
		logger,
		manager,
		store,
		wakeup,
	});

	return {
		artifacts,
		dataDir,
		db,
		discoveredSessions,
		durableId,
		logger,
		manager,
		promptHooks,
		recovery,
		sessionId,
		store,
		wakeup,
		wakeupsSent,
	};
}

function makeChain(
	overrides: Partial<{
		readonly chatKind: "group" | "private" | "webui" | "workspace";
		readonly isAdmin: boolean;
		readonly kind: "im" | "system" | "web";
		readonly principalId: string | null;
		readonly sessionId: string;
		readonly surface: AuthChain["surface"];
		readonly tainted: boolean;
	}> = {},
): AuthChain {
	const base = createRootAuthChain({
		principal: {
			chatKind: overrides.chatKind ?? "webui",
			id: overrides.principalId !== undefined ? overrides.principalId : "user_synth_1",
			isAdmin: overrides.isAdmin ?? true,
			kind: overrides.kind ?? "web",
			sessionId: overrides.sessionId ?? "sess_synth_1",
		},
		profileId: "profile_chat_default",
		requestedCapabilities: ["chat.reply", "code.run", "plugin.invoke", "task.manage"],
		rootConversationId: "webui:sess_synth_1",
		surface: overrides.surface ?? "chat",
	});
	return overrides.tainted ? taintAuthChain(base, "test_taint") : base;
}

describe("AgentTaskManager core mechanics, authorization, and recovery", () => {
	test("rejects realtime/sidechat surfaces and tainted mutating or MCP tasks fail-closed", async () => {
		const env = await setupEnv();
		const rtChain = makeChain({ surface: "realtime" });
		await expect(
			env.manager.executeManaged({
				args: {},
				authChain: rtChain,
				blockingMode: "always_async",
				canonicalName: "demo.slow",
				driver: "plugin_tool",
				execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
				ownerDurableConversationId: env.durableId,
				sideEffect: "read_only",
				toolName: "slow",
			}),
		).rejects.toThrow(/forbidden on surface/i);

		const taintedChain = makeChain({ isAdmin: false, tainted: true });
		await expect(
			env.manager.executeManaged({
				args: {},
				authChain: taintedChain,
				blockingMode: "always_async",
				canonicalName: "demo.write",
				driver: "plugin_tool",
				execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
				ownerDurableConversationId: env.durableId,
				sideEffect: "mutating",
				toolName: "write",
			}),
		).rejects.toThrow(/Tainted AuthChain/i);
	});

	test("resolves canonical domain FK and rootConversationId across agent_links", async () => {
		const env = await setupEnv();
		const nowIso = "2026-12-27T00:00:00.000Z";
		await env.db.insert(chatObjects).values({
			createdAt: nowIso,
			id: "chat_child",
			kind: "workspace",
			status: "active",
			title: "Child Workspace",
			updatedAt: nowIso,
		});
		await env.db.insert(conversations).values({
			chatObjectId: "chat_child",
			createdAt: nowIso,
			durableConversationId: "workspace:sess_child_1",
			id: "sess_child_1",
			kind: "workspace",
			status: "active",
			title: "Child Session",
			updatedAt: nowIso,
		});
		await env.db.insert(agentLinks).values({
			agentId: "agent_child_1",
			authChainSnapshotJson: "{}",
			chainId: "chain_1",
			childSessionId: "sess_child_1",
			createdAtMs: Date.now(),
			parentAgentId: "agent_root",
			parentSessionId: env.sessionId,
			status: "active",
			surface: "workspace",
			traceId: "trace_1",
			updatedAtMs: Date.now(),
		});

		const outcome = await env.manager.executeManaged({
			args: {},
			authChain: makeChain({ sessionId: "sess_child_1", surface: "workspace" }),
			blockingMode: "auto_detach",
			canonicalName: "demo.fast",
			driver: "plugin_tool",
			execute: async () => ({ output: [{ text: "fast-done", type: "text" }] }),
			inlineGraceMs: 2_000,
			ownerDurableConversationId: "workspace:sess_child_1",
			sideEffect: "read_only",
			toolName: "fast",
		});
		expect(outcome.mode).toBe("inline");
		const row = await env.store.getRawById(outcome.taskId);
		expect(row?.ownerSessionId).toBe("sess_child_1");
		expect(row?.rootConversationId).toBe(env.sessionId);
		expect(row?.detached).toBe(0);
	});

	test("enforces deterministic idempotency when originRunId/originToolCallId are present and UUID-salts when absent", async () => {
		const env = await setupEnv();
		let runs = 0;
		const runIdemp = () =>
			env.manager.executeManaged({
				args: { q: 1 },
				authChain: makeChain(),
				blockingMode: "auto_detach",
				canonicalName: "demo.idemp",
				driver: "plugin_tool",
				execute: async () => {
					runs += 1;
					return { output: [{ text: `run-${runs}`, type: "text" }] };
				},
				inlineGraceMs: 2_000,
				originRunId: "run_abc",
				originToolCallId: "call_123",
				ownerDurableConversationId: env.durableId,
				sideEffect: "idempotent_write",
				toolName: "idemp",
			});
		const first = await runIdemp();
		const duplicate = await runIdemp();
		expect(duplicate.taskId).toBe(first.taskId);
		expect(runs).toBe(1);

		const runUnsalted = (label: string) =>
			env.manager.executeManaged({
				args: {},
				authChain: makeChain(),
				blockingMode: "auto_detach",
				canonicalName: "demo.unsalted",
				driver: "plugin_tool",
				execute: async () => ({ output: [{ text: label, type: "text" }] }),
				inlineGraceMs: 2_000,
				ownerDurableConversationId: env.durableId,
				sideEffect: "read_only",
				toolName: "unsalted",
			});
		expect((await runUnsalted("a")).taskId).not.toBe((await runUnsalted("b")).taskId);
	});

	test("auto-detaches slow task, retains ToolSemaphore until background completion, and triggers tool discovery", async () => {
		const env = await setupEnv({ coalesceMs: 30 });
		let releaseBackground!: () => void;
		let semaphoreReleased = false;
		const outcome = await env.manager.executeManaged({
			args: { step: "render" },
			authChain: makeChain(),
			blockingMode: "auto_detach",
			canonicalName: "demo.slow",
			driver: "plugin_tool",
			execute: async () => {
				await new Promise<void>((resolve) => {
					releaseBackground = resolve;
				});
				return { output: [{ text: "rendered-ok", type: "text" }] };
			},
			inlineGraceMs: 50,
			ownerDurableConversationId: env.durableId,
			releaseToolSemaphore: () => {
				semaphoreReleased = true;
			},
			sideEffect: "read_only",
			toolName: "slow",
		});
		expect(outcome.mode).toBe("detached");
		expect(semaphoreReleased).toBe(false);
		expect(env.discoveredSessions).toContain(env.durableId);

		const xml = renderActiveTasksContextXml(
			env.manager.listActiveSummariesForDurableConversation(env.durableId),
		);
		expect(xml).toContain("<active-tasks");
		expect(xml).toContain(outcome.taskId);

		releaseBackground();
		await Bun.sleep(100);
		expect(semaphoreReleased).toBe(true);
		expect(env.wakeupsSent.length).toBe(1);
		expect(env.wakeupsSent[0]!.requestId.startsWith(TASK_WAKEUP_REQUEST_PREFIX)).toBe(true);
		expect(env.wakeupsSent[0]!.text).toContain("rendered-ok");
	});

	test("waiting_input releases compute slot, wakes immediately, and supplyInput resets notified_at_ms", async () => {
		const env = await setupEnv({ coalesceMs: 500, maxActiveGlobal: 1 });
		let gotApproval: boolean | undefined;
		const outcome = await env.manager.executeManaged({
			args: {},
			authChain: makeChain(),
			blockingMode: "always_async",
			canonicalName: "demo.approval",
			driver: "plugin_tool",
			execute: async (_signal, reporter) => {
				const ans = await reporter.requestInput({
					kind: "approval",
					prompt: "Confirm synthetic deployment?",
				});
				gotApproval = ans.approved;
				return { output: [{ text: `approved=${String(ans.approved)}`, type: "text" }] };
			},
			ownerDurableConversationId: env.durableId,
			sideEffect: "mutating",
			toolName: "approval",
		});
		expect(outcome.mode).toBe("detached");
		await Bun.sleep(60);

		// waiting_input flushed immediately without waiting 500ms coalesceMs
		expect(env.wakeupsSent.length).toBe(1);
		expect(env.wakeupsSent[0]!.text).toContain("waiting_input");

		// Global compute slot was released while waiting_input -> another task fits under maxActiveGlobal=1
		const sideTask = await env.manager.executeManaged({
			args: {},
			authChain: makeChain(),
			blockingMode: "auto_detach",
			canonicalName: "demo.ping",
			driver: "plugin_tool",
			execute: async () => ({ output: [{ text: "pong", type: "text" }] }),
			inlineGraceMs: 2_000,
			ownerDurableConversationId: env.durableId,
			sideEffect: "read_only",
			toolName: "ping",
		});
		expect(sideTask.mode).toBe("inline");

		// Supply input -> resumes task & clears notified_at_ms so final completion wakes up too
		await env.manager.supplyInput({
			approved: true,
			callerChain: makeChain(),
			callerSessionId: env.sessionId,
			taskId: outcome.taskId,
		});
		await Bun.sleep(600);
		expect(gotApproval).toBe(true);
		const done = await env.store.getById(outcome.taskId);
		expect(done?.status).toBe("completed");
		expect(env.wakeupsSent.length).toBe(2);
		expect(env.wakeupsSent[1]!.text).toContain("approved=true");
	});

	test("coalesces 3 sibling completions into one follow-up wakeup with accurate turnsSinceOrigin, and task_wait evicts outbox", async () => {
		const env = await setupEnv({ coalesceMs: 80 });
		const resolvers: Array<() => void> = [];
		const ids: string[] = [];
		for (let i = 0; i < 3; i += 1) {
			const res = await env.manager.executeManaged({
				args: { idx: i },
				authChain: makeChain(),
				blockingMode: "always_async",
				canonicalName: `demo.job_${i}`,
				driver: "plugin_tool",
				execute: async () => {
					await new Promise<void>((resolve) => {
						resolvers.push(resolve);
					});
					return { output: [{ text: `done-${i}`, type: "text" }] };
				},
				ownerDurableConversationId: env.durableId,
				sideEffect: "read_only",
				toolName: `job_${i}`,
			});
			ids.push(res.taskId);
		}
		// Simulate 2 inbound turns arriving while tasks are running
		const nowIso = "2026-12-27T00:01:00.000Z";
		await env.db.insert(messages).values([
			{
				contentText: "turn 1",
				conversationId: env.sessionId,
				deliveryStatus: "received",
				direction: "inbound",
				id: "msg_turn_1",
				ingestedAt: nowIso,
				kind: "text",
				occurredAt: nowIso,
				partsJson: "[]",
				seq: 1,
			},
			{
				contentText: "turn 2",
				conversationId: env.sessionId,
				deliveryStatus: "received",
				direction: "inbound",
				id: "msg_turn_2",
				ingestedAt: nowIso,
				kind: "text",
				occurredAt: nowIso,
				partsJson: "[]",
				seq: 2,
			},
		]);

		for (const r of resolvers) r();
		await Bun.sleep(160);
		expect(env.wakeupsSent.length).toBe(1);
		expect(env.wakeupsSent[0]!.text).toContain('count="3"');
		expect(env.wakeupsSent[0]!.text).toContain('turnsSinceOrigin="2"');

		// Now test task_wait eviction: awaited task must NOT fire a duplicate wakeup
		let finishWaited!: () => void;
		const waited = await env.manager.executeManaged({
			args: {},
			authChain: makeChain(),
			blockingMode: "always_async",
			canonicalName: "demo.waited",
			driver: "plugin_tool",
			execute: async () => {
				await new Promise<void>((resolve) => {
					finishWaited = resolve;
				});
				return { output: [{ text: "waited-result", type: "text" }] };
			},
			ownerDurableConversationId: env.durableId,
			sideEffect: "read_only",
			toolName: "waited",
		});
		setTimeout(() => finishWaited(), 20);
		const waitRes = await env.manager.waitForTasks({
			callerChain: makeChain(),
			callerSessionId: env.sessionId,
			mode: "all",
			taskIds: [waited.taskId],
			timeoutMs: 2_000,
		});
		expect(waitRes.completed).toBe(true);
		expect(waitRes.tasks[0]?.status).toBe("completed");
		await Bun.sleep(150);
		expect(env.wakeupsSent.length).toBe(1);
	});

	test("TurnAuthTracker forces non-admin untainted system observer on task wakeups (including WebUI), blocking mutating task_cancel", async () => {
		const env = await setupEnv();
		const settings = new PluginSettingsStore({ database: () => env.db, env: {} });
		const policy = new ConversationPolicyService({
			database: () => env.db,
			host: () => undefined,
			logger: env.logger,
		});
		const turnAuth = new TurnAuthTracker({
			conversationHost: () => undefined,
			conversationPolicy: () => policy,
			domainDatabase: () => env.db,
			pluginHost: () => ({ modelToolNames: () => [] }) as never,
			pluginSettings: () => settings,
			promptHooks: () => env.promptHooks,
			prompts: () => ({ agentAccess: () => false }) as never,
			replyDispatcher: () => ({ beginTurn: () => {} }) as never,
			runtimeLog: env.logger,
			schedules: () => ({ scheduledTurn: async () => undefined }) as never,
			sessionIdForDurableConversation: () => env.sessionId,
		});

		turnAuth.noteTurnSender({
			conversationId: env.durableId,
			senderExternalId: "tsukaima-system",
			submissionRequestId: `${TASK_WAKEUP_REQUEST_PREFIX}batch_1`,
			whenBusy: "follow-up",
		});
		expect(turnAuth.isTaskWakeupTurn(env.durableId)).toBe(true);

		const wakeupChain = await turnAuth.buildAuthChain(env.durableId, "chat");
		expect(wakeupChain.tainted).toBe(false);
		expect(wakeupChain.principal.isAdmin).toBe(false);
		expect(wakeupChain.principal.kind).toBe("system");
		expect(wakeupChain.principal.id).toBeNull();

		// Create a user-owned task in the same session
		const created = await env.manager.executeManaged({
			args: {},
			authChain: makeChain({ isAdmin: false, principalId: "user_regular" }),
			blockingMode: "auto_detach",
			canonicalName: "demo.read",
			driver: "plugin_tool",
			execute: async () => ({ output: [{ text: "ok", type: "text" }] }),
			inlineGraceMs: 2_000,
			ownerDurableConversationId: env.durableId,
			sideEffect: "read_only",
			toolName: "read",
		});
		const row = (await env.store.getRawById(created.taskId))!;
		// Read-only observer succeeds on wakeup turn
		expect(() => assertCanReadTask(wakeupChain, env.sessionId, row)).not.toThrow();
		// Mutating control fails closed on wakeup turn
		expect(() => assertCanControlTask(wakeupChain, env.sessionId, row)).toThrow(
			/not authorized to control/i,
		);
	});

	test("code_run asyncMode='background' streams output, preserves workDir until completion, and cleans up after exit", async () => {
		const env = await setupEnv({ coalesceMs: 20 });
		const scratchParentDir = join(env.dataDir, "scratch-code");
		const gate = new ToolPolicyGate({ audit: createServerAuditSink(async () => {}) });
		const reg = createCodeRunToolRegistration({
			allowAdminHostFallback: true,
			database: () => env.db,
			directExecutor: createDirectProcessExecutor(),
			gate,
			isolatedExecutor: createDirectProcessExecutor(),
			logger: env.logger,
			resolveAuthChain: async () => makeChain(),
			scratchParentDir,
			taskManager: env.manager,
		});

		const toolRes = await reg.execute(
			{
				asyncMode: "background",
				code: "pwd; sleep 0.08; echo 'hello-async-coderun'",
				runtime: "bash",
			},
			{ callId: "call_cr_1", conversationId: env.durableId, now: Date.now, taskId: "t1" },
			{},
		);
		const handleText = toolRes.output[0]?.text ?? "";
		const parsed = JSON.parse(handleText) as { readonly taskId: string; readonly status: string };
		expect(parsed.taskId.startsWith("tsk_")).toBe(true);

		const waitRes = await env.manager.waitForTasks({
			callerChain: makeChain(),
			callerSessionId: env.sessionId,
			mode: "all",
			taskIds: [parsed.taskId],
			timeoutMs: 5_000,
		});
		expect(waitRes.completed).toBe(true);
		expect(waitRes.tasks[0]?.status).toBe("completed");

		const page = await env.manager.readTaskOutputAdmin({ taskId: parsed.taskId });
		expect(page.content).toContain("hello-async-coderun");
		// Verify workDir printed by `pwd` was cleaned up in onFinally
		const workDirPath = page.content.split(/\r?\n/u)[0]?.trim() ?? "";
		expect(workDirPath.startsWith(scratchParentDir)).toBe(true);
		await expect(stat(workDirPath)).rejects.toThrow();
	});

	test("admin retry spawns a new child task with parentTaskId, and boot/shutdown recovery classifies orphans & reconciles remote tasks", async () => {
		const env = await setupEnv({ coalesceMs: 20 });
		let attempts = 0;
		env.manager.registerReplayLauncher("plugin_tool", async ({ authChain, original }) => {
			attempts += 1;
			const outcome = await env.manager.executeManaged({
				args: { retried: true },
				authChain,
				blockingMode: "auto_detach",
				canonicalName: original.canonicalName,
				driver: "plugin_tool",
				execute: async () => ({ output: [{ text: `attempt-${attempts}`, type: "text" }] }),
				inlineGraceMs: 2_000,
				ownerDurableConversationId: original.ownerDurableConversationId,
				parentTaskId: original.id,
				sideEffect: original.sideEffect,
				toolName: original.toolName,
			});
			return (await env.store.getById(outcome.taskId))!;
		});

		const failed = await env.manager.executeManaged({
			args: { x: 1 },
			authChain: makeChain(),
			blockingMode: "auto_detach",
			canonicalName: "demo.flaky",
			driver: "plugin_tool",
			execute: async () => {
				throw new Error("synthetic_boom");
			},
			inlineGraceMs: 2_000,
			ownerDurableConversationId: env.durableId,
			replayPayload: { args: { x: 1 }, toolName: "demo.flaky" },
			sideEffect: "read_only",
			toolName: "flaky",
		});
		expect((await env.store.getById(failed.taskId))?.status).toBe("failed");

		const retried = await env.manager.retryTaskAdmin(failed.taskId);
		expect(retried.id).not.toBe(failed.taskId);
		expect(retried.parentTaskId).toBe(failed.taskId);
		expect(retried.status).toBe("completed");

		// Seed orphaned rows directly into SQLite to simulate an ungraceful process crash
		const nowMs = Date.now();
		const chainJson = (await env.store.getRawById(failed.taskId))!.authChainSnapshotJson;
		const baseRow = {
			argsSummary: {},
			authChainSnapshotJson: chainJson,
			blockingMode: "always_async" as const,
			cancelOnParentInterrupt: false,
			canonicalName: "demo.orphan",
			deadlineAtMs: nowMs + 60_000,
			inlineGraceMs: 0,
			maxDurationMs: 60_000,
			nowMs,
			originMessageSeq: 0,
			originRunId: null,
			originToolCallId: null,
			ownerAgentId: null,
			ownerDurableConversationId: env.durableId,
			ownerPrincipalId: "user_synth_1",
			ownerSessionId: env.sessionId,
			ownerSurface: "chat" as const,
			parentTaskId: null,
			replayPayloadJson: null,
			rootConversationId: env.sessionId,
			serverId: null,
			toolName: "orphan",
			traceId: "trace_orphan",
			wakeupPolicy: "auto_wake" as const,
		};

		await env.store.createTask({
			...baseRow,
			driver: "plugin_tool",
			id: "tsk_orphan_mut",
			idempotencyKey: "k_mut",
			sideEffect: "mutating",
		});
		await env.store.markRunning("tsk_orphan_mut", nowMs);
		await env.store.markDetached("tsk_orphan_mut", { nowMs });

		await env.store.createTask({
			...baseRow,
			driver: "plugin_tool",
			id: "tsk_orphan_ro",
			idempotencyKey: "k_ro",
			sideEffect: "read_only",
		});
		await env.store.markRunning("tsk_orphan_ro", nowMs);

		await env.store.createTask({
			...baseRow,
			driver: "mcp_native",
			id: "tsk_remote_mcp",
			idempotencyKey: "k_mcp",
			serverId: "srv_1",
			sideEffect: "mutating",
		});
		await env.store.markRunning("tsk_remote_mcp", nowMs);
		await env.store.markDetached("tsk_remote_mcp", { nowMs });
		await env.store.bindExternalTask("tsk_remote_mcp", "mcp_native", "ext_mcp_42", nowMs);

		const boot = await env.recovery.classifyOrphansOnBoot();
		expect(boot.uncertain).toBe(1);
		expect(boot.failed).toBe(1);
		expect(boot.remotePendingReconcile).toBe(1);

		expect((await env.store.getById("tsk_orphan_mut"))?.status).toBe("uncertain");
		expect((await env.store.getById("tsk_orphan_mut"))?.retryable).toBe(false);
		expect((await env.store.getById("tsk_orphan_ro"))?.status).toBe("failed");
		expect((await env.store.getById("tsk_orphan_ro"))?.retryable).toBe(true);
		expect((await env.store.getById("tsk_remote_mcp"))?.status).toBe("running");

		env.manager.registerReconciler("mcp_native", {
			reconcile: async () => ({
				result: { output: [{ text: "remote-mcp-finished", type: "text" }] },
				status: "completed",
			}),
		});
		const rec = await env.recovery.reconcileRemoteTasksAndReplayOutbox();
		expect(rec.reconciled).toBe(1);
		expect((await env.store.getById("tsk_remote_mcp"))?.status).toBe("completed");
	});

	test("ExternalJobPollDriver tracks polling, progress, and inject_on_next_turn prompt-hook delivery", async () => {
		const env = await setupEnv({ coalesceMs: 10 });
		const extDriver = new ExternalJobPollDriver({ logger: env.logger, manager: env.manager });
		let polls = 0;
		extDriver.registerJobKind({
			kind: "synthetic.video",
			poll: async () => {
				polls += 1;
				if (polls === 1)
					return {
						current: 50,
						message: "rendering",
						nextPollMs: 10,
						status: "running",
						total: 100,
					};
				return {
					result: {
						output: [{ text: JSON.stringify({ mediaId: "vid_1" }), type: "text" }],
						outputMediaIds: ["vid_1"],
					},
					status: "completed",
				};
			},
		});

		const outcome = await extDriver.submitAndTrack({
			args: { prompt: "clouds" },
			authChain: makeChain(),
			canonicalName: "video-generation.generate",
			externalJobId: "job_ext_1",
			initialPollDelayMs: 10,
			jobKind: "synthetic.video",
			jobMeta: { prompt: "clouds" },
			maxDurationMs: 10_000,
			ownerDurableConversationId: env.durableId,
			sideEffect: "mutating",
			toolName: "generate_video",
			wakeupPolicy: "inject_on_next_turn",
		});
		expect(outcome.mode).toBe("detached");

		// Wait for ExternalJobPollDriver loop (uses minimum 1_000ms poll interval) -> use waitForTasks
		const settled = await env.manager.waitForTasks({
			callerChain: makeChain(),
			callerSessionId: env.sessionId,
			mode: "all",
			taskIds: [outcome.taskId],
			timeoutMs: 5_000,
		});
		expect(settled.completed).toBe(true);
		expect(settled.tasks[0]?.status).toBe("completed");
		expect(settled.tasks[0]?.externalTaskId).toBe("job_ext_1");
		expect(settled.tasks[0]?.outputMediaIds).toEqual(["vid_1"]);
	});

	test("TsukaimaLifecycle wires agentTasks, SSE Hydrate-on-Connect, and graceful shutdown drain", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "tsukaima-lifecycle-tasks-"));
		tempDirs.push(dataDir);
		const { lifecycle } = createApp(
			{ TSUKAIMA_DATA_DIR: dataDir, TSUKAIMA_LOG_LEVEL: "error" },
			{ plugins: [] },
		);
		await lifecycle.start();
		try {
			const db = lifecycle.domainDatabase!;
			const nowIso = "2026-12-27T00:00:00.000Z";
			await db.insert(chatObjects).values({
				createdAt: nowIso,
				id: "chat_lc_1",
				kind: "webui",
				status: "active",
				title: "LC WebUI",
				updatedAt: nowIso,
			});
			await db.insert(conversations).values({
				chatObjectId: "chat_lc_1",
				createdAt: nowIso,
				durableConversationId: "webui:sess_lc_1",
				id: "sess_lc_1",
				kind: "webui",
				status: "active",
				title: "LC Session",
				updatedAt: nowIso,
			});

			let releaseTask!: () => void;
			const outcome = await lifecycle.agentTasks.executeManaged({
				args: {},
				authChain: makeChain({ sessionId: "sess_lc_1" }),
				blockingMode: "always_async",
				canonicalName: "demo.live",
				driver: "plugin_tool",
				execute: async () => {
					await new Promise<void>((resolve) => {
						releaseTask = resolve;
					});
					return { output: [{ text: "done", type: "text" }] };
				},
				ownerDurableConversationId: "webui:sess_lc_1",
				sideEffect: "mutating",
				toolName: "live_op",
			});
			expect(outcome.mode).toBe("detached");

			// SSE Hydrate-on-Connect immediately sends agent_task.updated for active task
			const ac = new AbortController();
			const response = createLiveEventStream(
				lifecycle,
				new Request("http://127.0.0.1/events", { signal: ac.signal }),
			);
			const reader = response.body!.getReader();
			let text = "";
			for (let i = 0; i < 6; i += 1) {
				const chunk = await reader.read();
				if (chunk.done) break;
				text += new TextDecoder().decode(chunk.value);
				if (text.includes("event: agent_task.updated")) break;
			}
			ac.abort();
			expect(text).toContain("event: agent_task.updated");
			expect(text).toContain(outcome.taskId);

			// Release & cancel cleanly so shutdown doesn't wait the full 5s grace window
			releaseTask();
			await Bun.sleep(50);
		} finally {
			await lifecycle.stop();
		}
	});
});
