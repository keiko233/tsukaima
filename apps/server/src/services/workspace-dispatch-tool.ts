import { randomUUID } from "node:crypto";
import type { AgentLinkRecord, WorkspaceKind } from "@tsukaima/contracts";
import {
	currentAgentId,
	deriveChildAuthChain,
	serializeAuthChainJson,
	type AgentCapability,
	type AuthChain,
	type ToolPolicyGate,
} from "@tsukaima/core";
import type { AgentLineageStore } from "./agent-lineage-store.ts";
import type { WorkspaceMcpBridge } from "./workspace-mcp-bridge.ts";

export const WORKSPACE_DISPATCH_TOOL_NAME = "workspace_dispatch";
export const DEFAULT_MAX_CONCURRENT_WORKSPACES = 3;

export class WorkspaceDispatchError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "WorkspaceDispatchError";
		this.code = code;
	}
}

export interface WorkspaceDispatchPolicyFlags {
	readonly workspaceDelegationEnabled: boolean;
	readonly sandboxWorkspaceEnabled: boolean;
}

export interface WorkspaceDispatchRequest {
	readonly kind: Extract<WorkspaceKind, "coding" | "mcp_task" | "compute" | "maintenance">;
	readonly task: string;
	readonly title?: string | undefined;
	readonly mcpServers?: readonly string[] | undefined;
	readonly traceId?: string | undefined;
}

export interface WorkspaceDispatchContext {
	readonly parentChain: AuthChain;
	readonly parentSessionId: string;
	readonly policy: WorkspaceDispatchPolicyFlags;
}

export interface SpawnedWorkspaceSession {
	readonly childSessionId: string;
	readonly runId: string;
}

export interface WorkspaceDispatchServiceDeps {
	readonly gate: ToolPolicyGate;
	readonly lineageStore: AgentLineageStore;
	readonly mcpBridge: WorkspaceMcpBridge;
	readonly maxConcurrentPerParent?: number | undefined;
	readonly createWorkspaceSession: (input: {
		readonly agentId: string;
		readonly traceId: string;
		readonly childChain: AuthChain;
		readonly parentSessionId: string;
		readonly kind: WorkspaceDispatchRequest["kind"];
		readonly task: string;
		readonly title: string;
		readonly mcpServers: readonly string[];
	}) => Promise<SpawnedWorkspaceSession>;
}

/**
 * Unified Chat-surface `workspace_dispatch` service that offloads heavy MCP, compute, coding,
 * or maintenance tasks into isolated task workspaces with explicit durable ID lineage and
 * monotonically attenuated `AuthChain` snapshots.
 */
export class WorkspaceDispatchService {
	private readonly deps: WorkspaceDispatchServiceDeps;

	constructor(deps: WorkspaceDispatchServiceDeps) {
		this.deps = deps;
	}

	async dispatch(
		ctx: WorkspaceDispatchContext,
		request: WorkspaceDispatchRequest,
	): Promise<{
		readonly link: AgentLinkRecord;
		readonly childChain: AuthChain;
		readonly mountedMcpServers: readonly string[];
	}> {
		const { parentChain, parentSessionId, policy } = ctx;
		const isAdmin = parentChain.principal.isAdmin && !parentChain.tainted;

		if (parentChain.surface !== "chat") {
			throw new WorkspaceDispatchError(
				"surface_isolated",
				`workspace_dispatch is only allowed on "chat" surface (got "${parentChain.surface}")`,
			);
		}

		// Policy checks for non-admin principals
		if (!isAdmin) {
			if (request.kind === "coding" || request.kind === "maintenance") {
				throw new WorkspaceDispatchError(
					"admin_required",
					`Workspace kind "${request.kind}" requires an untainted admin principal`,
				);
			}
			if (!policy.workspaceDelegationEnabled) {
				throw new WorkspaceDispatchError(
					"workspace_delegation_disabled",
					"Workspace delegation is disabled for this conversation",
				);
			}
			if (request.kind === "compute" && !policy.sandboxWorkspaceEnabled) {
				throw new WorkspaceDispatchError(
					"sandbox_disabled",
					"Sandbox compute workspace is disabled for this conversation",
				);
			}
		}

		const gateDecision = await this.deps.gate.evaluate({
			chain: parentChain,
			toolName: WORKSPACE_DISPATCH_TOOL_NAME,
			action: request.kind,
			args: { kind: request.kind, mcpServers: [...(request.mcpServers ?? [])] },
			requiredCapabilities: ["subagent.spawn", "workspace.exec"],
			requiresAdmin: request.kind === "coding" || request.kind === "maintenance",
		});
		if (!gateDecision.allowed) {
			throw new WorkspaceDispatchError(
				gateDecision.code,
				gateDecision.reason ?? `workspace_dispatch denied (${gateDecision.code})`,
			);
		}

		// Concurrency cap per parent chat session
		const maxConcurrent = this.deps.maxConcurrentPerParent ?? DEFAULT_MAX_CONCURRENT_WORKSPACES;
		const activeChildren = await this.deps.lineageStore.listActiveChildren(parentSessionId);
		const activeWorkspaces = activeChildren.filter((c) => c.surface === "workspace");
		if (activeWorkspaces.length >= maxConcurrent) {
			throw new WorkspaceDispatchError(
				"concurrency_limit_reached",
				`Maximum concurrent workspaces (${maxConcurrent}) already active for this chat`,
			);
		}

		const agentId = `agent_ws_${randomUUID().slice(0, 12)}`;
		const traceId = request.traceId ?? `trace_${randomUUID().slice(0, 12)}`;
		const parentAgentId = currentAgentId(parentChain) ?? `agent_chat_${parentSessionId}`;

		const requestedCapabilities: AgentCapability[] = [
			"workspace.read",
			"workspace.write",
			"workspace.exec",
			"memory.read",
			...(request.kind === "mcp_task" ? (["plugin.invoke"] as const) : []),
			...(isAdmin ? (["admin.host", "admin.config", "admin.runtime", "admin.mcp"] as const) : []),
		];

		const childChain = deriveChildAuthChain(parentChain, {
			agentId,
			profileId: `workspace-${request.kind}`,
			surface: "workspace",
			requestedCapabilities,
			retainAdmin: isAdmin,
		});

		const requestedMcpServers = request.mcpServers ?? [];
		const mountedServers =
			request.kind === "mcp_task" && requestedMcpServers.length > 0
				? this.deps.mcpBridge.validateRequestedServers(childChain, requestedMcpServers)
				: [];
		const mountedIds = mountedServers.map((s) => s.id);

		const title = request.title?.trim() || `${request.kind}: ${request.task.slice(0, 48)}`;
		const spawned = await this.deps.createWorkspaceSession({
			agentId,
			traceId,
			childChain,
			parentSessionId,
			kind: request.kind,
			task: request.task,
			title,
			mcpServers: mountedIds,
		});

		const link = await this.deps.lineageStore.createLink({
			agentId,
			traceId,
			chainId: childChain.chainId,
			parentAgentId,
			parentSessionId,
			childSessionId: spawned.childSessionId,
			surface: "workspace",
			workspaceKind: request.kind,
			runId: spawned.runId,
			status: "active",
			authChainSnapshotJson: serializeAuthChainJson(childChain),
		});

		return {
			link,
			childChain,
			mountedMcpServers: mountedIds,
		};
	}
}
