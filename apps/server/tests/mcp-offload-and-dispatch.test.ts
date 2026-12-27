import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerSnapshot } from "@tsukaima/contracts";
import { createRootAuthChain, taintAuthChain, ToolPolicyGate } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { isAdminMcpCaller } from "../../../plugins/mcp/src/auth.ts";
import {
	buildMcpDirectoryForChat,
	isMcpServerInlineAllowed,
} from "../../../plugins/mcp/src/directory.ts";
import { AgentLineageStore } from "../src/services/agent-lineage-store.ts";
import {
	WorkspaceDispatchError,
	WorkspaceDispatchService,
} from "../src/services/workspace-dispatch-tool.ts";
import {
	WorkspaceMcpBridge,
	WorkspaceMcpBridgeError,
} from "../src/services/workspace-mcp-bridge.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

const SAMPLE_SERVERS: readonly McpServerSnapshot[] = [
	{
		id: "weather-http",
		name: "Weather API",
		configured: true,
		defaultSideEffect: "mutating",
		enabled: true,
		deferred: false,
		executionClass: "inline_fast",
		maxTaskDurationMs: 600_000,
		scope: "everyone",
		surface: "both",
		taskMode: "sync_only",
		timeoutMs: 10_000,
		allowedTools: [],
		disabledTools: [],
		secretKeys: [],
		state: "connected",
		transport: { type: "http", url: "https://weather.example.com/mcp" },
		tools: [{ name: "forecast", inputSchema: {} }],
	},
	{
		id: "github-http",
		name: "GitHub MCP",
		configured: true,
		defaultSideEffect: "mutating",
		enabled: true,
		deferred: true,
		executionClass: "workspace_task",
		maxTaskDurationMs: 600_000,
		scope: "everyone",
		surface: "both",
		taskMode: "sync_only",
		timeoutMs: 30_000,
		allowedTools: [],
		disabledTools: [],
		secretKeys: [],
		state: "connected",
		transport: { type: "http", url: "https://github-mcp.example.com/mcp" },
		tools: [
			{ name: "list_prs", inputSchema: {} },
			{ name: "create_issue", inputSchema: {} },
		],
	},
	{
		id: "local-playwright",
		name: "Local Playwright Stdio",
		configured: true,
		defaultSideEffect: "mutating",
		enabled: true,
		deferred: true,
		executionClass: "workspace_task",
		maxTaskDurationMs: 600_000,
		scope: "everyone",
		surface: "both",
		taskMode: "sync_only",
		timeoutMs: 60_000,
		allowedTools: [],
		disabledTools: [],
		secretKeys: [],
		state: "connected",
		transport: { type: "stdio", command: "npx", args: ["@playwright/mcp"] },
		tools: [{ name: "navigate", inputSchema: {} }],
	},
	{
		id: "internal-ops",
		name: "Internal Admin Ops",
		configured: true,
		defaultSideEffect: "mutating",
		enabled: true,
		deferred: true,
		executionClass: "workspace_task",
		maxTaskDurationMs: 600_000,
		scope: "admin",
		surface: "workspace",
		taskMode: "sync_only",
		timeoutMs: 30_000,
		allowedTools: [],
		disabledTools: [],
		secretKeys: [],
		state: "connected",
		transport: { type: "http", url: "https://ops.internal/mcp" },
		tools: [{ name: "restart_node", inputSchema: {} }],
	},
];

