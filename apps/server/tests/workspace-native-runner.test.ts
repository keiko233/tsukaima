import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { toolDefinition } from "@tanstack/ai";
import { fakeText, type FakeResponseStep } from "@tanstack/ai/testing";
import { memoryLogState, memoryLogStore, memoryPersistence } from "@tanstack/ai-persistence";
import type { HarnessPersistence } from "@tanstack/ai-harness";
import { z } from "zod";
import {
	createHostSandbox,
	DomainCodingStore,
	runManagedProcess,
	SCRUBBED_COMMAND_ENV,
	type SandboxExecutor,
} from "@tsukaima/coding";
import {
	createAdapterBackedModelPort,
	createFakeModel,
	createOpenAICompatibleAdapter,
	createSlowStreamingModel,
	SurfaceIsolationError,
	type LiveRunSnapshot,
} from "@tsukaima/core";

function createScriptedOpenAIPort(
	config: {
		readonly apiKey: string;
		readonly baseUrl: string;
		readonly fetch: typeof globalThis.fetch;
		readonly providerId?: string;
	},
	models: readonly {
		readonly capabilities?: readonly string[];
		readonly maxOutputTokens?: number;
		readonly modelId: string;
	}[],
) {
	const fallbackModel = models[0];
	const providerId = config.providerId ?? "openai-compatible";
	return createAdapterBackedModelPort({
		adapterPort: {
			resolveAdapter: async (input) => {
				const selected = models.find((item) => item.modelId === input.modelId) ?? fallbackModel;
				return {
					adapter: createOpenAICompatibleAdapter(input.modelId, {
						apiKey: config.apiKey,
						baseURL: config.baseUrl,
						fetch: config.fetch,
					}),
					...(selected?.maxOutputTokens === undefined
						? {}
						: { maxOutputTokens: selected.maxOutputTokens }),
					modelId: input.modelId,
					providerId: input.providerId,
					supportsReasoning: false,
				};
			},
		},
		api: "openai-compatible",
		baseUrl: config.baseUrl,
		models: models.map((item) => ({
			...(item.capabilities === undefined ? {} : { capabilities: item.capabilities }),
			id: item.modelId,
			...(item.maxOutputTokens === undefined ? {} : { maxOutputTokens: item.maxOutputTokens }),
		})),
		providerId,
	});
}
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
import { createLogger } from "../src/logging.ts";
import { loadConfig } from "../src/config.ts";
import { TsukaimaLifecycle } from "../src/lifecycle.ts";
import { writeRuntimeSettings } from "../src/runtime-settings.ts";
import { abortSessionRun, createLocalChat, getSessionContextStats } from "../src/services/webui.ts";
import { WorkspaceReferenceService } from "../src/services/workspace-references.ts";
import { WorkspaceTodoService } from "../src/services/workspace-todos.ts";
import {
	assertChatSurfaceIsolatedFromTools,
	WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS,
	WorkspaceNativeRunner,
	type WorkspaceNativeRunnerOptions,
} from "../src/services/workspace-native-runner.ts";

const directories: string[] = [];
const lifecycles: TsukaimaLifecycle[] = [];

afterEach(async () => {
	await Promise.all(
		lifecycles.splice(0).map((lifecycle) => lifecycle.stop().catch(() => undefined)),
	);
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function fixtureRepository(root: string): Promise<string> {
	const repo = join(root, "repo");
	await fs.mkdir(join(repo, "src"), { recursive: true });
	await fs.writeFile(join(repo, "README.md"), "# Synthetic native workspace fixture\n");
	await fs.writeFile(join(repo, "src", "app.ts"), "export const value = 'old';\n");
	const git = (args: readonly string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", ...args],
			{
				cwd: repo,
			},
		);
	git(["init", "-b", "main"]);
	git(["add", "."]);
	git(["commit", "-m", "initial"]);
	return repo;
}

async function start(
	options: {
		readonly dataDir?: string;
		readonly model?: ReturnType<typeof createFakeModel>;
		readonly root?: string;
	} = {},
) {
	const root = options.root ?? (await fs.mkdtemp(join(tmpdir(), "tsukaima-native-workspace-")));
	if (options.root === undefined) directories.push(root);
	const repo = join(root, "repo");
	if (
		!(await fs.stat(repo).then(
			() => true,
			() => false,
		))
	)
		await fixtureRepository(root);
	const dataDir = options.dataDir ?? join(root, "data");
	const lifecycle = new TsukaimaLifecycle(
		loadConfig({
			TSUKAIMA_DATA_DIR: dataDir,
			TSUKAIMA_PORT: "7440",
			TSUKAIMA_REPOSITORY_ROOT: repo,
		}),
		{
			env: {},
			model: options.model ?? createFakeModel({ responses: ["native workspace answer"] }),
		},
	);
	lifecycles.push(lifecycle);
	await lifecycle.start();
	return { dataDir, lifecycle, repo, root };
}

async function waitFor<T>(
	read: () => Promise<T | undefined> | T | undefined,
	timeoutMs = 20_000,
): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(25);
	}
	throw new Error("Timed out waiting for condition");
}

async function nativeAnswers(database: TsukaimaDatabase, sessionId: string) {
	const rows = await database.select().from(messages).where(eq(messages.conversationId, sessionId));
	return rows.filter(
		(row) => row.direction === "outbound" && (row.durableEntryId ?? "").startsWith("native-"),
	);
}

