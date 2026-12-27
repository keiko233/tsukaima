import type { AnyTextAdapter, AnyTool, StreamChunk } from "@tanstack/ai";
import type {
	HarnessHost,
	HarnessPersistence,
	HarnessSession,
	SessionEvent,
} from "@tanstack/ai-harness";
import type { LogStore, MetadataStore, SessionIndexStore } from "@tanstack/ai-persistence";
import type {
	ConversationPolicy,
	HarnessName,
	HarnessSurface,
	McpMediaBridgeResult,
	McpStagedMediaFile,
	OutboundEmojiPolicy,
	ThinkingLevel,
} from "@tsukaima/contracts";
import type { AgentSurface } from "../agent/types.ts";
import type {
	ActivityWindowEvent,
	AppendConversationInput,
	AppendConversationResult,
	BackgroundTurnInput,
	BackgroundTurnResult,
	CompactConversationResult,
	ConversationAnswer,
	ConversationContextInspection,
	InspectConversationContextOptions,
	SeedConversationBaselineResult,
} from "./chat-host-types.ts";

/** Execution surface allowed to receive a given tool. */
export type TsukaimaToolSurface =
	| "chat"
	| "coding"
	| "workspace"
	| "goal"
	| "maintenance"
	| "realtime"
	| "both";

/** Native coding tools that must NEVER be injected into ordinary IM chat sessions. */
export const RESERVED_CODING_TOOL_NAMES: ReadonlySet<string> = new Set([
	"bash",
	"edit",
	"find",
	"grep",
	"ls",
	"powershell",
	"read",
	"write",
]);

/** Unified execution & management tool names bound to principal-driven routers. */
export const RESERVED_EXEC_TOOL_NAMES: ReadonlySet<string> = new Set([
	"exec",
	"fs_read",
	"fs_write",
	"fs_edit",
	"fs_list",
	"config",
	"runtime_control",
	"mcp_manage",
]);

/** Chat-surface orchestration tools that must never leak onto Workspace, Goal, or Maintenance. */
export const RESERVED_CHAT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"workspace_dispatch",
	"agent_steer",
	"agent_status",
	"agent_stop",
	"goal_create",
	"goal_list",
	"goal_status",
	"goal_control",
	"schedule_create",
	"schedule_list",
	"schedule_update",
	"schedule_delete",
]);

/** Goal-surface lifecycle tools that must never leak onto Chat, Workspace, or Maintenance. */
export const RESERVED_GOAL_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"goal_checkpoint",
	"goal_complete",
	"goal_pause",
	"goal_fail",
]);

/** Realtime Co-Pilot tools admitted only on the `realtime` surface. */
export const RESERVED_REALTIME_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"realtime_device_inspect",
	"realtime_device_act",
	"realtime_goal_control",
]);

/** Managed AgentTaskManager tools admitted on `chat`, `workspace`, `coding`, `goal`, and `maintenance`. */
export const RESERVED_TASK_TOOL_NAMES: ReadonlySet<string> = new Set([
	"task_list",
	"task_get",
	"task_wait",
	"task_cancel",
	"task_input",
]);

/** Read-only L2 episode archive tools admitted strictly on `chat` and `goal` surfaces. */
export const RESERVED_CHAT_GOAL_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"episode_search",
	"episode_read",
	"memory.episode_search",
	"memory.episode_read",
	"memory_episode_search",
	"memory_episode_read",
]);

/** Unified TanStack AI tool registration annotated with Tsukaima surface and policy metadata. */
export interface TsukaimaToolRegistration {
	readonly lazy?: boolean | undefined;
	readonly modelName?: string | undefined;
	readonly name: string;
	readonly requiredPermissions?: readonly string[] | undefined;
	readonly surface: TsukaimaToolSurface;
	readonly timeoutMs?: number | undefined;
	readonly tool: AnyTool;
	readonly visibility?: "internal" | "model" | undefined;
}

/** Drizzle-backed persistence bundle supplied to `createHarnessHost`. */
export interface TsukaimaPersistenceBundle {
	readonly log: LogStore;
	readonly metadata: MetadataStore;
	readonly persistence: HarnessPersistence;
	readonly sessions: SessionIndexStore;
}

/** Options for sanitizing malformed OpenAI-compatible tool_call fragments at the adapter boundary. */
export interface OpenAIStreamSanitizerOptions {
	readonly dropEmptyToolNames?: boolean | undefined;
	readonly onDroppedGhostToolCall?:
		| ((info: {
				readonly reason: string;
				readonly toolCallId?: string | undefined;
				readonly toolCallName?: string | undefined;
		  }) => void)
		| undefined;
}

/** Request parameters to resolve a TanStack AI text adapter for a provider/model pair. */
export interface ResolveModelAdapterInput {
	readonly modelId: string;
	readonly providerId: string;
	readonly thinking?: ThinkingLevel | undefined;
}

/** Resolved TanStack AI text adapter alongside normalized Tsukaima routing metadata. */
export interface ResolvedModelAdapter {
	readonly adapter: AnyTextAdapter;
	readonly contextWindow?: number | undefined;
	readonly maxOutputTokens?: number | undefined;
	readonly modelId: string;
	readonly providerId: string;
	readonly supportsReasoning: boolean;
}

