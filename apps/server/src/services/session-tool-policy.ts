import { CONSOLIDATED_ADMIN_TOOL_NAMES } from "./admin-tools.ts";
import { CODE_RUN_TOOL_NAME } from "./code-run-tool.ts";
import { SUBAGENT_TOOL_NAMES } from "./subagent-tools.ts";
import { ADMIN_OPS_TOOL_NAMES } from "./admin-ops-tools.ts";
import { ADMIN_RUNTIME_TOOL_NAMES } from "./admin-runtime-tools.ts";
import { ADMIN_SETTINGS_TOOL_NAMES } from "./admin-settings-tools.ts";
import { CHAT_SELF_TUNE_TOOL_NAMES } from "./chat-self-tune-tools.ts";
import { CODING_AGENT_TOOL_NAMES } from "./coding-agent-tools.ts";
import { DATA_HYGIENE_ADMIN_TOOL_NAMES } from "./data-hygiene-tools.ts";
import { GOAL_TOOL_NAMES } from "./goals/goal-tools.ts";
import { PROMPT_TOOL_NAMES } from "./prompt-tools.ts";
import { SCHEDULE_TOOL_NAMES } from "./schedule-tools.ts";
import { TOOL_COMPRESSION_ADMIN_TOOL_NAMES } from "./tool-compression-tools.ts";
import {
	IM_WORKSPACE_DELEGATION_TOOL_NAMES,
	SANDBOX_WORKSPACE_TOOL_NAMES,
	WORKSPACE_CODING_TOOL_NAMES,
	WORKSPACE_TOOL_NAMES,
} from "./workspace-tools.ts";

/** Pi-native coding tools. They are not durable host tools, but the maintenance & goal policies name them explicitly. */
const NATIVE_CODING_TOOL_NAMES = ["read", "bash", "edit", "write"] as const;

export interface ComputeOmittedSessionToolsInput {
	/** Whether prompt-mutation tools are available at all (`prompts.agentAccess()`). */
	readonly agentAccess: boolean;
	readonly capabilities: readonly string[];
	/** `host.modelToolNamesNotForSurface("chat")`. */
	readonly chatSurfaceOmitted: readonly string[];
	readonly codingSurfaceOmitted: readonly string[];
	readonly goalSurfaceOmitted?: readonly string[];
	readonly kind: string | undefined;
	readonly proactiveTools: readonly string[];
	/** True when the conversation kind could not be read; forces fail-closed omissions. */
	readonly readFailed?: boolean;
	readonly sandboxWorkspaceEnabled?: boolean;
	readonly workspaceDelegationEnabled: boolean;
}

/**
 * Single pure source of truth for a session's omitted model tools.
 *
 * Both `lifecycle.applySessionToolPolicy` (which writes the durable filter) and the WebUI
 * Context Inspector (which previews it) call this helper, so they can never drift. The same
 * fail-closed rules apply: unknown kinds and transient read failures lose host session tools.
 */