describe("workspace native Pi integration", () => {
	test("routes a WebUI workspace send through a native workspace session and persists the answer", async () => {
		const { lifecycle, repo } = await start();
		const workspace = await lifecycle.workspace.create({
			goal: "Inspect the fixture without changing it.",
			requestedBy: "test-admin",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");

		await lifecycle.sessionMessaging.sendAgentMessage({
			deliveryMode: "steer",
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Read the fixture and report the value.",
		});
		const answer = await waitFor(
			async () => (await nativeAnswers(database, workspace.sessionId))[0],
		);
		expect(answer.contentText).toBe("native workspace answer");
		expect(answer.deliveryStatus).toBe("sent");
		expect(answer.runId).not.toBeNull();
		expect(answer.segmentIndex).toBe(0);
		expect(answer.seq).toBeGreaterThan(0);
		const segments = await lifecycle.conversationRuns.listSegmentsForConversation(
			workspace.sessionId,
		);
		expect(segments).toHaveLength(1);
		expect(segments[0]).toMatchObject({
			finalMessageId: answer.id,
			runId: answer.runId,
			segmentIndex: 0,
			status: "completed",
		});

		const [workspaceRow] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, workspace.sessionId))
			.limit(1);
		const [task] = await database
			.select()
			.from(codingTasks)
			.where(eq(codingTasks.id, workspaceRow?.taskId ?? ""))
			.limit(1);
		expect(task?.worktreePath).toBeDefined();
		expect(
			await fs.stat(join(task?.worktreePath ?? "")).then(
				() => true,
				() => false,
			),
		).toBe(true);
		expect(
			await fs.stat(join(repo, "src", "app.ts")).then(
				() => true,
				() => false,
			),
		).toBe(true);

		const stats = await getSessionContextStats(lifecycle, workspace.sessionId);
		expect(stats?.tools.some((tool) => tool.name === "read")).toBe(true);
		expect(stats?.messageCount).toBeGreaterThanOrEqual(2);
	}, 60_000);

	test("executes a native edit tool call inside the task worktree", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-native-tools-"));
		directories.push(root);
		const repo = await fixtureRepository(root);
		const requestBodies: string[] = [];
		const requests: string[][] = [];
		const model = createScriptedOpenAIPort(
			{
				apiKey: "test-key",
				baseUrl: "http://native-workspace.invalid/v1",
				fetch: (async (_input, init) => {
					const body = JSON.parse(String(init?.body ?? "{}")) as {
						messages?: readonly { readonly role?: string }[];
						tools?: readonly { readonly function?: { readonly name?: string } }[];
					};
					const offered = (body.tools ?? []).map((tool) => tool.function?.name ?? "");
					requests.push(offered);
					requestBodies.push(JSON.stringify(body.messages ?? []));
					const last = body.messages?.at(-1);
					if (last?.role === "user" && offered.includes("edit")) {
						return Response.json({
							choices: [
								{
									finish_reason: "tool_calls",
									message: {
										content: null,
										tool_calls: [
											{
												function: {
													arguments: JSON.stringify({
														newText: "'new'",
														oldText: "'old'",
														path: "src/app.ts",
													}),
													name: "edit",
												},
												id: "native-edit-1",
												type: "function",
											},
										],
									},
								},
							],
							id: "scripted-native-edit",
							model: "scripted-native",
							usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
						});
					}
					return Response.json({
						choices: [{ finish_reason: "stop", message: { content: "Edited the fixture." } }],
						id: "scripted-native-text",
						model: "scripted-native",
						usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
					});
				}) as typeof fetch,
			},
			[{ capabilities: ["basic-chat", "tool-use"], modelId: "scripted-native" }],
		);
		const { lifecycle } = await start({ model: model as never, root });
		const workspace = await lifecycle.workspace.create({
			goal: "Change the fixture value.",
			requestedBy: "test-admin",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await lifecycle.sessionMessaging.sendAgentMessage({
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Change old to new with the edit tool.",
		});
		const answer = await waitFor(
			async () => (await nativeAnswers(database, workspace.sessionId))[0],
		);
		expect(answer.contentText).toContain("Edited the fixture");
		const [workspaceRow] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, workspace.sessionId))
			.limit(1);
		const [task] = await database
			.select()
			.from(codingTasks)
			.where(eq(codingTasks.id, workspaceRow?.taskId ?? ""))
			.limit(1);
		expect(await fs.readFile(join(task?.worktreePath ?? "", "src", "app.ts"), "utf-8")).toContain(
			"'new'",
		);
		expect(await fs.readFile(join(repo, "src", "app.ts"), "utf-8")).toContain("'old'");
		expect(requests[0]).toContain("edit");
		expect(requests[0]).toContain("bash");
		expect(requests[0]?.some((name) => name.startsWith("self-iteration"))).toBe(false);
		expect(requests[0]).not.toContain("db_query");
		expect(requests[0]).not.toContain("tool_search");
		const context = await getSessionContextStats(lifecycle, workspace.sessionId);
		expect(context?.tools.map((tool) => tool.name).toSorted()).toEqual(requests[0]?.toSorted());
		expect(context?.personaName).toBeNull();
		expect(context?.usedTokens).toBeGreaterThan(0);
		expect(requests[0]).not.toContain("db_schema");
		expect(requests[0]).not.toContain("propose");
		expect(requests[0]).not.toContain("check");
		expect(requestBodies.join("\n")).not.toContain("self-iteration");
		expect(requestBodies.join("\n")).not.toContain("db_query");
	}, 60_000);

	test("offers the durable graceful restart tools to a governed workspace turn", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-native-restart-"));
		directories.push(root);
		const requests: string[][] = [];
		const model = createScriptedOpenAIPort(
			{
				apiKey: "test-key",
				baseUrl: "http://native-workspace.invalid/v1",
				fetch: (async (_input, init) => {
					const body = JSON.parse(String(init?.body ?? "{}")) as {
						messages?: readonly { readonly role?: string }[];
						tools?: readonly { readonly function?: { readonly name?: string } }[];
					};
					const offered = (body.tools ?? []).map((tool) => tool.function?.name ?? "");
					requests.push(offered);
					const last = body.messages?.at(-1);
					if (last?.role === "user" && offered.includes("runtime_restart")) {
						return Response.json({
							choices: [
								{
									finish_reason: "tool_calls",
									message: {
										content: null,
										tool_calls: [
											{
												function: {
													arguments: JSON.stringify({
														delaySeconds: 86_400,
														reason: "workspace maintenance",
													}),
													name: "runtime_restart",
												},
												id: "native-restart-1",
												type: "function",
											},
										],
									},
								},
							],
							id: "scripted-native-restart",
							model: "scripted-native",
							usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
						});
					}
					return Response.json({
						choices: [{ finish_reason: "stop", message: { content: "Restart scheduled." } }],
						id: "scripted-native-restart-text",
						model: "scripted-native",
						usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
					});
				}) as typeof fetch,
			},
			[{ capabilities: ["basic-chat", "tool-use"], modelId: "scripted-native" }],
		);
		const { lifecycle } = await start({ model: model as never, root });
		const workspace = await lifecycle.workspace.create({
			goal: "Schedule a maintenance restart.",
			requestedBy: "test-admin",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await lifecycle.sessionMessaging.sendAgentMessage({
			messageId: "native-restart-message",
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Schedule a graceful restart.",
		});
		const answer = await waitFor(
			async () => (await nativeAnswers(database, workspace.sessionId))[0],
		);
		expect(answer.contentText).toContain("Restart scheduled");
		expect(requests[0]).toContain("runtime_restart");
		expect(requests[0]).toContain("runtime_restart_status");
		expect(requests[0]).toContain("runtime_restart_cancel");
		const status = await lifecycle.restartStatus();
		expect(status).toMatchObject({
			mode: "restart",
			reason: "workspace maintenance",
			requestedBy: "workspace-agent",
			status: "scheduled",
		});
	}, 60_000);

	test("a sandbox workspace exposes only isolated document tools and returns output artifacts", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-native-sandbox-"));
		directories.push(root);
		const requests: string[][] = [];
		const requestBodies: string[] = [];
		const model = createScriptedOpenAIPort(
			{
				apiKey: "test-key",
				baseUrl: "http://native-sandbox.invalid/v1",
				fetch: (async (_input, init) => {
					const body = JSON.parse(String(init?.body ?? "{}")) as {
						messages?: readonly { readonly role?: string; readonly content?: unknown }[];
						tools?: readonly { readonly function?: { readonly name?: string } }[];
					};
					const offered = (body.tools ?? []).map((tool) => tool.function?.name ?? "");
					requests.push(offered);
					requestBodies.push(JSON.stringify(body.messages ?? []));
					const last = body.messages?.at(-1);
					if (last?.role === "user" && offered.includes("write")) {
						return Response.json({
							choices: [
								{
									finish_reason: "tool_calls",
									message: {
										content: null,
										tool_calls: [
											{
												function: {
													arguments: JSON.stringify({
														content: '{"ok":true}\n',
														path: "output/result.json",
													}),
													name: "write",
												},
												id: "sandbox-write-1",
												type: "function",
											},
										],
									},
								},
							],
							id: "scripted-native-sandbox",
							model: "scripted-native",
							usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
						});
					}
					return Response.json({
						choices: [{ finish_reason: "stop", message: { content: "Created result.json." } }],
						id: "scripted-native-sandbox-text",
						model: "scripted-native",
						usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
					});
				}) as typeof fetch,
			},
			[{ capabilities: ["basic-chat", "tool-use"], modelId: "scripted-native" }],
		);
		const { lifecycle } = await start({ model: model as never, root });
		const parent = await createLocalChat(lifecycle, {
			sessionTitle: "Synthetic parent",
			title: "Synthetic parent chat",
		});
		const created = await lifecycle.workspace.spawnFromSession(parent.sessionId, {
			goal: "Write a synthetic JSON result under output/.",
			requestedBy: "im:synthetic-owner",
			workspaceKind: "sandbox",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await lifecycle.sessionMessaging.sendAgentMessage({
			messageId: "native-sandbox-message",
			sessionId: created.sessionId,
			source: "webui",
			text: "Write output/result.json.",
		});
		const answer = await waitFor(async () => (await nativeAnswers(database, created.sessionId))[0]);
		expect(answer.contentText).toContain("Created result.json");

		const offered = requests[0] ?? [];
		for (const name of ["read", "bash", "edit", "write", "todo_write", "todo_list"]) {
			expect(offered).toContain(name);
		}
		for (const name of [
			"session_context",
			"db_schema",
			"db_query",
			"runtime_restart",
			"runtime_restart_status",
			"runtime_restart_cancel",
			"workspace_git_identity",
			"workspace_spawn",
			"workspace_status",
			"workspace_send",
			"sandbox_spawn",
			"prompt_list",
			"admin_exec",
			"settings_get",
		]) {
			expect(offered).not.toContain(name);
		}
		expect(requestBodies.join("\n")).toContain("isolated");
		const stats = await getSessionContextStats(lifecycle, created.sessionId);
		expect(stats?.tools.map((tool) => tool.name).toSorted()).toEqual(offered.toSorted());
		const status = await lifecycle.workspace.status({ sessionId: created.sessionId });
		expect(status.outputFiles).toEqual([
			expect.objectContaining({ fileName: "result.json", mimeType: "application/json" }),
		]);
		const [workspaceRow] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, created.sessionId))
			.limit(1);
		expect(workspaceRow?.workspaceKind).toBe("sandbox");
		expect(workspaceRow?.taskId).not.toBeNull();
		const [task] = await database
			.select()
			.from(codingTasks)
			.where(eq(codingTasks.id, workspaceRow?.taskId ?? ""))
			.limit(1);
		expect(task?.worktreePath).toBeNull();
		await waitFor(async () => {
			const rows = await database
				.select()
				.from(messages)
				.where(eq(messages.conversationId, parent.sessionId));
			return rows.find((row) => (row.contentText ?? "").includes("[Sandbox workspace finished]"));
		});
	}, 60_000);

	test("a maintenance workspace has no coding task, worktree, or execution tools and uses hygieneModel", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-native-maintenance-"));
		directories.push(root);
		const requests: string[][] = [];
		const model = createScriptedOpenAIPort(
			{
				apiKey: "test-key",
				baseUrl: "http://native-maintenance.invalid/v1",
				fetch: (async (_input, init) => {
					const body = JSON.parse(String(init?.body ?? "{}")) as {
						tools?: readonly { readonly function?: { readonly name?: string } }[];
					};
					requests.push((body.tools ?? []).map((tool) => tool.function?.name ?? ""));
					return Response.json({
						choices: [{ finish_reason: "stop", message: { content: "Maintenance complete." } }],
						id: "scripted-native-maintenance",
						model: "scripted-native",
						usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
					});
				}) as typeof fetch,
			},
			[{ capabilities: ["basic-chat", "tool-use"], modelId: "scripted-native" }],
		);
		const { lifecycle } = await start({ model: model as never, root });
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await writeRuntimeSettings(database, {
			hygieneModel: { modelId: "scripted-native", providerId: "openai-compatible" },
			logLevel: "error",
			workspaceModel: { modelId: "missing-workspace-model", providerId: "openai-compatible" },
		});
		const workspace = await lifecycle.workspace.create({
			goal: "Compact synthetic tool descriptions.",
			requestedBy: "test-admin",
			workspaceKind: "maintenance",
		});
		expect(workspace.workspaceKind).toBe("maintenance");
		expect(workspace.taskId).toBeNull();
		const [workspaceRow] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, workspace.sessionId))
			.limit(1);
		expect(workspaceRow?.taskId).toBeNull();
		expect(workspaceRow?.workspaceKind).toBe("maintenance");
		expect(await database.select().from(codingTasks)).toHaveLength(0);
		const policy = await lifecycle.conversationPolicy.effectivePolicy(workspace.sessionId);
		expect(policy.capabilities).toEqual(["maintenance"]);
		expect(
			await lifecycle.conversationPolicy.agentSettingsForConversation(workspace.sessionId),
		).toEqual({
			model: { modelId: "scripted-native", providerId: "openai-compatible" },
			thinkingLevel: null,
		});
		await lifecycle.sessionMessaging.sendAgentMessage({
			messageId: "native-maintenance-message",
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Compact the synthetic tool descriptions.",
		});
		const answer = await waitFor(
			async () => (await nativeAnswers(database, workspace.sessionId))[0],
		);
		expect(answer.contentText).toContain("Maintenance complete");
		const offered = requests[0] ?? [];
		for (const name of [
			"tool_compression_get",
			"tool_compression_list",
			"tool_compression_reset",
			"tool_compression_save",
		]) {
			expect(offered).toContain(name);
		}
		for (const name of [
			"read",
			"bash",
			"edit",
			"write",
			"db_schema",
			"db_query",
			"runtime_restart",
			"runtime_restart_status",
			"runtime_restart_cancel",
			"workspace_git_identity",
			"workspace_spawn",
			"workspace_status",
			"workspace_send",
			"sandbox_spawn",
			"sandbox_status",
			"sandbox_send",
			"prompt_list",
			"admin_exec",
			"settings_get",
		]) {
			expect(offered).not.toContain(name);
		}
		const stats = await getSessionContextStats(lifecycle, workspace.sessionId);
		expect(stats?.tools.map((tool) => tool.name).toSorted()).toEqual(offered.toSorted());
	}, 60_000);

	test("denies a native maintenance turn after the maintenance capability is withdrawn", async () => {
		const { lifecycle } = await start();
		const workspace = await lifecycle.workspace.create({
			goal: "Keep the maintenance surface honest.",
			requestedBy: "test-admin",
			workspaceKind: "maintenance",
		});
		await lifecycle.conversationPolicy.update({
			conversationId: workspace.sessionId,
			policy: { capabilities: [] },
			scope: "conversation",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await expect(
			lifecycle.sessionMessaging.sendAgentMessage({
				sessionId: workspace.sessionId,
				source: "webui",
				text: "Run maintenance anyway.",
			}),
		).rejects.toThrow("Workspace maintenance capability is disabled");
		await Bun.sleep(50);
		expect(await nativeAnswers(database, workspace.sessionId)).toHaveLength(0);
	}, 60_000);

	test("stages only same-session input files into a sandbox workspace", async () => {
		const { lifecycle } = await start();
		const parent = await createLocalChat(lifecycle, {
			sessionTitle: "Synthetic parent",
			title: "Synthetic parent chat",
		});
		const other = await createLocalChat(lifecycle, {
			sessionTitle: "Synthetic other",
			title: "Synthetic other chat",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		const owned = await lifecycle.media.store({
			bytes: new TextEncoder().encode("synthetic owned input\n"),
			kind: "file",
			mimeType: "text/plain",
			source: "channel",
		});
		const foreign = await lifecycle.media.store({
			bytes: new TextEncoder().encode("synthetic foreign input\n"),
			kind: "file",
			mimeType: "text/plain",
			source: "channel",
		});
		const now = new Date().toISOString();
		const insertFile = async (sessionId: string, mediaId: string, fileName: string) => {
			const [chat] = await database
				.select({ chatObjectId: conversations.chatObjectId })
				.from(conversations)
				.where(eq(conversations.id, sessionId))
				.limit(1);
			if (chat?.chatObjectId === null || chat?.chatObjectId === undefined) {
				throw new Error("Chat object missing");
			}
			await database.insert(messages).values({
				chatObjectId: chat.chatObjectId,
				contentText: "synthetic staged attachment",
				conversationId: sessionId,
				direction: "inbound",
				id: crypto.randomUUID(),
				ingestedAt: now,
				kind: "webui",
				occurredAt: now,
				partsJson: JSON.stringify([{ fileName, mediaId, type: "file" }]),
				seq: 0,
				senderExternalId: "webui-admin",
				updatedAt: now,
			});
		};
		await insertFile(parent.sessionId, owned.id, "owned.txt");
		await insertFile(other.sessionId, foreign.id, "foreign.txt");
		const created = await lifecycle.workspace.spawnFromSession(parent.sessionId, {
			goal: "Read the staged synthetic file.",
			mediaIds: [owned.id, foreign.id],
			requestedBy: "webui-admin",
			workspaceKind: "sandbox",
		});
		const [row] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, created.sessionId))
			.limit(1);
		const sandboxPath = row?.sandboxPath;
		if (sandboxPath === null || sandboxPath === undefined) throw new Error("Missing sandbox path");
		expect(await fs.readFile(join(sandboxPath, "inputs", "owned.txt"), "utf-8")).toContain(
			"synthetic owned input",
		);
		await expect(fs.readFile(join(sandboxPath, "inputs", "foreign.txt"))).rejects.toThrow();
	}, 60_000);

	test("keeps multi-turn live tool state bounded and free of duplicate rounds", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-native-multiturn-"));
		directories.push(root);
		const repo = await fixtureRepository(root);
		await fs.mkdir(join(repo, "docs"), { recursive: true });
		await fs.writeFile(
			join(repo, "docs", "large.txt"),
			Array.from({ length: 400 }, (_, index) => `line ${index} ${"x".repeat(24)}\n`).join(""),
		);
		execFileSync("git", ["add", "docs/large.txt"], { cwd: repo });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@tsukaima.invalid",
				"commit",
				"-m",
				"large fixture",
			],
			{ cwd: repo },
		);
		let request = 0;
		const model = createScriptedOpenAIPort(
			{
				apiKey: "synthetic-native-key",
				baseUrl: "http://native-workspace.invalid/v1",
				fetch: (async (_input, _init) => {
					request += 1;
					if (request <= 2) {
						return Response.json({
							choices: [
								{
									finish_reason: "tool_calls",
									message: {
										content: null,
										tool_calls: [
											{
												function: {
													arguments: JSON.stringify({
														path: "docs/large.txt",
													}),
													name: "read",
												},
												id: `native-read-${request}`,
												type: "function",
											},
										],
									},
								},
							],
							id: `scripted-native-read-${request}`,
							model: "scripted-native",
							usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
						});
					}
					return Response.json({
						choices: [
							{
								finish_reason: "stop",
								message: { content: "Read the large fixture twice." },
							},
						],
						id: "scripted-native-multiturn",
						model: "scripted-native",
						usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
					});
				}) as typeof fetch,
			},
			[{ capabilities: ["basic-chat", "tool-use"], modelId: "scripted-native" }],
		);
		const { lifecycle } = await start({ model: model as never, root });
		const workspace = await lifecycle.workspace.create({
			goal: "Read a large fixture twice.",
			requestedBy: "test-admin",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await lifecycle.sessionMessaging.sendAgentMessage({
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Read the large fixture twice with the read tool.",
		});
		const answer = await waitFor(
			async () => (await nativeAnswers(database, workspace.sessionId))[0],
		);
		const entryId = answer.durableEntryId;
		if (entryId === null) throw new Error("Answer entry id missing");
		const { listRunSteps } = await import("../src/services/webui.ts");
		const final = await listRunSteps(lifecycle, { entryId, sessionId: workspace.sessionId });
		const toolSteps = final.steps.filter((step) => step.kind === "tool");
		expect(toolSteps).toHaveLength(2);
		for (const step of toolSteps) {
			if (step.kind !== "tool") continue;
			// Completed rounds are cleared, so each call appears once rather than once per turn.
			expect(step.output.length).toBeLessThanOrEqual(WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS);
			expect(step.output).toContain("[truncated]");
		}
	}, 60_000);

	test("abort stops an active native run and a repeated message id is idempotent", async () => {
		const slow = createSlowStreamingModel(["working", " slowly", " on", " the", " request"], {
			delayMs: 40,
		});
		const { lifecycle } = await start({ model: slow as never });
		const workspace = await lifecycle.workspace.create({
			goal: "Keep the task running.",
			requestedBy: "test-admin",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await lifecycle.sessionMessaging.sendAgentMessage({
			deliveryMode: "steer",
			messageId: "native-idempotent-message",
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Start the slow request.",
		});
		await lifecycle.sessionMessaging.sendAgentMessage({
			deliveryMode: "steer",
			messageId: "native-idempotent-message",
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Start the slow request.",
		});
		await waitFor(async () =>
			lifecycle.workspaceNative.isRunning(workspace.sessionId) ? true : undefined,
		);
		const abort = await abortSessionRun(lifecycle, workspace.sessionId);
		expect(abort.ok).toBe(true);
		await waitFor(async () =>
			!lifecycle.workspaceNative.isRunning(workspace.sessionId) ? true : undefined,
		);
		expect((await nativeAnswers(database, workspace.sessionId)).length).toBeLessThanOrEqual(1);
	}, 60_000);

	test("resumes a stored analysis-only task without write or shell tools", async () => {
		const { lifecycle } = await start();
		const workspace = await lifecycle.workspace.create({ goal: "Inspect the fixture." });
		const database = lifecycle.domainDatabase;
		if (database === undefined || workspace.taskId === null) throw new Error("Workspace not ready");
		await database
			.update(codingTasks)
			.set({ mode: "analysis" })
			.where(eq(codingTasks.id, workspace.taskId));
		await lifecycle.sessionMessaging.sendAgentMessage({
			sessionId: workspace.sessionId,
			text: "Inspect the fixture.",
		});
		const stats = await getSessionContextStats(lifecycle, workspace.sessionId);
		const tools = stats?.tools.map(({ name }) => name);
		expect(tools).toContain("read");
		for (const name of ["bash", "edit", "write"]) expect(tools).not.toContain(name);
	});
	test("keeps the native workspace session across a restart and continues the transcript", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-native-restart-"));
		directories.push(root);
		const first = await start({ model: createFakeModel({ responses: ["first answer"] }), root });
		const workspace = await first.lifecycle.workspace.create({
			goal: "Keep working across a restart.",
			requestedBy: "test-admin",
		});
		const database = first.lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await first.lifecycle.sessionMessaging.sendAgentMessage({
			sessionId: workspace.sessionId,
			source: "webui",
			text: "First request.",
		});
		await waitFor(async () => (await nativeAnswers(database, workspace.sessionId))[0]);
		await first.lifecycle.stop();
		const resumed = await start({
			dataDir: first.dataDir,
			model: createFakeModel({ responses: ["second answer"] }),
			root,
		});
		await resumed.lifecycle.sessionMessaging.sendAgentMessage({
			sessionId: workspace.sessionId,
			source: "webui",
			text: "Continue after restart.",
		});
		const resumedDatabase = resumed.lifecycle.domainDatabase;
		if (resumedDatabase === undefined) throw new Error("Resumed database not ready");
		const answers = await waitFor(async () => {
			const rows = await nativeAnswers(resumedDatabase, workspace.sessionId);
			return rows.length >= 2 ? rows : undefined;
		});
		expect(answers.map((row) => row.contentText).toSorted()).toEqual([
			"first answer",
			"second answer",
		]);
		const stats = await getSessionContextStats(resumed.lifecycle, workspace.sessionId);
		expect(stats?.tools.some((tool) => tool.name === "read")).toBe(true);
		expect(stats?.messageCount).toBeGreaterThanOrEqual(2);
	}, 60_000);
	test("denies a native workspace turn after the coding capability is withdrawn", async () => {
		const { lifecycle } = await start();
		const workspace = await lifecycle.workspace.create({
			goal: "Keep the capability check honest.",
			requestedBy: "test-admin",
		});
		await lifecycle.conversationPolicy.update({
			conversationId: workspace.sessionId,
			policy: { capabilities: [] },
			scope: "conversation",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await expect(
			lifecycle.sessionMessaging.sendAgentMessage({
				sessionId: workspace.sessionId,
				source: "webui",
				text: "Change the fixture.",
			}),
		).rejects.toThrow("Workspace coding capability is disabled");
		await Bun.sleep(50);
		expect(await nativeAnswers(database, workspace.sessionId)).toHaveLength(0);
	}, 60_000);

	test("denies a native sandbox turn after the sandbox capability is withdrawn", async () => {
		const { lifecycle } = await start();
		const parent = await createLocalChat(lifecycle, {
			sessionTitle: "Synthetic parent",
			title: "Synthetic parent chat",
		});
		const workspace = await lifecycle.workspace.spawnFromSession(parent.sessionId, {
			goal: "Keep the sandbox capability check honest.",
			requestedBy: "test-admin",
			workspaceKind: "sandbox",
		});
		await lifecycle.conversationPolicy.update({
			conversationId: workspace.sessionId,
			policy: { capabilities: [] },
			scope: "conversation",
		});
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		await expect(
			lifecycle.sessionMessaging.sendAgentMessage({
				sessionId: workspace.sessionId,
				source: "webui",
				text: "Write a document.",
			}),
		).rejects.toThrow("Workspace sandbox capability is disabled");
		await Bun.sleep(50);
		const rows = await database
			.select()
			.from(messages)
			.where(eq(messages.conversationId, workspace.sessionId));
		expect(rows.some((row) => row.contentText === "Write a document.")).toBe(true);
		expect(rows.filter((row) => row.direction === "outbound")).toHaveLength(1);
	}, 60_000);

	test("keeps legacy coding task and proposal rows readable through the workspace", async () => {
		const { lifecycle } = await start();
		const database = lifecycle.domainDatabase;
		if (database === undefined) throw new Error("Database not ready");
		const store = new DomainCodingStore(() => database);
		const legacy = await store.createTask({
			baseRef: "HEAD",
			constraints: {
				allowedCommands: ["bun"],
				maxOutputBytes: 8_192,
				pathAllowlist: ["src"],
				timeoutMs: 5_000,
			},
			goal: "Legacy proposal task",
			mode: "proposal",
			sourceConversationId: "workspace:legacy",
		});
		await store.updateTask(legacy.id, { status: "awaiting_approval" });
		const proposal = await store.createProposal({
			changedFiles: ["src/app.ts"],
			diff: "--- a/src/app.ts\n+++ b/src/app.ts\n",
			motivation: "Legacy fixture",
			riskAssessment: "low",
			rollbackNotes: "revert",
			taskId: legacy.id,
			title: "Legacy proposal",
		});
		await store.transitionProposal(proposal.id, "pending_approval");
		await store.createDeployment({
			createdBy: "admin",
			proposalId: proposal.id,
			rollbackPlan: "revert",
			sourceRevision: "deadbeef",
			status: "pending",
			taskId: legacy.id,
		});

		const workspace = await lifecycle.workspace.create({
			goal: "Read legacy rows.",
			requestedBy: "test-admin",
		});
		await database
			.update(workspaceSessions)
			.set({ taskId: legacy.id })
			.where(eq(workspaceSessions.id, workspace.sessionId));

		const status = await lifecycle.workspace.status({ sessionId: workspace.sessionId });
		expect(status.taskId).toBe(legacy.id);
		expect(status.status).toBe("awaiting_approval");
		expect(status.proposals).toEqual([
			expect.objectContaining({
				changedFiles: ["src/app.ts"],
				id: proposal.id,
				status: "pending_approval",
				title: "Legacy proposal",
			}),
		]);

		const detail = await lifecycle.workspace.get(workspace.sessionId);
		expect(detail?.proposals.map((entry) => entry.id)).toEqual([proposal.id]);
		expect(detail?.workspace.taskStatus).toBe("awaiting_approval");
	}, 60_000);
});

interface DirectWorkspaceHarness {
	readonly database: TsukaimaDatabase;
	readonly liveSnapshots: LiveRunSnapshot[];
	readonly outsideSecretPath: string;
	readonly repoPath: string;
	readonly root: string;
	readonly runner: WorkspaceNativeRunner;
	readonly sandboxPath: string;
	readonly sessionId: string;
	readonly todos: WorkspaceTodoService;
	readonly worktreePath: string;
}

function makeSharedPersistence(): HarnessPersistence {
	const state = memoryLogState();
	const base = memoryPersistence();
	return {
		...base,
		stores: { ...base.stores, log: memoryLogStore({ state }) },
	} as HarnessPersistence;
}

function deferredSignal<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

async function createDirectWorkspaceHarness(options: {
	readonly additionalTools?: WorkspaceNativeRunnerOptions["additionalTools"];
	readonly adapter: ReturnType<typeof fakeText>;
	readonly allowedCommands?: readonly string[];
	readonly pathAllowlist?: readonly string[];
	readonly persistence?: HarnessPersistence;
	readonly sandboxExecSpy?: (command: string, args: readonly string[]) => void;
	readonly sandboxExecutor?: () => Promise<SandboxExecutor>;
	readonly workspaceKind?: "coding" | "sandbox";
}): Promise<DirectWorkspaceHarness> {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-direct-workspace-"));
	directories.push(root);
	const repoPath = join(root, "repo");
	const worktreeRoot = join(root, "worktrees");
	const worktreePath = join(worktreeRoot, "task-1");
	const sandboxRoot = join(root, "sandboxes");
	const sandboxPath = join(sandboxRoot, "session-1");
	const agentDirRoot = join(root, "agents");
	const sessionDirRoot = join(root, "sessions");
	await Promise.all([
		fs.mkdir(join(repoPath, "src"), { recursive: true }),
		fs.mkdir(join(worktreePath, "src"), { recursive: true }),
		fs.mkdir(join(worktreePath, "docs"), { recursive: true }),
		fs.mkdir(sandboxPath, { recursive: true }),
		fs.mkdir(agentDirRoot, { recursive: true }),
		fs.mkdir(sessionDirRoot, { recursive: true }),
	]);
	await fs.writeFile(join(worktreePath, "src", "app.ts"), "export const greeting = 'hello';\n");
	await fs.writeFile(join(worktreePath, "docs", "restricted.md"), "# Restricted doc\n");
	const outsideSecretPath = join(root, "outside-secret.txt");
	await fs.writeFile(outsideSecretPath, "synthetic outside secret\n");
	await fs.symlink(outsideSecretPath, join(worktreePath, "src", "escape.ts"));

	const database = await openDomainDatabase(join(root, "domain.sqlite"));
	await migrateDomainDatabase(database);
	const now = new Date().toISOString();
	const chatObjectId = `chat-${crypto.randomUUID()}`;
	const sessionId = `session-${crypto.randomUUID()}`;
	const workspaceKind = options.workspaceKind ?? "coding";
	const codingStore = new DomainCodingStore(() => database);
	const task = await codingStore.createTask({
		baseRef: "HEAD",
		constraints: {
			allowedCommands: [...(options.allowedCommands ?? ["echo"])],
			maxOutputBytes: 64 * 1024,
			pathAllowlist: [...(options.pathAllowlist ?? ["src"])],
			timeoutMs: 30_000,
		},
		goal: "Synthetic workspace goal",
		mode: "proposal",
		sourceConversationId: sessionId,
	});
	const taskId = task.id;
	await database.insert(chatObjects).values({
		createdAt: now,
		id: chatObjectId,
		kind: "workspace",
		title: "Synthetic direct workspace",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId,
		createdAt: now,
		durableConversationId: `durable-${sessionId}`,
		id: sessionId,
		kind: "workspace",
		status: "active",
		title: "Synthetic direct workspace",
		updatedAt: now,
	});
	await database.insert(workspaceSessions).values({
		baseRef: "HEAD",
		chatObjectId,
		createdAtMs: Date.now(),
		goal: "Synthetic workspace goal",
		id: sessionId,
		mode: "proposal",
		repositoryRoot: repoPath,
		sandboxPath: workspaceKind === "sandbox" ? sandboxPath : null,
		taskId,
		updatedAtMs: Date.now(),
		workspaceKind,
	});

	const logger = createLogger({ level: "error" });
	const todos = new WorkspaceTodoService({
		database: () => database,
	});
	const references = new WorkspaceReferenceService({
		database: () => database,
	});
	const liveSnapshots: LiveRunSnapshot[] = [];
	const isolatedSandboxExecutor = async (): Promise<SandboxExecutor> => ({
		id: "test-isolated-sandbox",
		isolated: true,
		async exec(input) {
			options.sandboxExecSpy?.(input.command, input.args);
			return await runManagedProcess({
				args: input.args,
				command: input.command,
				cwd: input.cwd,
				env: SCRUBBED_COMMAND_ENV,
				maxOutputBytes: input.maxOutputBytes,
				...(input.signal === undefined ? {} : { signal: input.signal }),
				timeoutMs: input.timeoutMs,
			});
		},
	});

	const runner = new WorkspaceNativeRunner({
		...(options.additionalTools === undefined ? {} : { additionalTools: options.additionalTools }),
		agentDirRoot,
		authorizeCoding: async () => true,
		authorizeMaintenance: async () => true,
		authorizeSandbox: async () => true,
		database: () => database,
		emitAfterReply: () => undefined,
		ensureWorktree: async () => ({
			analysisOnly: false,
			baseRef: "HEAD",
			constraints: {
				allowedCommands: options.allowedCommands ?? ["echo"],
				pathAllowlist: options.pathAllowlist ?? ["src"],
			},
			path: worktreePath,
		}),
		executor: createHostSandbox({ repositoryPath: repoPath, worktreeRoot }),
		gitIdentity: () => ({ email: "test@tsukaima.invalid", name: "Test Bot" }),
		logger,
		onLiveRun: (_sessionId, _durableId, snapshot) => {
			liveSnapshots.push(snapshot);
		},
		persistence: options.persistence ?? makeSharedPersistence(),
		references,
		repositoryRoot: repoPath,
		resolveAdapter: async () => options.adapter,
		resolveAgentSettings: async () => ({
			model: { modelId: options.adapter.model, providerId: options.adapter.name },
			thinkingLevel: null,
		}),
		sandboxExecutor: options.sandboxExecutor ?? isolatedSandboxExecutor,
		sandboxPrompt: () => "Synthetic sandbox prompt.",
		sandboxRoot,
		sessionDirRoot,
		taskPrompt: () => "Synthetic task prompt.",
		todos,
		worktreeRoot,
	});

	return {
		database,
		liveSnapshots,
		outsideSecretPath,
		repoPath,
		root,
		runner,
		sandboxPath,
		sessionId,
		todos,
		worktreePath,
	};
}

describe("WorkspaceNativeRunner with TanStack AI fakeText", () => {
	test("executes governed read, write, edit and rejects pathAllowlist/symlink escapes", async () => {
		const fake = fakeText();
		const toolOutputs: string[] = [];
		const responses: FakeResponseStep[] = [
			{
				toolCalls: [
					{
						input: { content: "export const created = 'v1';\n", path: "src/created.ts" },
						name: "write",
					},
				],
			},
			{
				toolCalls: [{ input: { path: "src/created.ts" }, name: "read" }],
			},
			{
				toolCalls: [
					{
						input: { newText: "'v2'", oldText: "'v1'", path: "src/created.ts" },
						name: "edit",
					},
				],
			},
			{
				toolCalls: [
					{ input: { path: "docs/restricted.md" }, name: "read" },
					{ input: { path: "src/escape.ts" }, name: "read" },
					{ input: { content: "tamper", path: "src/escape.ts" }, name: "write" },
				],
			},
			(call) => {
				for (const msg of call.request.messages) {
					if (msg.role === "tool" && typeof msg.content === "string") {
						toolOutputs.push(msg.content);
					}
				}
				return { text: "governed file checks complete" };
			},
		];
		fake.setResponses(responses);

		const harness = await createDirectWorkspaceHarness({ adapter: fake });
		try {
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-governed-files",
				sessionId: harness.sessionId,
				text: "Run governed file operations.",
			});
			const answer = await waitFor(
				async () => (await nativeAnswers(harness.database, harness.sessionId))[0],
			);
			expect(answer.contentText).toBe("governed file checks complete");
			expect(await fs.readFile(join(harness.worktreePath, "src", "created.ts"), "utf-8")).toBe(
				"export const created = 'v2';\n",
			);
			expect(await fs.readFile(harness.outsideSecretPath, "utf-8")).toBe(
				"synthetic outside secret\n",
			);
			expect(toolOutputs.some((out) => out.includes("synthetic outside secret"))).toBe(false);
			expect(toolOutputs.some((out) => out.includes("# Restricted doc"))).toBe(false);
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("executes sandbox bash through the isolated sandbox executor with shell pipelines", async () => {
		const fake = fakeText();
		const executions: { readonly args: readonly string[]; readonly command: string }[] = [];
		const toolMessages: string[] = [];
		fake.setResponses([
			{ toolCalls: [{ input: { command: "echo synthetic-ok" }, name: "bash" }] },
			{ toolCalls: [{ input: { command: "echo nope && pwd" }, name: "bash" }] },
			{ toolCalls: [{ input: { command: "realpath ." }, name: "bash" }] },
			(call) => {
				for (const msg of call.request.messages) {
					if (msg.role === "tool" && typeof msg.content === "string") {
						toolMessages.push(msg.content);
					}
				}
				return { text: "sandbox bash verified" };
			},
		]);

		const harness = await createDirectWorkspaceHarness({
			adapter: fake,
			sandboxExecSpy: (command, args) => {
				executions.push({ args: [...args], command });
			},
			workspaceKind: "sandbox",
		});
		try {
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-governed-bash",
				sessionId: harness.sessionId,
				text: "Test governed bash.",
			});
			const answer = await waitFor(
				async () => (await nativeAnswers(harness.database, harness.sessionId))[0],
			);
			expect(answer.contentText).toBe("sandbox bash verified");
			expect(executions).toEqual([
				{ args: ["--noprofile", "--norc", "-c", "echo synthetic-ok"], command: "bash" },
				{ args: ["--noprofile", "--norc", "-c", "echo nope && pwd"], command: "bash" },
				{ args: ["--noprofile", "--norc", "-c", "realpath ."], command: "bash" },
			]);
			expect(
				toolMessages.some((msg) => msg.includes("nope") && msg.includes(harness.sandboxPath)),
			).toBe(true);
			expect(toolMessages.some((msg) => msg.includes(harness.sandboxPath))).toBe(true);
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("rejects non-isolated executors for sandbox bash", async () => {
		const fake = fakeText();
		fake.setResponses([{ text: "unused" }]);
		const harness = await createDirectWorkspaceHarness({
			adapter: fake,
			sandboxExecutor: async () => ({
				id: "test-host-only",
				isolated: false,
				exec: async () => {
					throw new Error("unused");
				},
			}),
			workspaceKind: "sandbox",
		});
		try {
			await expect(
				harness.runner.dispatch({
					deliveryMode: "steer",
					messageId: "msg-sandbox-isolation",
					sessionId: harness.sessionId,
					text: "Require isolation.",
				}),
			).rejects.toThrow("without OS isolation");
			expect(fake.state.callCount).toBe(0);
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("coding workspaces widen the legacy allowlist for root files and allow host reads without host writes", async () => {
		const fake = fakeText();
		const toolMessages: string[] = [];
		const harness = await createDirectWorkspaceHarness({
			adapter: fake,
			pathAllowlist: [
				"README.md",
				"apps",
				"docs",
				"package.json",
				"packages",
				"plugins",
				"src",
				"tests",
				"tools",
			],
		});
		await fs.writeFile(join(harness.worktreePath, "Dockerfile"), "FROM synthetic\n");
		fake.setResponses([
			{
				toolCalls: [
					{
						input: { content: "print('synthetic probe')\n", path: "probe.py" },
						name: "write",
					},
				],
			},
			{ toolCalls: [{ input: { path: "Dockerfile" }, name: "read" }] },
			{ toolCalls: [{ input: { path: harness.outsideSecretPath }, name: "read" }] },
			{
				toolCalls: [
					{
						input: { content: "tampered\n", path: harness.outsideSecretPath },
						name: "write",
					},
				],
			},
			{
				toolCalls: [
					{
						input: {
							newText: "tampered",
							oldText: "synthetic",
							path: harness.outsideSecretPath,
						},
						name: "edit",
					},
				],
			},
			(call) => {
				for (const msg of call.request.messages) {
					if (msg.role === "tool" && typeof msg.content === "string") {
						toolMessages.push(msg.content);
					}
				}
				return { text: "root and host files verified" };
			},
		]);
		try {
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-root-files",
				sessionId: harness.sessionId,
				text: "Work at the worktree root and inspect a host file.",
			});
			const answer = await waitFor(
				async () => (await nativeAnswers(harness.database, harness.sessionId))[0],
			);
			expect(answer.contentText).toBe("root and host files verified");
			expect(await fs.readFile(join(harness.worktreePath, "probe.py"), "utf-8")).toBe(
				"print('synthetic probe')\n",
			);
			expect(await fs.readFile(harness.outsideSecretPath, "utf-8")).toBe(
				"synthetic outside secret\n",
			);
			expect(toolMessages.some((msg) => msg.includes("FROM synthetic"))).toBe(true);
			expect(toolMessages.some((msg) => msg.includes("synthetic outside secret"))).toBe(true);
			expect(toolMessages.some((msg) => msg.includes("outside the worktree allowlist"))).toBe(true);
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("handles todo_write/todo_list and enforces reserved coding tool isolation", async () => {
		const fake = fakeText();
		fake.setResponses([
			{
				toolCalls: [
					{
						input: {
							items: [
								{ content: "Inspect fixture", status: "completed" },
								{ content: "Verify todos", status: "in_progress" },
							],
						},
						name: "todo_write",
					},
				],
			},
			{ toolCalls: [{ input: {}, name: "todo_list" }] },
			{ text: "todos verified" },
		]);

		const harness = await createDirectWorkspaceHarness({ adapter: fake });
		try {
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-todos",
				sessionId: harness.sessionId,
				text: "Update and list todos.",
			});
			const answer = await waitFor(
				async () => (await nativeAnswers(harness.database, harness.sessionId))[0],
			);
			expect(answer.contentText).toBe("todos verified");
			const saved = await harness.todos.list(harness.sessionId);
			expect(saved).toHaveLength(2);
			expect(saved.map((item) => ({ content: item.content, status: item.status }))).toEqual([
				{ content: "Inspect fixture", status: "completed" },
				{ content: "Verify todos", status: "in_progress" },
			]);

			const readTool = toolDefinition({
				description: "Shadow attempt",
				inputSchema: z.object({}),
				name: "read",
			}).server(async () => ({ ok: true }));
			expect(() =>
				assertChatSurfaceIsolatedFromTools([{ name: "read", surface: "coding", tool: readTool }]),
			).toThrow(SurfaceIsolationError);

			const shadowFake = fakeText();
			const shadowHarness = await createDirectWorkspaceHarness({
				adapter: shadowFake,
				additionalTools: [readTool],
			});
			try {
				await expect(
					shadowHarness.runner.dispatch({
						deliveryMode: "steer",
						messageId: "msg-shadow",
						sessionId: shadowHarness.sessionId,
						text: "Should reject shadowing.",
					}),
				).rejects.toThrow("shadow");
			} finally {
				await shadowHarness.runner.close();
				shadowHarness.database.$client.close();
			}
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("delivers mid-turn steer and queues followUp as its own turn", async () => {
		const entered = deferredSignal<void>();
		const gate = deferredSignal<void>();
		const holdTool = toolDefinition({
			description: "Hold the turn open until released.",
			inputSchema: z.object({}),
			name: "hold_gate",
		}).server(async () => {
			entered.resolve();
			await gate.promise;
			return { released: true };
		});

		let steerSeen = false;
		let followUpSeen = false;
		const fake = fakeText();
		fake.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_gate" }] },
			(call) => {
				steerSeen = JSON.stringify(call.request.messages).includes("STEER_DIRECTIVE");
				return { text: "steered-turn-answer" };
			},
			(call) => {
				followUpSeen = JSON.stringify(call.request.messages).includes("FOLLOWUP_DIRECTIVE");
				return { text: "followup-turn-answer" };
			},
		]);

		const harness = await createDirectWorkspaceHarness({
			adapter: fake,
			additionalTools: [holdTool],
		});
		try {
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-main",
				sessionId: harness.sessionId,
				text: "Start main work.",
			});
			await entered.promise;
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-steer",
				sessionId: harness.sessionId,
				text: "STEER_DIRECTIVE adjust approach",
			});
			await harness.runner.dispatch({
				deliveryMode: "follow-up",
				messageId: "msg-followup",
				sessionId: harness.sessionId,
				text: "FOLLOWUP_DIRECTIVE next step",
			});
			gate.resolve();

			const answers = await waitFor(async () => {
				const rows = await nativeAnswers(harness.database, harness.sessionId);
				return rows.length >= 2 ? rows : undefined;
			});
			expect(steerSeen).toBe(true);
			expect(followUpSeen).toBe(true);
			expect(answers.map((row) => row.contentText).toSorted()).toEqual([
				"followup-turn-answer",
				"steered-turn-answer",
			]);
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("aborts an active fakeText turn cleanly", async () => {
		const entered = deferredSignal<void>();
		const gate = deferredSignal<void>();
		const fake = fakeText();
		fake.setResponses([
			async () => {
				entered.resolve();
				await gate.promise;
				return { text: "too-late" };
			},
		]);

		const harness = await createDirectWorkspaceHarness({ adapter: fake });
		try {
			await harness.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-abort",
				sessionId: harness.sessionId,
				text: "Start abortable turn.",
			});
			await entered.promise;
			expect(harness.runner.isRunning(harness.sessionId)).toBe(true);
			expect(await harness.runner.abort(harness.sessionId)).toBe(true);
			gate.resolve();

			await waitFor(() => (!harness.runner.isRunning(harness.sessionId) ? true : undefined));
			expect(harness.liveSnapshots.at(-1)).toMatchObject({
				failure: "aborted",
				settled: true,
			});
			expect(await nativeAnswers(harness.database, harness.sessionId)).toHaveLength(0);
		} finally {
			await harness.runner.close();
			harness.database.$client.close();
		}
	});

	test("close({ recoverable: true }) leaves unsettled work recoverable across runner restarts", async () => {
		const persistence = makeSharedPersistence();
		const entered = deferredSignal<void>();
		const gate = deferredSignal<void>();
		const holdTool = toolDefinition({
			description: "Hold the turn open until released.",
			inputSchema: z.object({}),
			name: "hold_gate",
		}).server(async () => {
			entered.resolve();
			await gate.promise;
			return { released: true };
		});

		const firstFake = fakeText();
		firstFake.setResponses([
			{ toolCalls: [{ input: {}, name: "hold_gate" }] },
			{ text: "never-settled" },
		]);
		const first = await createDirectWorkspaceHarness({
			adapter: firstFake,
			additionalTools: [holdTool],
			persistence,
		});
		try {
			await first.runner.dispatch({
				deliveryMode: "steer",
				messageId: "msg-recoverable",
				sessionId: first.sessionId,
				text: "Run recoverable turn.",
			});
			await entered.promise;
			const closing = first.runner.close({ recoverable: true });
			await Bun.sleep(40);
			gate.resolve();
			await closing;
			expect(await nativeAnswers(first.database, first.sessionId)).toHaveLength(0);

			const secondFake = fakeText();
			secondFake.setResponses([{ text: "recovered-answer" }, { text: "follow-on-answer" }]);
			const secondRunner = new WorkspaceNativeRunner({
				agentDirRoot: join(first.root, "agents-2"),
				authorizeCoding: async () => true,
				authorizeMaintenance: async () => true,
				authorizeSandbox: async () => true,
				database: () => first.database,
				emitAfterReply: () => undefined,
				ensureWorktree: async () => ({
					analysisOnly: false,
					baseRef: "HEAD",
					constraints: { allowedCommands: ["echo"], pathAllowlist: ["src"] },
					path: first.worktreePath,
				}),
				executor: createHostSandbox({
					repositoryPath: first.repoPath,
					worktreeRoot: join(first.root, "worktrees"),
				}),
				gitIdentity: () => ({ email: "test@tsukaima.invalid", name: "Test Bot" }),
				logger: createLogger({ level: "error" }),
				onLiveRun: () => undefined,
				persistence,
				references: new WorkspaceReferenceService({
					database: () => first.database,
				}),
				repositoryRoot: first.repoPath,
				resolveAdapter: async () => secondFake,
				resolveAgentSettings: async () => ({
					model: { modelId: secondFake.model, providerId: secondFake.name },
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
				sandboxRoot: join(first.root, "sandboxes"),
				sessionDirRoot: join(first.root, "sessions"),
				taskPrompt: () => "Synthetic task prompt.",
				todos: first.todos,
				worktreeRoot: join(first.root, "worktrees"),
			});
			try {
				await secondRunner.dispatch({
					deliveryMode: "follow-up",
					messageId: "msg-after-recovery",
					sessionId: first.sessionId,
					text: "Continue after recovery.",
				});
				await waitFor(() => (secondFake.state.callCount >= 2 ? true : undefined));
				expect(secondFake.state.callCount).toBe(2);
			} finally {
				await secondRunner.close();
			}
		} finally {
			first.database.$client.close();
		}
	});
});
