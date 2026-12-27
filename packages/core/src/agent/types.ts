import type { JsonObject, JsonValue } from "../model-types.ts";

export type AgentSurface =
	| "chat"
	| "coding"
	| "workspace"
	| "goal"
	| "maintenance"
	| "sidechat"
	| "realtime";

export type AuthChatKind = "private" | "group" | "webui" | "workspace" | "goal" | "internal";

export type AgentCapability =
	| "chat.reply"
	| "memory.read"
	| "memory.write"
	| "code.run"
	| "code.run.network"
	| "workspace.read"
	| "workspace.write"
	| "workspace.exec"
	| "goal.create"
	| "goal.control"
	| "device.observe"
	| "device.act"
	| "device.shell"
	| "admin.host"
	| "admin.config"
	| "admin.runtime"
	| "admin.mcp"
	| "subagent.spawn"
	| "plugin.invoke"
	| "task.manage";

export type AuthPrincipalKind =
	| "im"
	| "web"
	| "scheduled"
	| "workspace_completion"
	| "goal_owner"
	| "system";

export interface AuthPrincipal {
	readonly kind: AuthPrincipalKind;
	readonly id: string | null;
	readonly isAdmin: boolean;
	readonly channelId?: string | undefined;
	readonly chatKind?: AuthChatKind | undefined;
	readonly platformConversationId?: string | undefined;
	readonly sessionId?: string | undefined;
}

export interface AuthLineageEntry {
	readonly agentId: string;
	readonly profileId: string;
	readonly surface: AgentSurface;
	readonly depth: number;
	readonly spawnedAtMs: number;
}

export type ToolHookDecision =
	| { readonly decision: "allow" }
	| { readonly decision: "deny"; readonly reason: string; readonly code?: string | undefined }
	| { readonly decision: "ask"; readonly reason: string };

export interface ToolGateRequest {
	readonly chain: AuthChain;
	readonly toolName: string;
	readonly canonicalToolName?: string | undefined;
	readonly action?: string | undefined;
	readonly args: Readonly<JsonObject>;
	readonly requiredCapabilities: readonly AgentCapability[];
	readonly requiresAdmin?: boolean | undefined;
	readonly requiresApproval?: boolean | undefined;
	readonly actorKind?: "user" | "agent" | undefined;
	readonly originSessionId?: string | undefined;
	readonly sanitizeArgsForAudit?: ((args: Readonly<JsonObject>) => JsonValue) | undefined;
}

export interface AuthPreToolHook {
	readonly id: string;
	readonly timeoutMs?: number | undefined;
	readonly evaluate: (
		input: ToolGateRequest,
	) => Promise<ToolHookDecision | void> | ToolHookDecision | void;
}

export interface AuthChain {
	readonly chainId: string;
	readonly rootConversationId: string;
	readonly principal: AuthPrincipal;
	readonly surface: AgentSurface;
	readonly effectiveCapabilities: ReadonlySet<AgentCapability>;
	readonly deniedCapabilities: ReadonlySet<AgentCapability>;
	readonly deniedTools: ReadonlySet<string>;
	readonly inheritedHooks: readonly AuthPreToolHook[];
	readonly lineage: readonly AuthLineageEntry[];
	readonly tainted: boolean;
	readonly taintReason?: string | undefined;
	readonly expiresAtMs?: number | undefined;
}

export type ToolGateDenyCode =
	| "chain_expired"
	| "hard_denied"
	| "hook_denied"
	| "hook_error"
	| "surface_isolated"
	| "admin_required"
	| "missing_capability"
	| "approval_required_unavailable"
	| "approval_denied";

export interface ToolGateDecision {
	readonly allowed: boolean;
	readonly decision: "allow" | "deny";
	readonly code: "allowed" | ToolGateDenyCode;
	readonly reason?: string | undefined;
	readonly auditId: string;
}

export interface ToolPolicyAuditRecord {
	readonly auditId: string;
	readonly phase: "gate" | "outcome";
	readonly timestampMs: number;
	readonly chainId: string;
	readonly rootConversationId: string;
	readonly toolName: string;
	readonly canonicalToolName: string;
	readonly action?: string | undefined;
	readonly surface: AgentSurface;
	readonly principal: AuthPrincipal;
	readonly actorKind: "user" | "agent";
	readonly originSessionId?: string | undefined;
	readonly lineage: readonly AuthLineageEntry[];
	readonly result: "allowed" | "denied" | "ok" | "failed";
	readonly code: string;
	readonly reason?: string | undefined;
	readonly durationMs?: number | undefined;
	readonly sanitizedArgs?: JsonValue | undefined;
	readonly outcomeMeta?: Readonly<Record<string, JsonValue>> | undefined;
}

export type ToolApprovalHandler = (
	request: ToolGateRequest,
	reason: string,
) => Promise<{ readonly approved: boolean; readonly reason?: string | undefined }>;

export type ToolPolicyAuditSink = (record: ToolPolicyAuditRecord) => Promise<void> | void;

export type AgentSessionMode = "ephemeral" | "durable" | "checkpointed";

export type AgentModelRole = "chat" | "coding" | "fast" | "vision" | "compaction";

export type SubagentContextMode = "standalone" | "lineage-only" | "fork";

