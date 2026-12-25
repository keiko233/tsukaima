import { describe, expect, test } from "bun:test";
import { McpZeroToolRouter } from "./mcp-zero-router.ts";

describe("MCP-Zero two-stage active tool discovery router", () => {
	test("always keeps core tools pinned while routing long-tail tools in two stages", () => {
		const router = new McpZeroToolRouter();
		router.registerServer({
			description: "GitHub repository and issue operations",
			embedding: new Float32Array([1, 0, 0]),
			serverId: "srv_github",
		});
		router.registerServer({
			description: "Calendar and schedule management",
			embedding: new Float32Array([0, 1, 0]),
			serverId: "srv_calendar",
		});
		router.registerServer({
			description: "Core IM messaging",
			embedding: new Float32Array([0, 0, 1]),
			serverId: "srv_core",
		});

		router.registerTool({
			alwaysBound: true,
			description: "Send IM reply",
			embedding: new Float32Array([0, 0, 1]),
			serverId: "srv_core",
			toolName: "im.send",
		});
		router.registerTool({
			description: "Create GitHub issue",
			embedding: new Float32Array([0.95, 0.05, 0]),
			serverId: "srv_github",
			toolName: "github.create_issue",
		});
		router.registerTool({
			description: "List GitHub PRs",
			embedding: new Float32Array([0.6, 0.4, 0]),
			serverId: "srv_github",
			toolName: "github.list_prs",
		});
		router.registerTool({
			description: "Create calendar event",
			embedding: new Float32Array([0, 1, 0]),
			serverId: "srv_calendar",
			toolName: "cal.create_event",
		});

		const result = router.discover({
			capabilityEmbedding: new Float32Array([1, 0, 0]),
			serverHintEmbedding: new Float32Array([1, 0, 0]),
			topKServers: 1,
			topKTools: 1,
		});

		expect(result.matchedServerIds).toEqual(["srv_github"]);
		expect(result.pinnedCoreTools.map((t) => t.toolName)).toEqual(["im.send"]);
		expect(result.discoveredTools.map((t) => t.toolName)).toEqual(["github.create_issue"]);
		expect(result.activeTools.map((t) => t.toolName)).toEqual(["im.send", "github.create_issue"]);
	});
});
