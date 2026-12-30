import type { GoalRecord } from "@tsukaima/contracts";
import { parseAuthChainSnapshot, type TanStackConversationHost } from "@tsukaima/core";
import type { PluginHost } from "../services/plugin-host.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

export const GOAL_DEVICE_SHELL_DENIED_TOOLS = ["device_exec", "device-control.exec"] as const;
const DEVICE_CONTROL_TOOL_NAME = /^(?:device-control\.|device_)/u;

export interface GoalAuthChainShellPolicy {
	readonly allowDeviceShell: boolean;
	readonly denyDeviceShell: boolean;
}

export function isGoalDeviceShellTool(toolName: string | undefined): boolean {
	return toolName === "device_exec" || toolName === "device-control.exec";
}

export function isDeviceControlTool(toolName: string | undefined): boolean {
	return toolName !== undefined && DEVICE_CONTROL_TOOL_NAME.test(toolName);
}

/**
 * Lists plugin tool names that belong to device-control so MCP-first and pipeline Goals can
 * omit them cleanly unless `device.control` is explicitly granted.
 */
export function collectGoalDeviceControlToolNames(pluginHost: PluginHost): readonly string[] {
	const names = new Set<string>();
	for (const tool of pluginHost.tools()) {
		if (!isDeviceControlTool(tool.name)) continue;
		names.add(tool.name);
		if (tool.name.startsWith("device-control.")) {
			names.add(`device_${tool.name.slice("device-control.".length)}`);
		}
	}
	return [...names];
}

/**
 * Lists MCP plugin tool names eligible for eager discovery in `adapterKind: "mcp"` Goals.
 * Surface filtering and admin scope checks remain enforced by the tool bridge and MCP plugin.
 */
export function collectGoalMcpToolNames(pluginHost: PluginHost): readonly string[] {
	const names = new Set<string>();
	for (const tool of pluginHost.tools()) {
		if (tool.source?.kind === "mcp" || tool.name.startsWith("mcp.")) {
			names.add(tool.name);
		}
	}
	return [...names];
}

/**
 * Reads the persisted Goal AuthChainSnapshot for shell access. Legacy rows without a snapshot
 * keep their existing behavior; a non-empty malformed snapshot fails closed.
 */
export function inspectGoalAuthChainShell(
	authChainSnapshotJson: GoalRecord["authChainSnapshotJson"],
): GoalAuthChainShellPolicy {
	if (
		authChainSnapshotJson === null ||
		authChainSnapshotJson === undefined ||
		authChainSnapshotJson.trim().length === 0
	) {
		return { allowDeviceShell: true, denyDeviceShell: false };
	}
	const snapshot = parseAuthChainSnapshot(authChainSnapshotJson);
	if (snapshot === undefined) {
		return { allowDeviceShell: false, denyDeviceShell: true };
	}
	const denied = new Set([...snapshot.deniedCapabilities, ...snapshot.deniedTools]);
	const denyDeviceShell =
		denied.has("device.shell") || denied.has("device_exec") || denied.has("device-control.exec");
	return { allowDeviceShell: !denyDeviceShell, denyDeviceShell };
}

/**
 * Freezes the Goal owner principal and applies its session tool policy.
 * - Shell-denied Goals strip `device_exec` / `device-control.exec`.
 * - `mcp` and `pipeline` Goals omit all device-control tools unless `device.control` is allowed.
 * - `mcp` Goals eagerly promote permitted MCP tools out of deferred discovery.
 */
export function createGoalSessionAuthHandler(deps: {
	readonly conversationHost?: (() => TanStackConversationHost | undefined) | undefined;
	readonly pluginHost?: (() => PluginHost) | undefined;
	readonly turnAuth: TurnAuthTracker;
}): (goal: GoalRecord) => Promise<void> {
	return async (goal) => {
		const shellPolicy = inspectGoalAuthChainShell(goal.authChainSnapshotJson);
		const isMcpOrPipeline = goal.adapterKind === "mcp" || goal.adapterKind === "pipeline";
		const omitDeviceControl =
			isMcpOrPipeline && !goal.allowedCapabilities.includes("device.control");
		deps.turnAuth.registerGoalPrincipal(goal.durableConversationId, {
			allowDeviceShell: omitDeviceControl ? false : shellPolicy.allowDeviceShell,
			isAdmin: goal.ownerIsAdmin,
			senderId: goal.ownerPlatformId ?? goal.ownerUserId,
		});
		const extraRemoved = new Set<string>();
		if (shellPolicy.denyDeviceShell || omitDeviceControl) {
			for (const name of GOAL_DEVICE_SHELL_DENIED_TOOLS) extraRemoved.add(name);
		}
		const pluginHost = deps.pluginHost?.();
		if (omitDeviceControl && pluginHost !== undefined) {
			for (const name of collectGoalDeviceControlToolNames(pluginHost)) extraRemoved.add(name);
		}
		await deps.turnAuth.applySessionToolPolicy(goal.durableConversationId, {
			capabilities: goal.allowedCapabilities,
			...(extraRemoved.size > 0 ? { extraRemovedTools: [...extraRemoved] } : {}),
		});
		if (goal.adapterKind === "mcp" && pluginHost !== undefined) {
			const host = deps.conversationHost?.();
			const mcpNames = collectGoalMcpToolNames(pluginHost);
			if (host !== undefined && mcpNames.length > 0) {
				await host.discoverTools(goal.durableConversationId, mcpNames);
			}
		}
	};
}