export type SubagentNotificationMode = "interactive" | "autonomous";

export interface AgentBudget {
	readonly maxSteps: number;
	readonly maxDurationMs: number;
	readonly stepTimeoutMs: number;
	readonly heartbeatIntervalMs?: number | undefined;
	readonly maxTokens?: number | undefined;
}

export interface SubagentPolicy {
	readonly maxDepth: number;
	readonly maxConcurrentChildren: number;
	readonly allowedProfiles: readonly string[];
	readonly defaultContextMode: SubagentContextMode;
	readonly notificationMode: SubagentNotificationMode;
	readonly allowReentry?: boolean | undefined;
}

export interface AgentMessage {
	readonly role: "system" | "user" | "assistant" | "tool";
	readonly content: string;
	readonly toolCallId?: string | undefined;
	readonly toolName?: string | undefined;
}

export interface AgentPlannedToolCall {
	readonly id: string;
	readonly name: string;
	readonly action?: string | undefined;
	readonly args: JsonObject;
}

export interface AgentStepOutput {
	readonly text?: string | undefined;
	readonly toolCalls?: readonly AgentPlannedToolCall[] | undefined;
	readonly tokensUsed?: number | undefined;
	readonly done?: boolean | undefined;
}

export interface AgentToolDefinition {
	readonly name: string;
	readonly canonicalName?: string | undefined;
	readonly requiredCapabilities: readonly AgentCapability[];
	readonly requiresAdmin?: boolean | undefined;
	readonly requiresApproval?: boolean | undefined;
	readonly sanitizeArgsForAudit?: ((args: Readonly<JsonObject>) => JsonValue) | undefined;
	readonly execute: (
		args: Readonly<JsonObject>,
		ctx: AgentToolExecutionContext,
	) => Promise<AgentToolExecutionResult>;
}

export interface AgentToolExecutionContext {
	readonly chain: AuthChain;
	readonly signal: AbortSignal;
	readonly step: number;
	readonly agentId: string;
}

export interface AgentToolExecutionResult {
	readonly ok: boolean;
	readonly content: string;
	readonly outcomeMeta?: Readonly<Record<string, JsonValue>> | undefined;
}

export interface AgentStepContext {
	readonly agentId: string;
	readonly profile: AgentProfile;
	readonly chain: AuthChain;
	readonly step: number;
	readonly messages: AgentMessage[];
	readonly signal: AbortSignal;
}

export interface AgentToolCallContext {
	readonly agentId: string;
	readonly profile: AgentProfile;
	readonly chain: AuthChain;
	readonly step: number;
	readonly toolCall: AgentPlannedToolCall;
	args: JsonObject;
}

export interface AgentToolResultContext {
	readonly agentId: string;
	readonly profile: AgentProfile;
	readonly chain: AuthChain;
	readonly step: number;
	readonly toolCall: AgentPlannedToolCall;
	readonly result: AgentToolExecutionResult;
	readonly durationMs: number;
}

export interface AgentCompactionContext {
	readonly agentId: string;
	readonly profile: AgentProfile;
	readonly messages: AgentMessage[];
}

export interface AgentStepErrorContext {
	readonly agentId: string;
	readonly profile: AgentProfile;
	readonly chain: AuthChain;
	readonly step: number;
	readonly error: unknown;
}

export interface AgentMiddleware {
	readonly name: string;
	readonly beforeModel?: ((ctx: AgentStepContext) => Promise<void> | void) | undefined;
	readonly beforeToolCall?: ((ctx: AgentToolCallContext) => Promise<void> | void) | undefined;
	readonly afterToolCall?: ((ctx: AgentToolResultContext) => Promise<void> | void) | undefined;
	readonly beforeCompaction?: ((ctx: AgentCompactionContext) => Promise<void> | void) | undefined;
	readonly onStepError?:
		| ((ctx: AgentStepErrorContext) => Promise<"retry" | "abort" | "continue" | void>)
		| undefined;
}

export interface AgentProfile {
	readonly id: string;
	readonly surface: AgentSurface;
	readonly sessionMode: AgentSessionMode;
	readonly modelRole: AgentModelRole;
	readonly declaredCapabilities: readonly AgentCapability[];
	readonly allowedTools?: readonly string[] | undefined;
	readonly disallowedTools?: readonly string[] | undefined;
	readonly middleware: readonly AgentMiddleware[];
	readonly budget: AgentBudget;
	readonly subagentPolicy: SubagentPolicy;
}

export interface AgentSteerMessage {
	readonly message: string;
	readonly mode: "steer" | "follow_up";
	readonly senderPrincipal?: AuthPrincipal | undefined;
	readonly receivedAtMs: number;
}

export type AgentRunStatus =
	| "running"
	| "completed"
	| "aborted"
	| "failed"
	| "budget_exhausted"
	| "timed_out";

export interface AgentRunResult {
	readonly agentId: string;
	readonly profileId: string;
	readonly status: AgentRunStatus;
	readonly output: string;
	readonly steps: number;
	readonly toolCalls: number;
	readonly tokensUsed: number;
	readonly durationMs: number;
	readonly tainted: boolean;
	readonly error?: string | undefined;
}
