import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	InMemoryTaskMessageQueue,
	InMemoryTaskStore,
} from "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
	CallToolRequestSchema,
	CreateTaskResultSchema,
	ElicitRequestSchema,
	ElicitResultSchema,
	ListToolsRequestSchema,
	RELATED_TASK_META_KEY,
} from "@modelcontextprotocol/sdk/types.js";
import { mcpServerConfigSchema, type McpServerConfig } from "@tsukaima/contracts";
import {
	LocalStorageBridge,
	type PluginLogger,
	type PluginMediaApi,
	type PluginMediaRecord,
	type PluginTool,
	type ToolTaskReporter,
} from "@tsukaima/sdk";
import { McpMediaBridge } from "./media-bridge.ts";
import { McpManager } from "./service.ts";
import {
	isNativeMcpTaskEligible,
	McpTaskDriver,
	resolveEffectiveMcpTaskPolicy,
} from "./task-driver.ts";

const MCP_META_KEY = "_meta" as const;

type ProgressUpdate = {
	readonly current?: number | undefined;
	readonly message?: string | undefined;
	readonly total?: number | undefined;
};

type InputRequest = {
	readonly kind?: "approval" | "elicitation" | "input" | undefined;
	readonly prompt: string;
	readonly schema?: Record<string, unknown> | undefined;
};

function makeConfig(overrides: Record<string, unknown> = {}): McpServerConfig {
	return mcpServerConfigSchema.parse({
		id: "srv-tasks",
		name: "Task Server",
		transport: { command: process.execPath, type: "stdio" },
		...overrides,
	});
}

function makeLogger(): PluginLogger {
	return { debug: () => {}, error: () => {}, info: () => {}, trace: () => {}, warn: () => {} };
}

function makeReporter(options: {
	readonly onBind?: (ref: { readonly driver: string; readonly externalTaskId: string }) => void;
	readonly onHeartbeat?: () => void;
	readonly onProgress?: (progress: ProgressUpdate) => void;
	readonly onRequestInput?: (
		input: InputRequest,
	) => Promise<{ readonly approved?: boolean | undefined; readonly input?: unknown }>;
}): ToolTaskReporter {
	return {
		bindExternalTask: async (ref) => options.onBind?.(ref),
		heartbeat: () => options.onHeartbeat?.(),
		reportProgress: (progress) => options.onProgress?.(progress),
		requestInput: async (input) =>
			options.onRequestInput === undefined
				? { approved: false }
				: await options.onRequestInput(input),
		taskId: "tsk_0123456789ab",
	};
}

function makeMediaRecord(id: string): PluginMediaRecord {
	return {
		createdAt: "2026-12-27T00:00:00.000Z",
		durationMs: null,
		expiresAt: null,
		height: 16,
		id,
		kind: "image",
		mimeType: "image/png",
		sha256: "abc123",
		sizeBytes: 12,
		source: "channel",
		width: 16,
	};
}

async function createLinkedTaskServer(options: {
	readonly driver: McpTaskDriver;
	readonly serverId: string;
	readonly taskSupport?: "forbidden" | "optional" | "required";
	readonly toolHandler: (ctx: {
		readonly extra: {
			readonly [MCP_META_KEY]?: Record<string, unknown> | undefined;
			readonly sendNotification: (notification: unknown) => Promise<void>;
			readonly taskStore?: {
				createTask: (params: { pollInterval?: number; ttl?: number | null }) => Promise<{
					taskId: string;
				}>;
			};
		};
		readonly server: Server;
		readonly taskStore: InMemoryTaskStore;
	}) => Promise<unknown>;
}) {
	const taskStore = new InMemoryTaskStore();
	const server = new Server(
		{ name: "fake-sep1686-server", version: "1.0.0" },
		{
			capabilities: {
				tasks: { cancel: {}, list: {}, requests: { tools: { call: {} } } },
				tools: {},
			},
			defaultTaskPollInterval: 15,
			taskMessageQueue: new InMemoryTaskMessageQueue(),
			taskStore,
		},
	);
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: [
			{
				execution: { taskSupport: options.taskSupport ?? "required" },
				inputSchema: { properties: { name: { type: "string" } }, type: "object" },
				name: "deploy_job",
			},
		],
	}));
	server.setRequestHandler(CallToolRequestSchema, async (_request, extra) => {
		return (await options.toolHandler({ extra: extra as never, server, taskStore })) as never;
	});
	const client = new Client(
		{ name: "test-client", version: "1.0.0" },
		{ capabilities: { elicitation: { form: {} } } },
	);
	client.setRequestHandler(ElicitRequestSchema, (request) =>
		options.driver.handleElicitRequest(options.serverId, request),
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	await client.listTools();
	return {
		client,
		close: async () => {
			await client.close().catch(() => undefined);
			await server.close().catch(() => undefined);
			taskStore.cleanup();
		},
		taskStore,
	};
}

