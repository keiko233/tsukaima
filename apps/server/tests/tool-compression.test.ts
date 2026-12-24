import { afterEach, describe, expect, test } from "bun:test";
import { chat } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDrizzleHarnessPersistence, TanStackConversationHost } from "@tsukaima/core";
import { migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import { createPluginToolsExtension, type PluginTool } from "@tsukaima/sdk";
import { createApp } from "../src/app.ts";
import { createLogger } from "../src/logging.ts";
import { HookBus } from "../src/services/hook-bus.ts";
import { ToolCompressionService } from "../src/services/tool-compression.ts";
import {
	authorizeToolCompressionToolCall,
	createToolCompressionToolsExtension,
	createWorkspaceToolCompressionTools,
} from "../src/services/tool-compression-tools.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function createTempDb() {
	const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-tool-comp-"));
	directories.push(dir);
	const database = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(database);
	return { database, dir };
}

function makeMcpTool(name: string, description: string, lazy = false): PluginTool {
	return {
		description,
		execute: async () => ({ content: [{ text: "ok", type: "text" }] }),
		lazy,
		name,
		parameters: {
			properties: {
				query: { description: "Search query", type: "string" },
			},
			required: ["query"],
			type: "object",
		},
		requiredPermissions: [],
		surface: "both",
	};
}

