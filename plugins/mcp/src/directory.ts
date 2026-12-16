import type { McpExecutionClass, McpScope, McpServerSnapshot } from "@tsukaima/contracts";

export interface McpDirectoryEntry {
	readonly id: string;
	readonly name: string;
	readonly executionClass: McpExecutionClass;
	readonly scope: McpScope;
	readonly transportType: "stdio" | "http";
	readonly state: McpServerSnapshot["state"];
	readonly toolCount: number;
	readonly sampleTools: readonly string[];
}

export interface McpDirectoryFilterContext {
	readonly isAdmin: boolean;
	readonly tainted?: boolean | undefined;
}

/**
 * Returns true if the given MCP server is accessible to the caller principal.
 * Fail-closed rules:
 * - Tainted chains are denied ALL MCP servers (`plugin.invoke` is not taint-safe).
 * - Non-admin principals may only access `scope === "everyone"` AND non-`stdio` (remote HTTP) servers.
 */
export function isMcpServerAccessibleToPrincipal(
	server: Pick<McpServerSnapshot, "enabled" | "scope" | "transport">,
	ctx: McpDirectoryFilterContext,
): boolean {
	if (ctx.tainted === true) return false;
	if (!server.enabled) return false;
	if (ctx.isAdmin) return true;
	return server.scope === "everyone" && server.transport.type !== "stdio";
}

/**
 * Returns true if an MCP server's tools may be mounted directly on the Chat surface.
 * Only `inline_fast` servers that pass principal access checks may run inline on Chat;
 * `workspace_task` servers are offloaded to scoped task workspaces via `workspace_dispatch`.
 */
export function isMcpServerInlineAllowed(
	server: Pick<McpServerSnapshot, "enabled" | "executionClass" | "scope" | "transport">,
	ctx: McpDirectoryFilterContext,
): boolean {
	if (!isMcpServerAccessibleToPrincipal(server, ctx)) return false;
	return (server.executionClass ?? "workspace_task") === "inline_fast";
}

/**
 * Builds a compact, prompt-lean MCP server directory for the Chat surface so Chat can
 * discover available `workspace_task` MCP servers and dispatch them via `workspace_dispatch`
 * without bloating the Chat prompt with full MCP JSON tool schemas.
 */
export function buildMcpDirectoryForChat(
	servers: readonly McpServerSnapshot[],
	ctx: McpDirectoryFilterContext,
): readonly McpDirectoryEntry[] {
	if (ctx.tainted === true) return [];
	const entries: McpDirectoryEntry[] = [];
	for (const server of servers) {
		if (!isMcpServerAccessibleToPrincipal(server, ctx)) continue;
		entries.push({
			id: server.id,
			name: server.name,
			executionClass: server.executionClass ?? "workspace_task",
			scope: server.scope,
			transportType: server.transport.type,
			state: server.state,
			toolCount: server.tools.length,
			sampleTools: server.tools.slice(0, 6).map((t) => t.name),
		});
	}
	return entries;
}