async function runElicitationCase(options: {
	readonly driver: McpTaskDriver;
	readonly message: string;
	readonly reporter?: ToolTaskReporter | undefined;
	readonly schema?: Record<string, unknown> | undefined;
	readonly sendProgress?: boolean | undefined;
	readonly serverId: string;
	readonly taskMode: "auto_detach" | "sync_only";
}) {
	let action: string | undefined;
	let content: unknown;
	let worker: Promise<void> | undefined;
	const pair = await createLinkedTaskServer({
		driver: options.driver,
		serverId: options.serverId,
		toolHandler: async ({ extra, server, taskStore }) => {
			const created = await extra.taskStore!.createTask({ pollInterval: 15, ttl: 60_000 });
			const progressToken = extra[MCP_META_KEY]?.progressToken;
			worker = (async () => {
				if (options.sendProgress && progressToken !== undefined) {
					await extra.sendNotification({
						method: "notifications/progress",
						params: { message: "Uploading bundle", progress: 1, progressToken, total: 2 },
					});
				}
				await taskStore.updateTaskStatus(
					created.taskId,
					"input_required",
					"Need deployment confirmation",
				);
				const elicit = await server.request(
					{
						method: "elicitation/create",
						params: {
							message: options.message,
							mode: "form",
							requestedSchema: (options.schema ?? {
								properties: { confirm: { type: "boolean" } },
								type: "object",
							}) as never,
						},
					},
					ElicitResultSchema,
					{ relatedTask: { taskId: created.taskId } },
				);
				action = elicit.action;
				content = elicit.content;
				await taskStore.storeTaskResult(created.taskId, "completed", {
					content: [{ text: `result:${elicit.action}`, type: "text" }],
					isError: false,
				});
			})();
			return CreateTaskResultSchema.parse({ task: created });
		},
	});
	try {
		const result = await options.driver.executeNativeTaskCall({
			args: { name: "release-1" },
			client: pair.client,
			maxTaskDurationMs: 10_000,
			reporter: options.reporter,
			serverId: options.serverId,
			taskMode: options.taskMode,
			toolName: "deploy_job",
		});
		await worker;
		return { action, content, result };
	} finally {
		await pair.close();
	}
}

describe("resolveEffectiveMcpTaskPolicy & isNativeMcpTaskEligible", () => {
	test("strictly defaults to sync_only and applies server and per-tool overrides", () => {
		expect(resolveEffectiveMcpTaskPolicy(makeConfig(), "echo")).toEqual({
			maxTaskDurationMs: 600_000,
			sideEffect: "mutating",
			taskMode: "sync_only",
		});
		const configured = makeConfig({
			defaultSideEffect: "idempotent_write",
			inlineGraceMs: 4_000,
			maxTaskDurationMs: 90_000,
			taskMode: "auto_detach",
			taskTools: { render: { sideEffect: "read_only", taskMode: "always_async" } },
		});
		expect(resolveEffectiveMcpTaskPolicy(configured, "other")).toEqual({
			inlineGraceMs: 4_000,
			maxTaskDurationMs: 90_000,
			sideEffect: "idempotent_write",
			taskMode: "auto_detach",
		});
		expect(resolveEffectiveMcpTaskPolicy(configured, "render")).toEqual({
			inlineGraceMs: 4_000,
			maxTaskDurationMs: 90_000,
			sideEffect: "read_only",
			taskMode: "always_async",
		});
	});

	test("requires server tasks.requests.tools.call capability and optional/required taskSupport", () => {
		const withTasks = {
			getServerCapabilities: () => ({ tasks: { requests: { tools: { call: {} } } } }),
		} as unknown as Client;
		const withoutTasks = {
			getServerCapabilities: () => ({ tools: {} }),
		} as unknown as Client;
		const task = { inputSchema: { type: "object" }, name: "t" };
		expect(isNativeMcpTaskEligible(withTasks, { ...task, taskSupport: "optional" })).toBe(true);
		expect(isNativeMcpTaskEligible(withTasks, { ...task, taskSupport: "required" })).toBe(true);
		expect(isNativeMcpTaskEligible(withTasks, { ...task, taskSupport: "forbidden" })).toBe(false);
		expect(isNativeMcpTaskEligible(withoutTasks, { ...task, taskSupport: "required" })).toBe(false);
	});
});

