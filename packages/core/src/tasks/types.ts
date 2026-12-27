import type {
	AgentTaskBlockingMode,
	AgentTaskSideEffect,
	AgentTaskStatus,
	AgentTaskSurface,
} from "@tsukaima/contracts";

export type {
	AgentTaskBlockingMode,
	AgentTaskDriver,
	AgentTaskEvent,
	AgentTaskEventKind,
	AgentTaskId,
	AgentTaskInputRequest,
	AgentTaskProgress,
	AgentTaskRecord,
	AgentTaskSideEffect,
	AgentTaskStatus,
	AgentTaskSummary,
	AgentTaskSurface,
	AgentTaskWakeupPolicy,
} from "@tsukaima/contracts";

export interface SurfaceGraceBounds {
	readonly defaultMs: number;
	readonly maxMs: number;
}

export interface DeriveTaskIdempotencyKeyInput {
	readonly canonicalName: string;
	readonly explicitKey?: string | undefined;
	readonly originRunId?: string | undefined;
	readonly originToolCallId?: string | undefined;
	readonly ownerSessionId: string;
}

export interface SymbolicFutureHandleInput {
	readonly blockingMode: AgentTaskBlockingMode;
	readonly inlineGraceMs: number;
	readonly inputRequest?:
		| {
				readonly kind?: "approval" | "elicitation" | "input" | undefined;
				readonly prompt: string;
				readonly schema?: Record<string, unknown> | undefined;
		  }
		| undefined;
	readonly maxDurationMs: number;
	readonly sideEffect: AgentTaskSideEffect;
	readonly status: AgentTaskStatus;
	readonly surface?: AgentTaskSurface | undefined;
	readonly taskId: string;
	readonly toolName: string;
}
