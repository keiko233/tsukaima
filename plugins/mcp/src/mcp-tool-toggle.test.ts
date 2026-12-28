import { describe, expect, test } from "bun:test";
import { mcpServerSnapshotSchema, type McpServerSnapshot } from "@tsukaima/contracts";
import { createPluginContext, LocalStorageBridge, type PluginContext } from "@tsukaima/sdk";
import { mcpPlugin } from "./index.ts";
import { mcpManifest } from "./manifest.ts";

const FIXTURE = new URL("./fixtures/mcp-stdio-server.ts", import.meta.url).pathname;
const SERVER_ID = "synthetic-toggle-mcp";

function makeContext(): PluginContext {
	return createPluginContext({
		grantedPermissions: mcpManifest.permissions,
		manifest: mcpManifest,
		pluginId: "mcp",
		storage: new LocalStorageBridge(),
	});
}

function rpc(context: PluginContext, method: string, input?: unknown): Promise<unknown> {
	const shortName = method.startsWith("mcp.") ? method.slice(4) : method;
	return (
		context.rpc as unknown as {
			invoke(method: string, input?: unknown): Promise<unknown>;
		}
	).invoke(shortName, input);
}

function parseSnapshot(value: unknown): McpServerSnapshot {
	return mcpServerSnapshotSchema.parse(value);
}

describe("mcp disabledTools update regression (PL1)", () => {
	test("clears disabledTools and re-registers a tool when update sends an empty disabledTools array", async () => {
		const context = makeContext();
		await mcpPlugin.setup(context);
		try {
			await rpc(context, "mcp.create", {
				deferred: true,
				enabled: true,
				id: SERVER_ID,
				name: "Synthetic Toggle MCP",
				surface: "both",
				timeoutMs: 5_000,
				transport: { args: [FIXTURE], command: process.execPath, type: "stdio" },
			});
			const toolName = `mcp.${SERVER_ID}.picture`;
			expect(context.tools.list().map((tool) => tool.name)).toContain(toolName);

			const disabled = parseSnapshot(
				await rpc(context, "mcp.update", {
					disabledTools: ["picture"],
					id: SERVER_ID,
				}),
			);
			expect(disabled.disabledTools).toEqual(["picture"]);
			expect(context.tools.list().map((tool) => tool.name)).not.toContain(toolName);

			const reenabled = parseSnapshot(
				await rpc(context, "mcp.update", {
					disabledTools: [],
					id: SERVER_ID,
				}),
			);
			expect(reenabled.disabledTools).toEqual([]);
			expect(context.tools.list().map((tool) => tool.name)).toContain(toolName);

			// Confirm omitting disabledTools still preserves an existing list on partial updates.
			await rpc(context, "mcp.update", {
				disabledTools: ["picture"],
				id: SERVER_ID,
			});
			const partial = parseSnapshot(
				await rpc(context, "mcp.update", {
					id: SERVER_ID,
					name: "Synthetic Toggle MCP renamed",
				}),
			);
			expect(partial.disabledTools).toEqual(["picture"]);
		} finally {
			await mcpPlugin.teardown?.(context);
		}
	});
});