describe("McpTaskDriver SEP-1686 native task execution", () => {
	test("runs taskCreated -> progress -> input_required elicitation -> completed and cleans up registry", async () => {
		const driver = new McpTaskDriver();
		let boundTaskId: string | undefined;
		let heartbeats = 0;
		const progress: ProgressUpdate[] = [];
		const prompts: InputRequest[] = [];

		const run = await runElicitationCase({
			driver,
			message: "Approve production deploy?",
			reporter: makeReporter({
				onBind: (ref) => {
					boundTaskId = ref.externalTaskId;
				},
				onHeartbeat: () => {
					heartbeats += 1;
				},
				onProgress: (entry) => progress.push(entry),
				onRequestInput: async (input) => {
					prompts.push(input);
					return { approved: true, input: { confirm: true, label: "ship" } };
				},
			}),
			schema: {
				properties: { confirm: { type: "boolean" }, label: { type: "string" } },
				required: ["confirm"],
				type: "object",
			},
			sendProgress: true,
			serverId: "srv-1",
			taskMode: "auto_detach",
		});

		expect(boundTaskId).toBeDefined();
		expect(heartbeats).toBeGreaterThan(0);
		expect(progress.some((entry) => entry.current === 1 && entry.total === 2)).toBe(true);
		expect(progress.some((entry) => entry.message === "Need deployment confirmation")).toBe(true);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]?.kind).toBe("elicitation");
		expect(run.action).toBe("accept");
		expect(run.content).toEqual({ confirm: true, label: "ship" });
		expect(run.result).toEqual({
			content: [{ text: "result:accept", type: "text" }],
			isError: false,
		});
		const stale = await driver.handleElicitRequest("srv-1", {
			method: "elicitation/create",
			params: {
				[MCP_META_KEY]: { [RELATED_TASK_META_KEY]: { taskId: boundTaskId! } },
				message: "Late prompt",
				mode: "form",
				requestedSchema: { properties: {}, type: "object" },
			},
		});
		expect(stale).toEqual({ action: "decline" });
	});

	test("declines elicitation fail-closed for sync_only, missing task meta, and maps decline/cancel", async () => {
		const driver = new McpTaskDriver();
		const syncRun = await runElicitationCase({
			driver,
			message: "Should not prompt",
			serverId: "srv-sync",
			taskMode: "sync_only",
		});
		expect(syncRun.action).toBe("decline");
		expect(syncRun.result.content).toEqual([{ text: "result:decline", type: "text" }]);

		const declineRun = await runElicitationCase({
			driver,
			message: "Decline me",
			reporter: makeReporter({
				onRequestInput: async () => ({ approved: false, input: { confirm: true } }),
			}),
			serverId: "srv-decline",
			taskMode: "auto_detach",
		});
		expect(declineRun.action).toBe("decline");

		const cancelRun = await runElicitationCase({
			driver,
			message: "Cancel me",
			reporter: makeReporter({ onRequestInput: async () => ({ approved: true }) }),
			serverId: "srv-cancel",
			taskMode: "auto_detach",
		});
		expect(cancelRun.action).toBe("cancel");

		expect(
			await driver.handleElicitRequest("srv-1", {
				method: "elicitation/create",
				params: {
					message: "No task meta",
					mode: "form",
					requestedSchema: { properties: {}, type: "object" },
				},
			}),
		).toEqual({ action: "decline" });
		expect(
			await driver.handleElicitRequest("srv-1", {
				method: "elicitation/create",
				params: {
					[MCP_META_KEY]: { [RELATED_TASK_META_KEY]: { taskId: "missing" } },
					message: "Unknown task",
					mode: "form",
					requestedSchema: { properties: {}, type: "object" },
				},
			}),
		).toEqual({ action: "decline" });
	});

	test("reconcileRemoteTask passes explicit CallToolResultSchema and maps statuses", async () => {
		const driver = new McpTaskDriver();
		const pair = await createLinkedTaskServer({
			driver,
			serverId: "srv-rec",
			toolHandler: async () => ({ content: [] }),
		});
		try {
			const done = await pair.taskStore.createTask({ ttl: 60_000 }, 1, {
				method: "tools/call",
				params: { name: "deploy_job" },
			});
			await pair.taskStore.storeTaskResult(done.taskId, "completed", {
				content: [{ text: "recovered output", type: "text" }],
				isError: false,
			});
			const rec = (externalTaskId: string, timeoutMs?: number) =>
				driver.reconcileRemoteTask({
					client: pair.client,
					externalTaskId,
					serverId: "srv-rec",
					...(timeoutMs === undefined ? {} : { timeoutMs }),
				});
			expect(await rec(done.taskId, 5_000)).toEqual({
				result: { content: [{ text: "recovered output", type: "text" }], isError: false },
				status: "completed",
			});

			const active = await pair.taskStore.createTask({ ttl: 60_000 }, 2, {
				method: "tools/call",
				params: { name: "deploy_job" },
			});
			expect(await rec(active.taskId)).toEqual({ status: "running" });

			await pair.taskStore.updateTaskStatus(active.taskId, "input_required", "waiting");
			expect(await rec(active.taskId)).toEqual({ message: "waiting", status: "input_required" });

			await driver.cancelRemoteTask(pair.client, active.taskId, 5_000);
			expect(await rec(active.taskId)).toEqual({
				message: "Client cancelled task execution.",
				status: "cancelled",
			});

			const failed = await pair.taskStore.createTask({ ttl: 60_000 }, 3, {
				method: "tools/call",
				params: { name: "deploy_job" },
			});
			await pair.taskStore.updateTaskStatus(failed.taskId, "failed", "boom");
			expect(await rec(failed.taskId)).toEqual({ message: "boom", status: "failed" });
		} finally {
			await pair.close();
		}
	});
});

