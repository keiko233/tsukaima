import {
	assertSurfaceToolIsolation,
	RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES,
	RESERVED_CHAT_ONLY_TOOL_NAMES,
	RESERVED_CODING_TOOL_NAMES,
	RESERVED_EXEC_TOOL_NAMES,
	RESERVED_GOAL_ONLY_TOOL_NAMES,
	RESERVED_REALTIME_ONLY_TOOL_NAMES,
	type TsukaimaToolRegistration,
} from "@tsukaima/core";
import type { AgentLinkSurface } from "@tsukaima/contracts";

/**
 * Unified semantic tool names owned by the refactored workflow surfaces.
 * Plugin shorthands and MCP bridges must never shadow these names.
 */
export const UNIFIED_RESERVED_TOOL_NAMES: readonly string[] = [
	"exec",
	"fs_read",
	"fs_write",
	"fs_edit",
	"fs_list",
	"config",
	"runtime_control",
	"mcp_manage",
	"workspace_dispatch",
	"agent_steer",
	"agent_status",
	"agent_stop",
	"parent_steer",
];

export const CHAT_SURFACE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
	...RESERVED_CODING_TOOL_NAMES,
	...RESERVED_GOAL_ONLY_TOOL_NAMES,
	...RESERVED_REALTIME_ONLY_TOOL_NAMES,
	"parent_steer",
]);

export const WORKSPACE_SURFACE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
	...RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES,
	...RESERVED_CHAT_ONLY_TOOL_NAMES,
	...RESERVED_GOAL_ONLY_TOOL_NAMES,
	...RESERVED_REALTIME_ONLY_TOOL_NAMES,
]);

export const GOAL_SURFACE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
	...RESERVED_CODING_TOOL_NAMES,
	...RESERVED_CHAT_ONLY_TOOL_NAMES,
	...RESERVED_EXEC_TOOL_NAMES,
	...RESERVED_REALTIME_ONLY_TOOL_NAMES,
]);

export const MAINTENANCE_SURFACE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
	...RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES,
	...RESERVED_CHAT_ONLY_TOOL_NAMES,
	...RESERVED_GOAL_ONLY_TOOL_NAMES,
	...RESERVED_REALTIME_ONLY_TOOL_NAMES,
]);

export interface AssembleSurfaceToolsOptions {
	/**
	 * Optional explicit allowlist of extra plugin/MCP tool names permitted on this surface
	 * (e.g., `inline_fast` MCP tools on Chat or scoped task MCP tools on Workspace).
	 */
	readonly allowedExtraToolNames?: ReadonlySet<string> | undefined;
	/** Whether the active AuthChain is an untainted admin principal. */
	readonly isAdmin?: boolean | undefined;
}

const ADMIN_MANAGEMENT_TOOLS: ReadonlySet<string> = new Set([
	"config",
	"runtime_control",
	"mcp_manage",
]);

function filterBySurfacePolicy(
	surface: AgentLinkSurface,
	registrations: readonly TsukaimaToolRegistration[],
	forbidden: ReadonlySet<string>,
	allowedSurfaces: ReadonlySet<TsukaimaToolRegistration["surface"]>,
	options: AssembleSurfaceToolsOptions = {},
	constructiveAllowlist?: ReadonlySet<string>,
): TsukaimaToolRegistration[] {
	const isAdmin = options.isAdmin === true;
	const result: TsukaimaToolRegistration[] = [];

	for (const reg of registrations) {
		const name = reg.name;
		const toolName = reg.tool.name;
		if (
			constructiveAllowlist !== undefined &&
			(!constructiveAllowlist.has(name) || !constructiveAllowlist.has(toolName))
		) {
			continue;
		}
		if (forbidden.has(name) || forbidden.has(toolName)) {
			continue;
		}
		if (!isAdmin && (ADMIN_MANAGEMENT_TOOLS.has(name) || ADMIN_MANAGEMENT_TOOLS.has(toolName))) {
			continue;
		}
		const explicitlyAllowedExtra =
			constructiveAllowlist === undefined &&
			(options.allowedExtraToolNames?.has(name) === true ||
				options.allowedExtraToolNames?.has(toolName) === true);
		if (!allowedSurfaces.has(reg.surface) && !explicitlyAllowedExtra) {
			continue;
		}
		result.push(reg);
	}

	assertSurfaceToolIsolation(surface, result);
	return result;
}

