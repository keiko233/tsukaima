import type {
	AgentTaskDriver,
	AgentTaskInputRequest,
	AgentTaskRecord,
	AgentTaskSideEffect,
	AgentTaskStatus,
	AgentTaskSummary,
	AgentTaskSurface,
	AgentTaskWakeupPolicy,
} from "@tsukaima/contracts";
import { buildRedactedArgsSummary, type AuthChain } from "@tsukaima/core";
import type { AuditEntry, ToolContentPart, ToolTaskReporter } from "@tsukaima/sdk";
import type { Logger } from "../../logging.ts";
import type { AgentTaskRow, AgentTaskStore } from "./agent-task-store.ts";
import type { TaskOutputArtifacts } from "./task-output-artifacts.ts";
import type { TaskWakeupDispatcher } from "./task-wakeup-dispatcher.ts";

export const DEFAULT_MAX_ACTIVE_TASKS_PER_SESSION = 4;
export const DEFAULT_MAX_ACTIVE_TASKS_GLOBAL = 32;
export const DEFAULT_MAX_TASK_DURATION_MS = 10 * 60_000;
export const MAX_TASK_WAIT_TIMEOUT_MS = 30_000;

/** Abort reason used on graceful shutdown to stop local pollers of remote-survivable tasks without cancelling the remote job. */
export const SERVER_SHUTDOWN_RECONCILE_REASON = "server_shutdown_reconcile";

export function isShutdownReconcileAbort(signal: AbortSignal): boolean {
	if (!signal.aborted) return false;
	const reason: unknown = signal.reason;
	if (reason === SERVER_SHUTDOWN_RECONCILE_REASON) return true;
	return reason instanceof Error && reason.message === SERVER_SHUTDOWN_RECONCILE_REASON;
}

export interface ManagedTaskResult {
	readonly isError?: boolean | undefined;
	readonly output: ToolContentPart[];
	readonly outputMediaIds?: readonly string[] | undefined;
	readonly summary?: Record<string, unknown> | undefined;
}

export interface ExecuteManagedTaskInput {
	readonly args: Record<string, unknown>;
	readonly authChain: AuthChain;
	readonly blockingMode: "auto_detach" | "always_async";
	readonly cancelOnParentInterrupt?: boolean | undefined;
	readonly canonicalName: string;
	readonly driver: AgentTaskDriver;
	readonly execute: (
		signal: AbortSignal,
		reporter: ToolTaskReporter,
		appendOutput: (stream: "stdout" | "stderr" | "log", chunk: string | Uint8Array) => void,
	) => Promise<ManagedTaskResult>;
	readonly explicitIdempotencyKey?: string | undefined;
	readonly inlineGraceMs?: number | undefined;
	readonly maxDurationMs?: number | undefined;
	readonly originRunId?: string | undefined;
	readonly originToolCallId?: string | undefined;
	readonly ownerDurableConversationId: string;
	readonly parentTaskId?: string | undefined;
	readonly releaseToolSemaphore?: (() => void) | undefined;
	readonly replayPayload?: Record<string, unknown> | null | undefined;
	readonly serverId?: string | undefined;
	readonly sideEffect: AgentTaskSideEffect;
	readonly toolName: string;
	readonly traceId?: string | undefined;
	readonly turnSignal?: AbortSignal | undefined;
	readonly wakeupPolicy?: AgentTaskWakeupPolicy | undefined;
}

export type ManagedTaskOutcome =
	| {
			readonly mode: "inline";
			readonly result: ManagedTaskResult;
			readonly taskId: string;
	  }
	| {
			readonly mode: "detached";
			readonly handle: Record<string, unknown>;
			readonly taskId: string;
	  };

export interface TaskReconcileHandler {
	cancel?(task: AgentTaskRow): Promise<void>;
	reconcile(task: AgentTaskRow): Promise<
		| { readonly status: "running"; readonly message?: string | undefined }
		| {
				readonly status: "waiting_input";
				readonly inputRequest?: AgentTaskInputRequest | undefined;
		  }
		| { readonly status: "completed"; readonly result: ManagedTaskResult }
		| {
				readonly status: "failed" | "cancelled" | "uncertain";
				readonly code?: string | undefined;
				readonly message?: string | undefined;
				readonly retryable?: boolean | undefined;
		  }
	>;
}

export type TaskReplayLauncher = (input: {
	readonly authChain: AuthChain;
	readonly original: AgentTaskRow;
	readonly replayPayload: Record<string, unknown>;
}) => Promise<AgentTaskRecord>;

export interface AgentTaskManagerOptions {
	readonly artifacts: TaskOutputArtifacts;
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly logger: Logger;
	readonly maxActiveGlobal?: number | undefined;
	readonly maxActivePerSession?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly onSessionHasActiveTasks?:
		| ((durableConversationId: string) => Promise<void> | void)
		| undefined;
	readonly onTaskUpdated?:
		| ((summary: AgentTaskSummary, previousStatus?: AgentTaskStatus) => void)
		| undefined;
	readonly resolveAuthChain?: ((durableConversationId: string) => Promise<AuthChain>) | undefined;
	readonly resolveOriginRunId?: ((durableConversationId: string) => string | undefined) | undefined;
	readonly store: AgentTaskStore;
	readonly wakeup?: TaskWakeupDispatcher | undefined;
}

export interface ActiveTaskRuntime {
	readonly cancelOnParentInterrupt: boolean;
	readonly controller: AbortController;
	detached: boolean;
	driver: AgentTaskDriver;
	externalTaskId: string | undefined;
	holdsComputeSlot: boolean;
	inputWaiter:
		| {
				readonly reject: (error: Error) => void;
				readonly resolve: (value: {
					readonly approved?: boolean | undefined;
					readonly input?: unknown;
				}) => void;
		  }
		| undefined;
	readonly ownerDurableConversationId: string;
	readonly ownerSessionId: string;
	promise: Promise<void>;
	readonly releaseToolSemaphore: (() => void) | undefined;
	readonly sideEffect: AgentTaskSideEffect;
	readonly timer: ReturnType<typeof setTimeout>;
}

export function summarizeManagedResult(result: ManagedTaskResult): Record<string, unknown> {
	if (result.summary !== undefined) {
		return buildRedactedArgsSummary(result.summary, 4_096);
	}
	const text = result.output
		.filter(
			(part): part is { readonly text: string; readonly type: "text" } => part.type === "text",
		)
		.map((part) => part.text)
		.join("\n");
	const summary: Record<string, unknown> = {
		isError: result.isError === true,
		...(text.length > 0 ? { text: text.slice(0, 2_000) } : {}),
		...(text.length > 2_000 ? { totalChars: text.length, truncated: true } : {}),
	};
	return buildRedactedArgsSummary(summary, 4_096);
}

export function toTaskSurface(surface: AuthChain["surface"]): AgentTaskSurface | undefined {
	if (surface === "coding") return "workspace";
	if (
		surface === "chat" ||
		surface === "workspace" ||
		surface === "goal" ||
		surface === "maintenance"
	) {
		return surface;
	}
	return undefined;
}