describe("MCP auth fix, directory filtering, WorkspaceMcpBridge, and WorkspaceDispatchService", () => {
	test("isAdminMcpCaller does NOT blindly grant admin to non-admin workspace sessions", () => {
		expect(isAdminMcpCaller({ chatKind: "workspace", isAdmin: false })).toBe(false);
		expect(isAdminMcpCaller({ chatKind: "workspace" })).toBe(false);
		expect(isAdminMcpCaller({ chatKind: "workspace", isAdmin: true })).toBe(true);
		expect(isAdminMcpCaller({ chatKind: "webui", isAdmin: false })).toBe(false);
		expect(isAdminMcpCaller({ chatKind: "webui" })).toBe(true);
	});

	test("buildMcpDirectoryForChat hides stdio/admin servers from regular users and denies all on tainted chains", () => {
		const userDir = buildMcpDirectoryForChat(SAMPLE_SERVERS, { isAdmin: false });
		expect(userDir.map((d) => d.id)).toEqual(["weather-http", "github-http"]);
		expect(isMcpServerInlineAllowed(SAMPLE_SERVERS[0]!, { isAdmin: false })).toBe(true);
		expect(isMcpServerInlineAllowed(SAMPLE_SERVERS[1]!, { isAdmin: false })).toBe(false);

		const adminDir = buildMcpDirectoryForChat(SAMPLE_SERVERS, { isAdmin: true });
		expect(adminDir.map((d) => d.id)).toEqual([
			"weather-http",
			"github-http",
			"local-playwright",
			"internal-ops",
		]);

		const taintedDir = buildMcpDirectoryForChat(SAMPLE_SERVERS, { isAdmin: true, tainted: true });
		expect(taintedDir).toEqual([]);
	});

	test("WorkspaceMcpBridge enforces scoped mounting, stdio restriction, taint denial, and media ownership", () => {
		const bridge = new WorkspaceMcpBridge(() => SAMPLE_SERVERS);

		const regularChain = createRootAuthChain({
			rootConversationId: "conv_1",
			profileId: "workspace-mcp_task",
			surface: "workspace",
			principal: { kind: "im", id: "qq:user1", isAdmin: false, chatKind: "group" },
			requestedCapabilities: ["workspace.exec", "plugin.invoke"],
			policyFlags: { workspaceDelegationEnabled: true },
		});

		const tools = bridge.buildScopedTools(regularChain, ["github-http"]);
		expect(tools.map((t) => t.qualifiedName)).toEqual([
			"mcp_github-http_list_prs",
			"mcp_github-http_create_issue",
		]);

		// Non-admin denied local stdio MCP even if scope === "everyone"
		expect(() => bridge.validateRequestedServers(regularChain, ["local-playwright"])).toThrow(
			WorkspaceMcpBridgeError,
		);
		// Non-admin denied admin-scoped MCP
		expect(() => bridge.validateRequestedServers(regularChain, ["internal-ops"])).toThrow(
			WorkspaceMcpBridgeError,
		);

		// Tainted chain denied ALL MCP servers
		const tainted = taintAuthChain(regularChain, "mixed_steer");
		expect(() => bridge.validateRequestedServers(tainted, ["github-http"])).toThrow(
			WorkspaceMcpBridgeError,
		);

		// mediaId ownership check
		expect(() =>
			bridge.assertMediaOwnership(regularChain, "conv_1", [
				{ mediaId: "m1", conversationId: "conv_other", ownerUserId: "qq:other" },
			]),
		).toThrow(WorkspaceMcpBridgeError);
	});

	test("WorkspaceDispatchService enforces policy, concurrency cap, MCP validation, and persists lineage", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-ws-dispatch-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		try {
			migrateDomainDatabase(db);
			const nowIso = new Date().toISOString();
			await db.insert(chatObjects).values([
				{
					id: "co_p",
					kind: "group",
					title: "Group",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "co_c1",
					kind: "workspace",
					title: "WS1",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "co_c2",
					kind: "workspace",
					title: "WS2",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
			]);
			await db.insert(conversations).values([
				{
					id: "sess_p",
					chatObjectId: "co_p",
					durableConversationId: "dur_p",
					kind: "group",
					title: "Group",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "sess_c1",
					chatObjectId: "co_c1",
					durableConversationId: "dur_c1",
					kind: "workspace",
					title: "WS1",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "sess_c2",
					chatObjectId: "co_c2",
					durableConversationId: "dur_c2",
					kind: "workspace",
					title: "WS2",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
			]);

			const lineageStore = new AgentLineageStore(db);
			const mcpBridge = new WorkspaceMcpBridge(() => SAMPLE_SERVERS);
			let spawnCount = 0;
			const dispatcher = new WorkspaceDispatchService({
				gate: new ToolPolicyGate(),
				lineageStore,
				mcpBridge,
				maxConcurrentPerParent: 1,
				createWorkspaceSession: async () => {
					spawnCount += 1;
					return { childSessionId: `sess_c${spawnCount}`, runId: `run_${spawnCount}` };
				},
			});

			const userChatChain = createRootAuthChain({
				rootConversationId: "dur_p",
				agentId: "agent_chat_p",
				profileId: "chat",
				surface: "chat",
				principal: { kind: "im", id: "qq:user1", isAdmin: false, chatKind: "group" },
				requestedCapabilities: [
					"chat.reply",
					"subagent.spawn",
					"workspace.read",
					"workspace.write",
					"workspace.exec",
					"plugin.invoke",
				],
				policyFlags: { workspaceDelegationEnabled: true, sandboxWorkspaceEnabled: true },
			});

			// Non-admin cannot dispatch coding workspace
			await expect(
				dispatcher.dispatch(
					{
						parentChain: userChatChain,
						parentSessionId: "sess_p",
						policy: { workspaceDelegationEnabled: true, sandboxWorkspaceEnabled: true },
					},
					{ kind: "coding", task: "edit repo" },
				),
			).rejects.toThrow(WorkspaceDispatchError);

			// Non-admin CAN dispatch mcp_task with everyone+HTTP MCP server
			const dispatched = await dispatcher.dispatch(
				{
					parentChain: userChatChain,
					parentSessionId: "sess_p",
					policy: { workspaceDelegationEnabled: true, sandboxWorkspaceEnabled: true },
				},
				{ kind: "mcp_task", task: "Summarize open PRs", mcpServers: ["github-http"] },
			);

			expect(dispatched.mountedMcpServers).toEqual(["github-http"]);
			expect(dispatched.childChain.principal.isAdmin).toBe(false);
			expect(dispatched.link.workspaceKind).toBe("mcp_task");
			expect(dispatched.link.parentAgentId).toBe("agent_chat_p");

			// Second dispatch hits maxConcurrentPerParent = 1
			await expect(
				dispatcher.dispatch(
					{
						parentChain: userChatChain,
						parentSessionId: "sess_p",
						policy: { workspaceDelegationEnabled: true, sandboxWorkspaceEnabled: true },
					},
					{ kind: "compute", task: "run script" },
				),
			).rejects.toThrow(WorkspaceDispatchError);
		} finally {
			db.$client.close();
		}
	});
});