export function computeOmittedSessionTools(
	input: ComputeOmittedSessionToolsInput,
): readonly string[] {
	const readFailed = input.readFailed === true;
	const removed = new Set<string>();
	const isGoal = !readFailed && input.kind === "goal";
	const surface = input.kind === "workspace" ? "coding" : isGoal ? "goal" : "chat";
	const surfaceOmitted =
		surface === "coding"
			? input.codingSurfaceOmitted
			: surface === "goal"
				? (input.goalSurfaceOmitted ?? input.chatSurfaceOmitted)
				: input.chatSurfaceOmitted;
	for (const name of surfaceOmitted) removed.add(name);
	const codingAllowed =
		!readFailed && input.kind === "workspace" && input.capabilities.includes("coding");
	if (!codingAllowed) {
		for (const name of CODING_AGENT_TOOL_NAMES) removed.add(name);
		for (const name of WORKSPACE_CODING_TOOL_NAMES) removed.add(name);
	}
	const isImChat = input.kind === "private" || input.kind === "group";
	const isSandboxWorkspace =
		!readFailed && input.kind === "workspace" && input.capabilities.includes("sandbox");
	const isMaintenanceWorkspace =
		!readFailed && input.kind === "workspace" && input.capabilities.includes("maintenance");
	const sandboxAllowed =
		!readFailed &&
		input.sandboxWorkspaceEnabled === true &&
		(input.kind === "webui" || input.kind === "private" || input.kind === "group");

	// Goal sessions are an isolated execution surface: no coding, workspace, proposal, admin-ops,
	// prompt-mutation, or schedule tools; retain device/domain observation & action tools.
	if (isGoal) {
		for (const name of [
			...NATIVE_CODING_TOOL_NAMES,
			...CODING_AGENT_TOOL_NAMES,
			...WORKSPACE_TOOL_NAMES,
			...SANDBOX_WORKSPACE_TOOL_NAMES,
			...ADMIN_OPS_TOOL_NAMES,
			...ADMIN_SETTINGS_TOOL_NAMES,
			...ADMIN_RUNTIME_TOOL_NAMES,
			...TOOL_COMPRESSION_ADMIN_TOOL_NAMES,
			...DATA_HYGIENE_ADMIN_TOOL_NAMES,
			...CHAT_SELF_TUNE_TOOL_NAMES,
			...PROMPT_TOOL_NAMES,
			...SCHEDULE_TOOL_NAMES,
			...input.proactiveTools,
			...GOAL_TOOL_NAMES,
			...CONSOLIDATED_ADMIN_TOOL_NAMES,
			...SUBAGENT_TOOL_NAMES,
			CODE_RUN_TOOL_NAME,
		]) {
			removed.add(name);
		}
		return [...removed];
	}

	const adminOpsVisible =
		!readFailed &&
		(input.kind === "webui" || (input.kind === "workspace" && codingAllowed) || isImChat);
	if (!adminOpsVisible) {
		for (const name of ADMIN_OPS_TOOL_NAMES) removed.add(name);
		for (const name of ADMIN_SETTINGS_TOOL_NAMES) removed.add(name);
		for (const name of ADMIN_RUNTIME_TOOL_NAMES) removed.add(name);
		for (const name of TOOL_COMPRESSION_ADMIN_TOOL_NAMES) removed.add(name);
		for (const name of CONSOLIDATED_ADMIN_TOOL_NAMES) removed.add(name);
	}
	const dataHygieneVisible =
		!readFailed && (input.kind === "webui" || (input.kind === "workspace" && codingAllowed));
	if (!dataHygieneVisible) {
		for (const name of DATA_HYGIENE_ADMIN_TOOL_NAMES) removed.add(name);
	}
	const chatSelfTuneVisible = !readFailed && (input.kind === "webui" || isImChat);
	if (!chatSelfTuneVisible) {
		for (const name of CHAT_SELF_TUNE_TOOL_NAMES) removed.add(name);
	}
	if (input.kind === "webui" && !readFailed) {
		// WebUI chat retains Goal orchestration tools; coding tools were already omitted above.
	} else if (input.kind === "workspace") {
		// Coding/sandbox/maintenance workspaces must never spawn or control Goals.
		for (const name of GOAL_TOOL_NAMES) removed.add(name);
		if (isSandboxWorkspace) {
			for (const name of WORKSPACE_TOOL_NAMES) removed.add(name);
		} else if (isMaintenanceWorkspace) {
			for (const name of [
				...NATIVE_CODING_TOOL_NAMES,
				...CODING_AGENT_TOOL_NAMES,
				...WORKSPACE_TOOL_NAMES,
				...SANDBOX_WORKSPACE_TOOL_NAMES,
				...DATA_HYGIENE_ADMIN_TOOL_NAMES,
			]) {
				removed.add(name);
			}
		} else {
			removed.add("workspace_spawn");
		}
	} else if (isImChat && !readFailed) {
		for (const name of input.proactiveTools) removed.add(name);
		if (input.workspaceDelegationEnabled === true) {
			const delegation = new Set<string>(IM_WORKSPACE_DELEGATION_TOOL_NAMES);
			for (const name of WORKSPACE_TOOL_NAMES) {
				const isSandboxTool = (SANDBOX_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name);
				if (!delegation.has(name) && !(sandboxAllowed && isSandboxTool)) removed.add(name);
			}
		} else {
			for (const name of WORKSPACE_TOOL_NAMES) {
				if (
					!sandboxAllowed ||
					!(SANDBOX_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name)
				) {
					removed.add(name);
				}
			}
		}
	} else {
		for (const name of GOAL_TOOL_NAMES) removed.add(name);
		for (const name of WORKSPACE_TOOL_NAMES) removed.add(name);
		for (const name of SCHEDULE_TOOL_NAMES) removed.add(name);
		for (const name of input.proactiveTools) removed.add(name);
	}
	if (!sandboxAllowed) {
		for (const name of SANDBOX_WORKSPACE_TOOL_NAMES) removed.add(name);
		removed.add(CODE_RUN_TOOL_NAME);
	}
	const promptVisible =
		!readFailed &&
		input.agentAccess &&
		(input.kind === "webui" ||
			(input.kind === "workspace" && codingAllowed) ||
			input.kind === "private" ||
			input.kind === "group");
	if (!promptVisible) {
		for (const name of PROMPT_TOOL_NAMES) removed.add(name);
	}
	return [...removed];
}
