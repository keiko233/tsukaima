import type { ProcessExecRequest, ProcessExecResult, ProcessExecutor } from "@tsukaima/coding";
import type { AgentTaskSideEffect, AgentTaskWakeupPolicy } from "@tsukaima/contracts";
import type { AuthChain } from "@tsukaima/core";
import type { AgentTaskManager, ManagedTaskOutcome } from "./agent-task-manager.ts";

export interface ManagedExecRequest {
	readonly authChain: AuthChain;
	readonly blockingMode: "auto_detach" | "always_async";
	readonly cancelGraceMs?: number | undefined;
	readonly cancelOnParentInterrupt?: boolean | undefined;
	readonly canonicalName: string;
	readonly execRequest: Omit<ProcessExecRequest, "onOutputChunk" | "signal">;
	readonly executor: ProcessExecutor;
	readonly inlineGraceMs?: number | undefined;
	readonly maxDurationMs?: number | undefined;
	readonly onAfterExec?:
		| ((result: ProcessExecResult) => Promise<{
				readonly outputMediaIds?: readonly string[] | undefined;
				readonly summary?: Record<string, unknown> | undefined;
				readonly text?: string | undefined;
		  }>)
		| undefined;
	readonly onFinally?: (() => Promise<void>) | undefined;
	readonly originRunId?: string | undefined;
	readonly originToolCallId?: string | undefined;
	readonly ownerDurableConversationId: string;
	readonly replayPayload?: Record<string, unknown> | null | undefined;
	readonly sideEffect?: AgentTaskSideEffect | undefined;
	readonly toolName: string;
	readonly turnSignal?: AbortSignal | undefined;
	readonly wakeupPolicy?: AgentTaskWakeupPolicy | undefined;
}

/**
 * Executes a shell / script command strictly through the caller-authorized `ProcessExecutor`
 * (`bwrap` or confined `direct`), streaming stdout/stderr chunks into `TaskOutputArtifacts`,
 * forwarding `taskExecutionSignal` for PGID `SIGTERM -> SIGKILL` cancellation, and deferring
 * scratch-directory cleanup (`onFinally`) until background completion.
 */
export async function executeManagedProcess(
	manager: AgentTaskManager,
	input: ManagedExecRequest,
): Promise<ManagedTaskOutcome> {
	return await manager.executeManaged({
		args: {
			args: input.execRequest.args ?? [],
			command: input.execRequest.command,
			cwd: input.execRequest.cwd,
			network: input.execRequest.network ?? "none",
		},
		authChain: input.authChain,
		blockingMode: input.blockingMode,
		cancelOnParentInterrupt: input.cancelOnParentInterrupt,
		canonicalName: input.canonicalName,
		driver: "exec_process",
		execute: async (signal, reporter, appendOutput) => {
			try {
				const res = await input.executor.exec({
					...input.execRequest,
					...(input.cancelGraceMs === undefined ? {} : { cancelGraceMs: input.cancelGraceMs }),
					onOutputChunk: (stream, chunk) => {
						reporter.heartbeat();
						appendOutput(stream, chunk);
					},
					signal,
				});
				const extra = input.onAfterExec === undefined ? undefined : await input.onAfterExec(res);
				const ok = res.exitCode === 0 && !res.timedOut && res.cancelled !== true;
				const summary = extra?.summary ?? {
					backend: res.backend,
					cancelled: res.cancelled === true,
					durationMs: res.durationMs,
					exitCode: res.exitCode,
					ok,
					stderr: res.stderr.slice(0, 1_000),
					stdout: res.stdout.slice(0, 1_500),
					timedOut: res.timedOut,
					truncated: res.truncated,
				};
				const text = extra?.text ?? JSON.stringify(summary);
				return {
					isError: !ok,
					output: [{ text, type: "text" }],
					...(extra?.outputMediaIds === undefined ? {} : { outputMediaIds: extra.outputMediaIds }),
					summary,
				};
			} finally {
				await input.onFinally?.().catch(() => undefined);
			}
		},
		inlineGraceMs: input.inlineGraceMs,
		maxDurationMs: input.maxDurationMs ?? input.execRequest.timeoutMs,
		originRunId: input.originRunId,
		originToolCallId: input.originToolCallId,
		ownerDurableConversationId: input.ownerDurableConversationId,
		replayPayload: input.replayPayload,
		sideEffect: input.sideEffect ?? "mutating",
		toolName: input.toolName,
		turnSignal: input.turnSignal,
		wakeupPolicy: input.wakeupPolicy ?? "auto_wake",
	});
}