/** Unified model adapter port for provider/model resolution and text adapters. */
export interface TsukaimaModelAdapterPort {
	resolveAdapter(input: ResolveModelAdapterInput): Promise<ResolvedModelAdapter>;
	sanitizeStream?(
		stream: AsyncIterable<StreamChunk>,
		options?: OpenAIStreamSanitizerOptions,
	): AsyncIterable<StreamChunk>;
}

/**
 * Closed-loop MCP <-> MediaStore bridge contract implemented in PR 2.
 * Eliminates coding-sandbox detours by staging canonical `mediaId`s to temporary readable files
 * on input and automatically ingesting MCP image blocks and local media file outputs back into
 * MediaStore on output.
 */
export interface TsukaimaMcpMediaBridge {
	/**
	 * Inspect MCP tool arguments for `mediaId` references, stage them to host-managed temporary
	 * files, and return rewritten arguments plus a `cleanup()` callback for `finally`.
	 */
	stageInputArguments(input: Record<string, unknown>): Promise<{
		readonly args: Record<string, unknown>;
		readonly cleanup: () => Promise<void>;
		readonly stagedFiles: readonly McpStagedMediaFile[];
	}>;
	/**
	 * Inspect an MCP tool call result for base64 image blocks or validated local media file paths,
	 * ingest them into MediaStore, and return canonical `mediaId` metadata for the model.
	 */
	ingestToolOutput(output: {
		readonly content: ReadonlyArray<
			| { readonly type: "text"; readonly text: string }
			| { readonly data: string; readonly mimeType: string; readonly type: "image" }
		>;
		readonly isError: boolean;
		readonly stagedInputMediaIds?: readonly string[] | undefined;
	}): Promise<{
		readonly bridge: McpMediaBridgeResult;
		readonly content: ReadonlyArray<
			| { readonly type: "text"; readonly text: string }
			| { readonly data: string; readonly mimeType: string; readonly type: "image" }
		>;
	}>;
}

/**
 * Stable chat conversation host port.
 * PR 4 implements this over `@tanstack/ai-harness` (`tsukaima/chat`) so server lifecycle,
 * conversation router, reply dispatcher, and schedules interact through one clean boundary.
 */
export interface TsukaimaConversationHostPort {
	readonly harnessName: HarnessName;
	readonly host: HarnessHost;
	readonly surface: HarnessSurface;
	appendInbound(input: AppendConversationInput): Promise<AppendConversationResult>;
	compactConversation(conversationId: string): Promise<CompactConversationResult>;
	flushActivityWindow(conversationId: string): Promise<ActivityWindowEvent | undefined>;
	inspectContext(
		conversationId: string,
		options?: InspectConversationContextOptions,
	): Promise<ConversationContextInspection>;
	interruptConversation(conversationId: string, reason?: string): Promise<boolean>;
	openSession(threadId: string): Promise<HarnessSession>;
	resumePending(): Promise<readonly string[]>;
	runBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult>;
	seedBaseline(conversationId: string, summary: string): Promise<SeedConversationBaselineResult>;
	setConversationPolicy(conversationId: string, policy: ConversationPolicy): Promise<void>;
	shutdown(options?: { readonly recoverable?: boolean | undefined }): Promise<void>;
	subscribeEvents?(threadId: string, listener: (event: SessionEvent) => void): () => void;
	waitForAnswer?(
		conversationId: string,
		submissionId: string,
	): Promise<ConversationAnswer | undefined>;
}

/** Options for one governed workspace agent turn executed via `tsukaima/workspace`. */
export interface TsukaimaWorkspaceTurnInput {
	readonly abortSignal?: AbortSignal | undefined;
	readonly behavior?: "followUp" | "prompt" | "steer" | undefined;
	readonly emojiPolicy?: OutboundEmojiPolicy | undefined;
	readonly inputId?: string | undefined;
	readonly message: string;
	readonly threadId: string;
}

/** Terminal summary of one governed workspace turn. */
export interface TsukaimaWorkspaceTurnResult {
	readonly aborted: boolean;
	readonly assistantText: string;
	readonly operationId: string;
	readonly threadId: string;
}

/** Stable workspace runner port implemented in PR 3 over `@tanstack/ai-harness`. */
export interface TsukaimaWorkspaceRunnerPort {
	readonly harnessName: HarnessName;
	readonly surface: "workspace";
	cancel(threadId: string): Promise<void>;
	close(options?: { readonly recoverable?: boolean | undefined }): Promise<void>;
	runTurn(input: TsukaimaWorkspaceTurnInput): Promise<TsukaimaWorkspaceTurnResult>;
}

/** Error raised when a caller attempts to expose coding execution tools on an IM chat surface. */
export class SurfaceIsolationError extends Error {
	readonly surface: AgentSurface;
	readonly toolName: string;

	constructor(surface: AgentSurface, toolName: string) {
		super(
			`Surface isolation violation: tool ${JSON.stringify(toolName)} cannot be registered on surface ${JSON.stringify(surface)}.`,
		);
		this.name = "SurfaceIsolationError";
		this.surface = surface;
		this.toolName = toolName;
	}
}