describe("McpTaskDriver detached legacy calls & staging TTL", () => {
	test("forwards onprogress, honors AbortSignal, and defers stageInputArguments cleanup to finally", async () => {
		const driver = new McpTaskDriver();
		let observedTtlMs: number | undefined;
		let cleanedUp = false;
		let cleanedEarly = false;
		let finished = false;
		let receivedArgs: Record<string, unknown> | undefined;
		const progress: ProgressUpdate[] = [];
		const media: PluginMediaApi = {
			findById: async (id) => (id === "media_123" ? makeMediaRecord(id) : undefined),
			findBySha: async () => undefined,
			readBytes: async () => new Uint8Array([1, 2, 3]),
			stageToTempFile: async (mediaId, options) => {
				observedTtlMs = options?.ttlMs;
				return {
					cleanup: async () => {
						cleanedUp = true;
						if (!finished) cleanedEarly = true;
					},
					expiresAtMs: Date.now() + (options?.ttlMs ?? 0),
					filePath: `/tmp/staged-${mediaId}.png`,
					mediaId,
					mimeType: "image/png",
					sizeBytes: 12,
				};
			},
			store: async () => makeMediaRecord("media_out"),
		};
		const bridge = new McpMediaBridge(media);
		const server = new Server(
			{ name: "legacy-server", version: "1.0.0" },
			{ capabilities: { tools: {} } },
		);
		server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
			receivedArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
			const progressToken = extra[MCP_META_KEY]?.progressToken;
			if (progressToken !== undefined) {
				await extra.sendNotification({
					method: "notifications/progress",
					params: { message: "halfway", progress: 50, progressToken, total: 100 },
				});
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
			finished = true;
			return { content: [{ text: `saw:${String(receivedArgs.image)}`, type: "text" }] };
		});
		const client = new Client({ name: "legacy-client", version: "1.0.0" }, { capabilities: {} });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const result = await driver.executeDetachedCall({
				args: { image: "tsukaima://media/media_123" },
				client,
				maxTaskDurationMs: 120_000,
				mediaBridge: bridge,
				reporter: makeReporter({ onProgress: (entry) => progress.push(entry) }),
				serverId: "legacy-1",
				toolName: "process_image",
			});
			expect(observedTtlMs).toBe(120_000);
			expect(cleanedUp).toBe(true);
			expect(cleanedEarly).toBe(false);
			expect(receivedArgs?.[MCP_META_KEY]).toBeUndefined();
			expect(progress).toEqual([{ current: 50, message: "halfway", total: 100 }]);
			expect(result.content).toEqual([{ text: "saw:/tmp/staged-media_123.png", type: "text" }]);

			const controller = new AbortController();
			controller.abort(new Error("cancelled"));
			await expect(
				driver.executeDetachedCall({
					args: { image: "tsukaima://media/media_123" },
					client,
					maxTaskDurationMs: 120_000,
					mediaBridge: bridge,
					serverId: "legacy-1",
					signal: controller.signal,
					toolName: "process_image",
				}),
			).rejects.toThrow();
		} finally {
			await client.close().catch(() => undefined);
			await server.close().catch(() => undefined);
		}
	});
});

