import type {
	PluginTool,
	PluginToolInvocationResult,
	ToolContentPart,
	ToolInvocationContext,
	ToolPolicy,
} from "./types.ts";

export type ToolBlockingMode = "sync_only" | "auto_detach" | "always_async";
export type ToolSideEffectClass = "read_only" | "idempotent_write" | "mutating";
export type TaskWakeupPolicy = "auto_wake" | "inject_on_next_turn" | "silent";

export interface ToolTaskPolicy {
	/** Defaults to "sync_only". Auto-detach MUST be explicitly declared. */
	readonly blockingMode?: ToolBlockingMode | undefined;
	/** Max inline wait before detaching when blockingMode === "auto_detach". */
	readonly inlineGraceMs?: number | undefined;
	/** Total background execution TTL once detached (decoupled from inlineGraceMs). */
	readonly maxTaskDurationMs?: number | undefined;
	/** Side-effect classification governing crash recovery and retry safety. Defaults to "mutating". */
	readonly sideEffect?: ToolSideEffectClass | undefined;
	/** How completion notifies the owning session. Defaults to "auto_wake". */
	readonly wakeupPolicy?: TaskWakeupPolicy | undefined;
	/** If true, interrupting the parent turn cancels this task. Defaults to false. */
	readonly cancelOnParentInterrupt?: boolean | undefined;
}

export interface ToolTaskReporter {
	readonly taskId: string;
	heartbeat(): void;
	reportProgress(input: {
		readonly current?: number | undefined;
		readonly total?: number | undefined;
		readonly message?: string | undefined;
	}): void;
	requestInput(input: {
		readonly prompt: string;
		readonly schema?: Record<string, unknown> | undefined;
		readonly kind?: "approval" | "elicitation" | "input" | undefined;
	}): Promise<{ readonly approved?: boolean | undefined; readonly input?: unknown }>;
	bindExternalTask(ref: {
		readonly driver: "mcp_native" | "async_job";
		readonly externalTaskId: string;
	}): Promise<void>;
}

export interface ResolvedToolTaskPolicy {
	readonly blockingMode: ToolBlockingMode;
	readonly inlineGraceMs?: number | undefined;
	readonly maxTaskDurationMs?: number | undefined;
	readonly sideEffect: ToolSideEffectClass;
	readonly wakeupPolicy: TaskWakeupPolicy;
	readonly cancelOnParentInterrupt: boolean;
}

export interface PluginToolTaskExecutionRequest {
	readonly args: Record<string, unknown>;
	readonly callId?: string | undefined;
	readonly executeTool: (
		signal: AbortSignal,
		reporter: ToolTaskReporter,
	) => Promise<PluginToolInvocationResult>;
	readonly invocationContext: ToolInvocationContext;
	readonly policy: ToolPolicy;
	/** Must be invoked exactly once in the background driver's `finally` block. */
	readonly releaseSemaphore: () => void;
	readonly taskPolicy: ResolvedToolTaskPolicy;
	readonly tool: PluginTool;
	readonly turnSignal?: AbortSignal | undefined;
}

export interface PluginToolTaskExecutorPort {
	runManagedTool(request: PluginToolTaskExecutionRequest): Promise<{
		readonly isError?: boolean;
		readonly output: ToolContentPart[];
	}>;
}

export const EXTERNAL_JOB_DRIVER_BINDING = "tsukaima.tasks.externalJobDriver";

export type PluginExternalJobPollVerdict =
	| {
			readonly status: "running";
			readonly current?: number | undefined;
			readonly total?: number | undefined;
			readonly message?: string | undefined;
			readonly nextPollMs?: number | undefined;
	  }
	| {
			readonly status: "completed";
			readonly output: ToolContentPart[];
			readonly outputMediaIds?: readonly string[] | undefined;
			readonly summary?: Record<string, unknown> | undefined;
	  }
	| {
			readonly status: "failed" | "cancelled";
			readonly code?: string | undefined;
			readonly message?: string | undefined;
			readonly retryable?: boolean | undefined;
	  };

export interface PluginExternalJobPollSpec {
	readonly kind: string;
	readonly poll: (
		externalTaskId: string,
		meta: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<PluginExternalJobPollVerdict>;
	readonly cancel?:
		| ((externalTaskId: string, meta: Record<string, unknown>) => Promise<void>)
		| undefined;
}

export interface PluginExternalJobSubmitInput {
	readonly args: Record<string, unknown>;
	readonly canonicalName: string;
	readonly externalJobId: string;
	readonly initialPollDelayMs: number;
	readonly jobKind: string;
	readonly jobMeta: Record<string, unknown>;
	readonly maxDurationMs: number;
	readonly ownerDurableConversationId: string;
	readonly sideEffect?: ToolSideEffectClass | undefined;
	readonly toolName: string;
	readonly wakeupPolicy?: TaskWakeupPolicy | undefined;
}

export interface PluginExternalJobDriverPort {
	registerJobKind(spec: PluginExternalJobPollSpec): () => void;
	submitAndTrack(input: PluginExternalJobSubmitInput): Promise<{
		readonly handle?: Record<string, unknown> | undefined;
		readonly mode: "inline" | "detached";
		readonly taskId: string;
	}>;
	getTask(taskId: string): Promise<
		| {
				readonly createdAtMs: number;
				readonly errorMessage: string | null;
				readonly externalTaskId: string | null;
				readonly id: string;
				readonly resultSummary: Record<string, unknown> | null;
				readonly status: string;
		  }
		| undefined
	>;
	cancelTask(taskId: string, reason?: string): Promise<boolean>;
}