/**
 * Constructive Chat surface tool assembler.
 * Keeps Chat prompt-lean: permits chat-native tools, orchestration (`workspace_dispatch`,
 * `agent_steer/status/stop`), and explicitly allowlisted `inline_fast` plugin/MCP tools.
 * Never leaks coding, workspace execution, goal-internal, or `parent_steer` tools.
 */
export function assembleChatSurfaceTools(
	registrations: readonly TsukaimaToolRegistration[],
	options: AssembleSurfaceToolsOptions = {},
): TsukaimaToolRegistration[] {
	return filterBySurfacePolicy(
		"chat",
		registrations,
		CHAT_SURFACE_FORBIDDEN_TOOLS,
		new Set(["chat", "both"]),
		options,
	);
}

/**
 * Constructive Workspace surface tool assembler.
 * Permits workspace-native tools (`exec`, `fs_*`, `parent_steer`, `todo_*`), plus scoped
 * task MCP tools and (for admin principals) `config`/`runtime_control`/`mcp_manage`.
 * Never leaks chat orchestration or goal-only tools.
 */
export function assembleWorkspaceSurfaceTools(
	registrations: readonly TsukaimaToolRegistration[],
	options: AssembleSurfaceToolsOptions = {},
): TsukaimaToolRegistration[] {
	return filterBySurfacePolicy(
		"workspace",
		registrations,
		WORKSPACE_SURFACE_FORBIDDEN_TOOLS,
		new Set(["workspace", "coding", "both"]),
		options,
	);
}

/**
 * Constructive Goal surface tool assembler.
 * Permits goal-lifecycle tools (`goal_checkpoint`, `goal_complete`, `goal_pause`, `goal_fail`),
 * `parent_steer`, and explicitly allowlisted domain/device tools.
 * Never leaks coding, raw `exec`/`fs_*`, or chat orchestration tools.
 */
export function assembleGoalSurfaceTools(
	registrations: readonly TsukaimaToolRegistration[],
	options: AssembleSurfaceToolsOptions = {},
): TsukaimaToolRegistration[] {
	return filterBySurfacePolicy(
		"goal",
		registrations,
		GOAL_SURFACE_FORBIDDEN_TOOLS,
		new Set(["goal", "both"]),
		options,
	);
}

/**
 * Constructive Maintenance surface tool assembler.
 * Permits maintenance and memory-hygiene tools; forbids chat orchestration and goal-only tools.
 */
export function assembleMaintenanceSurfaceTools(
	registrations: readonly TsukaimaToolRegistration[],
	options: AssembleSurfaceToolsOptions = {},
): TsukaimaToolRegistration[] {
	return filterBySurfacePolicy(
		"maintenance",
		registrations,
		MAINTENANCE_SURFACE_FORBIDDEN_TOOLS,
		new Set(["maintenance", "both"]),
		options,
	);
}

/**
 * Constructive Realtime Co-Pilot surface tool assembler.
 * Mounts strictly the reserved realtime tools with `surface: "realtime"` (never `"both"`).
 */
export function assembleRealtimeSurfaceTools(
	registrations: readonly TsukaimaToolRegistration[],
	options: AssembleSurfaceToolsOptions = {},
): TsukaimaToolRegistration[] {
	return filterBySurfacePolicy(
		"realtime",
		registrations,
		new Set(),
		new Set<TsukaimaToolRegistration["surface"]>(["realtime"]),
		options,
		RESERVED_REALTIME_ONLY_TOOL_NAMES,
	);
}