describe("McpManager task policy wiring", () => {
	test("omits policy.task for sync_only servers and exposes policy.task when opted in", async () => {
		const registered = new Map<string, PluginTool>();
		const manager = new McpManager({
			logger: makeLogger(),
			registerTool: (tool) => registered.set(tool.name, tool),
			storage: new LocalStorageBridge(),
			unregisterTool: (name) => registered.delete(name),
		});
		const fixture = new URL("./fixtures/mcp-stdio-server.ts", import.meta.url).pathname;
		await manager.start();
		try {
			const created = await manager.create({
				defaultSideEffect: "mutating",
				deferred: true,
				enabled: true,
				id: "policy-srv",
				maxTaskDurationMs: 600_000,
				name: "Policy MCP",
				scope: "admin",
				surface: "both",
				taskMode: "sync_only",
				timeoutMs: 5_000,
				transport: { args: [fixture], command: process.execPath, type: "stdio" },
			});
			expect(created.taskMode).toBe("sync_only");
			expect(created.maxTaskDurationMs).toBe(600_000);
			expect(created.defaultSideEffect).toBe("mutating");
			expect(registered.get("mcp.policy-srv.echo")?.policy?.task).toBeUndefined();

			const updated = await manager.update({
				defaultSideEffect: "read_only",
				id: "policy-srv",
				inlineGraceMs: 3_500,
				maxTaskDurationMs: 90_000,
				taskMode: "auto_detach",
				taskTools: { slow: { sideEffect: "idempotent_write", taskMode: "always_async" } },
			});
			expect(updated.taskMode).toBe("auto_detach");
			expect(updated.inlineGraceMs).toBe(3_500);
			expect(registered.get("mcp.policy-srv.echo")?.policy?.task).toEqual({
				blockingMode: "auto_detach",
				inlineGraceMs: 3_500,
				maxTaskDurationMs: 90_000,
				sideEffect: "read_only",
			});
			expect(registered.get("mcp.policy-srv.slow")?.policy?.task).toEqual({
				blockingMode: "always_async",
				inlineGraceMs: 3_500,
				maxTaskDurationMs: 90_000,
				sideEffect: "idempotent_write",
			});
		} finally {
			await manager.stop();
		}
	});
});