describe("ToolCompressionService", () => {
	test("discovers tools, applies runtime overrides in TanStackConversationHost, and tracks token savings", async () => {
		const { database } = await createTempDb();
		const logger = createLogger({ level: "error", target: "test" });
		const hooks = new HookBus(logger);
		const longDescription =
			"Search an external knowledge base with extensive markdown formatting, examples, and verbose instructions. ".repeat(
				10,
			);
		const liveTools: PluginTool[] = [
			makeMcpTool("mcp.docs.search", longDescription, false),
			makeMcpTool("sticker-meme.send", "Send a sticker.", false),
		];
		const pluginHost = {
			toolCatalog: () =>
				liveTools.map((tool) => ({
					modelName: tool.name.replace(/\./gu, "_"),
					pluginId: tool.name.startsWith("mcp.") ? "mcp" : "sticker-meme",
					pluginName: tool.name.startsWith("mcp.") ? "mcp" : "sticker-meme",
					tool,
				})),
		};

		let nowMs = 1_700_000_000_000;
		const spawned: { goal?: string; workspaceKind?: string }[] = [];
		const service = new ToolCompressionService({
			database: () => database,
			hooks,
			listMcpServers: () => [{ id: "docs", name: "Docs Server" }],
			logger,
			now: () => nowMs,
			pluginHost,
			workspace: () => ({
				create: async (input) => {
					spawned.push({
						...(input.goal === undefined ? {} : { goal: input.goal }),
						...(input.workspaceKind === undefined ? {} : { workspaceKind: input.workspaceKind }),
					});
					return {
						chatId: "chat-1",
						sessionId: "ws-session-1",
						taskId: "task-1",
						workspaceKind: "maintenance",
					};
				},
				sendToWorkspace: async () => ({
					deliveryMode: "steer",
					messageId: "msg-1",
					sessionId: "ws-session-1",
				}),
			}),
		});

		const persistence = createDrizzleHarnessPersistence(database).persistence;
		const host = new TanStackConversationHost({
			extensions: [
				createPluginToolsExtension(
					() => liveTools,
					async () => ({ ok: true, result: { content: [{ text: "ok", type: "text" }] } }),
				),
			],
			persistence,
			resolveToolDescription: (tool) => service.resolveDescription(tool),
		});

		try {
			await service.start();
			const conversationId = await host.createConversation();
			const beforeInspect = await host.inspectConversationContext(conversationId);
			const beforeTool = beforeInspect?.tools.find((entry) => entry.name === "mcp_docs_search");
			expect(beforeTool?.description).toBe(longDescription);

			const initialState = await service.getState();
			expect(initialState.tools).toHaveLength(2);
			const mcpEntry = initialState.tools.find((entry) => entry.name === "mcp.docs.search");
			const pluginEntry = initialState.tools.find((entry) => entry.name === "sticker-meme.send");
			expect(mcpEntry?.sourceKind).toBe("mcp");
			expect(mcpEntry?.sourceLabel).toBe("Docs Server");
			expect(mcpEntry?.inScope).toBe(true);
			expect(mcpEntry?.needsCompression).toBe(true);
			expect(pluginEntry?.sourceKind).toBe("plugin");
			expect(pluginEntry?.inScope).toBe(false);

			nowMs += 1_000;
			const compressedText = "Search the Docs Server knowledge base by query.";
			const savedState = await service.saveOverride({
				compressedDescription: compressedText,
				toolName: "mcp.docs.search",
			});
			const updatedMcp = savedState.tools.find((entry) => entry.name === "mcp.docs.search");
			expect(updatedMcp?.status).toBe("compressed");
			expect(updatedMcp?.savedTokens).toBeGreaterThan(0);

			// Runtime host & context inspection reflect compressed description immediately.
			const afterInspect = await host.inspectConversationContext(conversationId);
			const afterTool = afterInspect?.tools.find((entry) => entry.name === "mcp_docs_search");
			expect(afterTool?.description).toBe(compressedText);
			expect(afterTool!.tokens).toBeLessThan(beforeTool!.tokens);

			// Toggling override off restores original description without deleting override.
			const toggledOff = await service.toggleOverride("mcp.docs.search", false);
			expect(toggledOff.tools.find((entry) => entry.name === "mcp.docs.search")?.status).toBe(
				"disabled",
			);
			const disabledInspect = await host.inspectConversationContext(conversationId);
			expect(
				disabledInspect?.tools.find((entry) => entry.name === "mcp_docs_search")?.description,
			).toBe(longDescription);

			await service.toggleOverride("mcp.docs.search", true);
			// Upstream description updates -> checkForUpdates marks tool stale.
			liveTools[0] = makeMcpTool(
				"mcp.docs.search",
				`${longDescription} Added support for semantic filters.`,
				false,
			);
			const alerts: unknown[] = [];
			hooks.on("tool.compression.alert", (payload) => {
				alerts.push(payload);
			});
			const checked = await service.checkForUpdates({ reason: "test_drift" });
			expect(checked.alert.staleCount).toBe(1);
			expect(checked.tools.find((entry) => entry.name === "mcp.docs.search")?.status).toBe("stale");
			expect(alerts.length).toBeGreaterThan(0);

			// Spawn workspace agent manually to compress pending tools.
			const spawnResult = await service.spawnCompressionWorkspace({ onlyPending: true });
			expect(spawnResult.sessionId).toBe("ws-session-1");
			expect(spawnResult.targetTools).toEqual(["mcp.docs.search"]);
			expect(spawned).toHaveLength(1);
			expect(spawned[0]?.goal).toContain("mcp.docs.search");
			expect(spawned[0]?.workspaceKind).toBe("maintenance");

			// Reset override removes compressed text cleanly.
			const reset = await service.resetOverride("mcp.docs.search");
			expect(reset.tools.find((entry) => entry.name === "mcp.docs.search")?.status).toBe(
				"uncompressed",
			);
		} finally {
			service.stop();
			await host.close();
			database.$client.close();
		}
	});

	test("tools.changed hook auto-compresses when configured and supports scheduled checks", async () => {
		const { database } = await createTempDb();
		const logger = createLogger({ level: "error", target: "test" });
		const hooks = new HookBus(logger);
		const longDescription = "Long third-party MCP description ".repeat(12);
		const liveTools: PluginTool[] = [makeMcpTool("mcp.srv.lookup", longDescription)];
		const pluginHost = {
			toolCatalog: () =>
				liveTools.map((tool) => ({
					modelName: tool.name.replace(/\./gu, "_"),
					pluginId: "mcp",
					pluginName: "mcp",
					tool,
				})),
		};

		let nowMs = 1_700_000_000_000;
		const spawnedRuns: { requestedBy?: string; goal?: string; workspaceKind?: string }[] = [];
		const sentTurns: string[] = [];
		const service = new ToolCompressionService({
			database: () => database,
			hookDebounceMs: 10,
			hooks,
			listMcpServers: () => [{ id: "srv", name: "Srv" }],
			logger,
			now: () => nowMs,
			pluginHost,
			tickIntervalMs: 1_000,
			workspace: () => ({
				create: async (input) => {
					spawnedRuns.push({
						...(input.goal === undefined ? {} : { goal: input.goal }),
						...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
						...(input.workspaceKind === undefined ? {} : { workspaceKind: input.workspaceKind }),
					});
					return {
						chatId: "chat-auto",
						sessionId: `ws-auto-${spawnedRuns.length}`,
						taskId: `task-auto-${spawnedRuns.length}`,
						workspaceKind: "maintenance",
					};
				},
				sendToWorkspace: async (input) => {
					sentTurns.push(input.sessionId);
					return {
						deliveryMode: input.deliveryMode,
						messageId: "msg-auto",
						sessionId: input.sessionId,
					};
				},
			}),
		});

		try {
			await service.start();
			await service.saveOverride({
				compressedDescription: "Lookup item.",
				toolName: "mcp.srv.lookup",
			});
			await service.updateSettings({
				onToolsUpdated: "auto_compress",
				scheduleAutoCompress: true,
				scheduleEnabled: true,
				scheduleIntervalMinutes: 10,
			});

			// Mutate upstream description and emit tools.changed hook.
			liveTools[0] = makeMcpTool("mcp.srv.lookup", `${longDescription} v2`);
			await hooks.emit("tools.changed", { pluginId: "mcp", reason: "mcp_tools_synced" });
			await new Promise((resolve) => setTimeout(resolve, 60));

			expect(spawnedRuns.length).toBe(1);
			expect(spawnedRuns[0]?.requestedBy).toBe("hook:tools-changed");
			expect(spawnedRuns[0]?.workspaceKind).toBe("maintenance");
			expect(sentTurns).toEqual(["ws-auto-1"]);

			// Workspace agent tool writes compressed description back into DB.
			const wsTools = createWorkspaceToolCompressionTools(service);
			const saveTool = wsTools.find((entry) => entry.name === "tool_compression_save");
			expect(saveTool).toBeDefined();
			await saveTool!.execute!({
				compressedDescription: "Lookup item v2.",
				toolName: "mcp.srv.lookup",
			});
			const afterSave = await service.getState();
			const entry = afterSave.tools.find((item) => item.name === "mcp.srv.lookup");
			expect(entry?.status).toBe("compressed");
			expect(entry?.compressedBy).toBe("workspace_agent");

			// Scheduled check: before due time it skips; once interval elapses, it checks and spawns when pending.
			expect(await service.runDueSchedule()).toBe(false);
			liveTools[0] = makeMcpTool("mcp.srv.lookup", `${longDescription} v3`);
			nowMs += 11 * 60_000;
			expect(await service.runDueSchedule()).toBe(true);
			expect(spawnedRuns.length).toBe(2);
			expect(spawnedRuns[1]?.requestedBy).toBe("schedule:tool-compression");
			expect(spawnedRuns[1]?.workspaceKind).toBe("maintenance");
		} finally {
			service.stop();
			database.$client.close();
		}
	});

	test("workspace tools advertise their schema and receive the model's arguments", async () => {
		const { database } = await createTempDb();
		const logger = createLogger({ level: "error", target: "test" });
		const liveTools = [
			makeMcpTool("mcp.srv.lookup", "Long third-party MCP description ".repeat(12)),
		];
		const service = new ToolCompressionService({
			database: () => database,
			hooks: new HookBus(logger),
			listMcpServers: () => [{ id: "srv", name: "Srv" }],
			logger,
			pluginHost: {
				toolCatalog: () =>
					liveTools.map((tool) => ({
						modelName: tool.name.replace(/\./gu, "_"),
						pluginId: "mcp",
						pluginName: "mcp",
						tool,
					})),
			},
			workspace: () => undefined,
		});
		const toolName = "mcp.srv.lookup";
		const required: Record<string, unknown> = {};
		const results: string[] = [];
		const model = fakeText();
		model.setResponses([
			({ request }) => {
				for (const tool of request.tools ?? []) {
					required[tool.name] = (tool.inputSchema as { required?: string[] }).required;
				}
				return { toolCalls: [{ input: { toolName }, name: "tool_compression_get" }] };
			},
			{
				toolCalls: [
					{
						input: { compressedDescription: "Lookup item.", toolName },
						name: "tool_compression_save",
					},
				],
			},
			({ request }) => {
				for (const message of request.messages) {
					if (message.role === "tool") results.push(String(message.content));
				}
				return { toolCalls: [{ input: { toolName }, name: "tool_compression_reset" }] };
			},
			{ text: "done" },
		]);

		try {
			await service.start();
			await chat({
				adapter: model,
				messages: [{ content: "Compress the synthetic tool.", role: "user" }],
				stream: false,
				threadId: "synthetic-compression-thread",
				tools: createWorkspaceToolCompressionTools(service),
			});

			expect(required.tool_compression_get).toEqual(["toolName"]);
			expect(required.tool_compression_save).toEqual(["compressedDescription", "toolName"]);
			expect(required.tool_compression_reset).toEqual(["toolName"]);
			expect(JSON.parse(results[0] ?? "")).toMatchObject({ name: toolName });
			expect(JSON.parse(results[1] ?? "")).toMatchObject({
				saved: { compressedDescription: "Lookup item.", name: toolName },
			});
			const entry = (await service.getState()).tools.find((item) => item.name === toolName);
			expect(entry?.status).toBe("uncompressed");
		} finally {
			service.stop();
			database.$client.close();
		}
	});

	test("admin tool authorization fails closed outside admin surfaces and admin RPC works", async () => {
		expect(
			authorizeToolCompressionToolCall({
				caller: { chatKind: "private", isAdmin: false, senderPlatformId: "u1" },
				toolName: "tool_compression_spawn",
			}).allowed,
		).toBe(false);
		expect(
			authorizeToolCompressionToolCall({
				caller: { chatKind: "workspace", isAdmin: false },
				toolName: "tool_compression_spawn",
			}).allowed,
		).toBe(false);
		expect(
			authorizeToolCompressionToolCall({
				caller: { chatKind: "webui" },
				toolName: "tool_compression_spawn",
			}).allowed,
		).toBe(true);

		const ext = createToolCompressionToolsExtension({
			logger: createLogger({ level: "error", target: "test" }),
			service: {
				checkForUpdates: async () => {
					throw new Error("unused");
				},
				getState: async () => {
					throw new Error("unused");
				},
				resetOverride: async () => {
					throw new Error("unused");
				},
				saveOverride: async () => {
					throw new Error("unused");
				},
				spawnCompressionWorkspace: async () => {
					throw new Error("unused");
				},
			},
		});
		expect(ext.tools).toHaveLength(5);

		// End-to-end admin RPC verification via createApp
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-tool-rpc-"));
		directories.push(directory);
		const { app, lifecycle } = createApp({
			TSUKAIMA_ADMIN_PASSWORD: "test-admin-password",
			TSUKAIMA_ADMIN_USERNAME: "admin",
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		});
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "admin", "test-admin-password");
			const rpc = async (procedure: string, input?: unknown) => {
				const response = await app.handle(
					new Request(`http://localhost/rpc/${procedure}`, {
						body: JSON.stringify(input === undefined ? {} : { json: input }),
						headers: { cookie, "content-type": "application/json" },
						method: "POST",
					}),
				);
				const payload = (await response.json()) as { json: unknown };
				if (response.status !== 200) {
					throw new Error(`RPC ${procedure} failed: ${response.status} ${JSON.stringify(payload)}`);
				}
				return payload.json;
			};

			const initial = (await rpc("admin/tools/list")) as {
				settings: { scope: string };
				tools: { name: string }[];
			};
			expect(initial.settings.scope).toBe("mcp");
			expect(initial.tools.length).toBeGreaterThan(0);

			const updated = (await rpc("admin/tools/updateSettings", {
				minDescriptionChars: 120,
				scope: "all",
			})) as { settings: { minDescriptionChars: number; scope: string } };
			expect(updated.settings.scope).toBe("all");
			expect(updated.settings.minDescriptionChars).toBe(120);

			const targetTool = initial.tools[0]!.name;
			const saved = (await rpc("admin/tools/saveOverride", {
				compressedDescription: "Compact description.",
				toolName: targetTool,
			})) as { tools: { compressedDescription: string | null; name: string; status: string }[] };
			expect(saved.tools.find((t) => t.name === targetTool)?.status).toBe("compressed");

			const checked = (await rpc("admin/tools/checkUpdates")) as {
				alert: { lastCheckedAt: string | null };
			};
			expect(checked.alert.lastCheckedAt).not.toBeNull();

			const reset = (await rpc("admin/tools/resetOverride", { toolName: targetTool })) as {
				tools: { name: string; status: string }[];
			};
			expect(reset.tools.find((t) => t.name === targetTool)?.status).toBe("uncompressed");
		} finally {
			await lifecycle.stop();
		}
	});
});
