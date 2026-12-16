import type { McpServerSnapshot, McpToolInfo } from "@tsukaima/contracts";
import type { AuthChain } from "@tsukaima/core";

export class WorkspaceMcpBridgeError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "WorkspaceMcpBridgeError";
		this.code = code;
	}
}

export interface ScopedWorkspaceMcpTool {
	readonly serverId: string;
	readonly serverName: string;
	readonly qualifiedName: string;
	readonly tool: McpToolInfo;
}

export interface MediaOwnershipRecord {
	readonly mediaId: string;
	readonly conversationId: string;
	readonly ownerUserId?: string | null | undefined;
}

/**
 * Scoped MCP bridge for `mcp_task` workspaces.
 * Guarantees:
 * - Tainted chains are denied ALL MCP mounts.
 * - Non-admin chains may only mount `scope: "everyone"` + non-`stdio` (HTTP) servers.
 * - Only explicitly requested server IDs are mounted (never global MCP injection).
 * - Staged `mediaId` attachments are verified for conversation/principal ownership.
 */
export class WorkspaceMcpBridge {
	private readonly listServers: () => readonly McpServerSnapshot[];

	constructor(listServers: () => readonly McpServerSnapshot[]) {
		this.listServers = listServers;
	}

	validateRequestedServers(
		chain: AuthChain,
		requestedServerIds: readonly string[],
	): readonly McpServerSnapshot[] {
		if (chain.tainted) {
			throw new WorkspaceMcpBridgeError(
				"tainted_chain_denied",
				"Tainted AuthChain cannot mount any MCP servers",
			);
		}
		if (!chain.effectiveCapabilities.has("plugin.invoke")) {
			throw new WorkspaceMcpBridgeError(
				"missing_capability",
				'AuthChain lacks "plugin.invoke" capability required for MCP tools',
			);
		}
		const uniqueIds = [...new Set(requestedServerIds.map((id) => id.trim()).filter(Boolean))];
		const catalog = new Map(this.listServers().map((s) => [s.id, s]));
		const mounted: McpServerSnapshot[] = [];

		for (const serverId of uniqueIds) {
			const server = catalog.get(serverId);
			if (server === undefined || !server.enabled) {
				throw new WorkspaceMcpBridgeError(
					"mcp_server_unavailable",
					`MCP server "${serverId}" is not configured or disabled`,
				);
			}
			if (!chain.principal.isAdmin) {
				if (server.scope !== "everyone") {
					throw new WorkspaceMcpBridgeError(
						"mcp_admin_required",
						`MCP server "${serverId}" requires an admin principal`,
					);
				}
				if (server.transport.type === "stdio") {
					throw new WorkspaceMcpBridgeError(
						"mcp_stdio_admin_only",
						`Local stdio MCP server "${serverId}" is restricted to admin principals`,
					);
				}
			}
			mounted.push(server);
		}

		return mounted;
	}

	buildScopedTools(
		chain: AuthChain,
		requestedServerIds: readonly string[],
	): readonly ScopedWorkspaceMcpTool[] {
		const servers = this.validateRequestedServers(chain, requestedServerIds);
		const tools: ScopedWorkspaceMcpTool[] = [];
		for (const server of servers) {
			for (const tool of server.tools) {
				tools.push({
					serverId: server.id,
					serverName: server.name,
					qualifiedName: `mcp_${server.id}_${tool.name}`,
					tool,
				});
			}
		}
		return tools;
	}

	assertMediaOwnership(
		chain: AuthChain,
		parentConversationId: string,
		records: readonly MediaOwnershipRecord[],
	): void {
		for (const record of records) {
			if (record.conversationId !== parentConversationId && !chain.principal.isAdmin) {
				throw new WorkspaceMcpBridgeError(
					"media_ownership_denied",
					`Media "${record.mediaId}" does not belong to conversation "${parentConversationId}"`,
				);
			}
			if (
				!chain.principal.isAdmin &&
				record.ownerUserId !== undefined &&
				record.ownerUserId !== null &&
				chain.principal.id !== null &&
				record.ownerUserId !== chain.principal.id
			) {
				throw new WorkspaceMcpBridgeError(
					"media_ownership_denied",
					`Media "${record.mediaId}" belongs to a different user`,
				);
			}
		}
	}
}
