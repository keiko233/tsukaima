import type { AgentProfile } from "@tsukaima/core";

export const BUILTIN_AGENT_PROFILE_IDS = [
	"chat",
	"coding",
	"goal",
	"sidechat",
	"compaction",
	"hygiene",
	"tool-compression",
] as const;

export type BuiltinAgentProfileId = (typeof BUILTIN_AGENT_PROFILE_IDS)[number];

export const CHAT_AGENT_PROFILE: AgentProfile = {
	id: "chat",
	surface: "chat",
	sessionMode: "durable",
	modelRole: "chat",
	declaredCapabilities: [
		"chat.reply",
		"memory.read",
		"memory.write",
		"code.run",
		"code.run.network",
		"goal.create",
		"goal.control",
		"device.observe",
		"device.act",
		"device.shell",
		"admin.host",
		"admin.config",
		"admin.runtime",
		"subagent.spawn",
		"plugin.invoke",
	],
	middleware: [],
	budget: {
		maxSteps: 24,
		maxDurationMs: 10 * 60_000,
		stepTimeoutMs: 120_000,
	},
	subagentPolicy: {
		maxDepth: 1,
		maxConcurrentChildren: 6,
		allowedProfiles: ["coding", "compaction", "hygiene", "tool-compression"],
		defaultContextMode: "standalone",
		notificationMode: "interactive",
	},
};

export const CODING_AGENT_PROFILE: AgentProfile = {
	id: "coding",
	surface: "coding",
	sessionMode: "durable",
	modelRole: "coding",
	declaredCapabilities: [
		"workspace.read",
		"workspace.write",
		"workspace.exec",
		"code.run",
		"memory.read",
		"subagent.spawn",
		"admin.runtime",
		"plugin.invoke",
	],
	middleware: [],
	budget: {
		maxSteps: 60,
		maxDurationMs: 20 * 60_000,
		stepTimeoutMs: 180_000,
	},
	subagentPolicy: {
		maxDepth: 1,
		maxConcurrentChildren: 3,
		allowedProfiles: ["sidechat", "compaction", "tool-compression"],
		defaultContextMode: "standalone",
		notificationMode: "interactive",
	},
};

/**
 * Goal profile runs inside GoalRunner's crash-safe checkpointed loop.
 * Strictly forbids recursive Goal creation, code_run, and subagent spawning.
 */
export const GOAL_AGENT_PROFILE: AgentProfile = {
	id: "goal",
	surface: "goal",
	sessionMode: "checkpointed",
	modelRole: "vision",
	declaredCapabilities: ["device.observe", "device.act", "device.shell", "plugin.invoke"],
	middleware: [],
	budget: {
		maxSteps: 120,
		maxDurationMs: 60 * 60_000,
		stepTimeoutMs: 180_000,
		heartbeatIntervalMs: 15_000,
	},
	subagentPolicy: {
		maxDepth: 0,
		maxConcurrentChildren: 0,
		allowedProfiles: [],
		defaultContextMode: "standalone",
		notificationMode: "interactive",
	},
};

/**
 * Sidechat busy arbitrator: strictly zero-tool single-shot classifier preserving
 * NativeDecisionModels fast path and bounded excerpt input.
 */
export const SIDECHAT_AGENT_PROFILE: AgentProfile = {
	id: "sidechat",
	surface: "sidechat",
	sessionMode: "ephemeral",
	modelRole: "fast",
	declaredCapabilities: [],
	allowedTools: [],
	middleware: [],
	budget: {
		maxSteps: 1,
		maxDurationMs: 10_000,
		stepTimeoutMs: 8_000,
	},
	subagentPolicy: {
		maxDepth: 0,
		maxConcurrentChildren: 0,
		allowedProfiles: [],
		defaultContextMode: "standalone",
		notificationMode: "autonomous",
	},
};

export const COMPACTION_AGENT_PROFILE: AgentProfile = {
	id: "compaction",
	surface: "maintenance",
	sessionMode: "ephemeral",
	modelRole: "compaction",
	declaredCapabilities: ["memory.read"],
	middleware: [],
	budget: {
		maxSteps: 4,
		maxDurationMs: 60_000,
		stepTimeoutMs: 30_000,
	},
	subagentPolicy: {
		maxDepth: 0,
		maxConcurrentChildren: 0,
		allowedProfiles: [],
		defaultContextMode: "standalone",
		notificationMode: "autonomous",
	},
};

export const HYGIENE_AGENT_PROFILE: AgentProfile = {
	id: "hygiene",
	surface: "maintenance",
	sessionMode: "ephemeral",
	modelRole: "fast",
	declaredCapabilities: ["memory.read", "memory.write"],
	middleware: [],
	budget: {
		maxSteps: 12,
		maxDurationMs: 3 * 60_000,
		stepTimeoutMs: 45_000,
	},
	subagentPolicy: {
		maxDepth: 0,
		maxConcurrentChildren: 0,
		allowedProfiles: [],
		defaultContextMode: "standalone",
		notificationMode: "autonomous",
	},
};

export const TOOL_COMPRESSION_AGENT_PROFILE: AgentProfile = {
	id: "tool-compression",
	surface: "maintenance",
	sessionMode: "ephemeral",
	modelRole: "fast",
	declaredCapabilities: ["memory.read"],
	middleware: [],
	budget: {
		maxSteps: 6,
		maxDurationMs: 2 * 60_000,
		stepTimeoutMs: 30_000,
	},
	subagentPolicy: {
		maxDepth: 0,
		maxConcurrentChildren: 0,
		allowedProfiles: [],
		defaultContextMode: "standalone",
		notificationMode: "autonomous",
	},
};

export function createBuiltinAgentProfileRegistry(): Map<string, AgentProfile> {
	return new Map<string, AgentProfile>([
		[CHAT_AGENT_PROFILE.id, CHAT_AGENT_PROFILE],
		[CODING_AGENT_PROFILE.id, CODING_AGENT_PROFILE],
		[GOAL_AGENT_PROFILE.id, GOAL_AGENT_PROFILE],
		[SIDECHAT_AGENT_PROFILE.id, SIDECHAT_AGENT_PROFILE],
		[COMPACTION_AGENT_PROFILE.id, COMPACTION_AGENT_PROFILE],
		[HYGIENE_AGENT_PROFILE.id, HYGIENE_AGENT_PROFILE],
		[TOOL_COMPRESSION_AGENT_PROFILE.id, TOOL_COMPRESSION_AGENT_PROFILE],
	]);
}
