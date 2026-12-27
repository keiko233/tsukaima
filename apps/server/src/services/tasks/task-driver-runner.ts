import type { AgentTaskDriver, AgentTaskInputRequest } from "@tsukaima/contracts";
import type { AuthChain } from "@tsukaima/core";
import type {
	PluginToolInvocationResult,
	PluginToolTaskExecutionRequest,
	ToolContentPart,
	ToolTaskReporter,
} from "@tsukaima/sdk";
import type { AgentTaskRow, AgentTaskStore } from "./agent-task-store.ts";
import { AgentTaskError } from "./task-auth.ts";
import {
	isShutdownReconcileAbort,
	summarizeManagedResult,
	type ActiveTaskRuntime,
	type ExecuteManagedTaskInput,
	type ManagedTaskOutcome,
	type ManagedTaskResult,
} from "./task-manager-types.ts";
import type { TaskOutputArtifacts } from "./task-output-artifacts.ts";
import type { TaskWakeupDispatcher } from "./task-wakeup-dispatcher.ts";

export type InlineGateEvent =
	| { readonly kind: "settled"; readonly result: ManagedTaskResult }
	| { readonly kind: "waiting_input"; readonly request: AgentTaskInputRequest };

export interface DriverRunnerPort {
	readonly artifacts: TaskOutputArtifacts;
	readonly cleanupRuntime: (taskId: string, runtime: ActiveTaskRuntime) => void;
	readonly getWakeup: () => TaskWakeupDispatcher | undefined;
	readonly notifyWaiters: (taskId: string) => void;
	readonly now: () => number;
	readonly onSessionHasActiveTasks:
		| ((durableConversationId: string) => Promise<void> | void)
		| undefined;
	readonly releaseComputeSlot: (runtime: ActiveTaskRuntime) => void;
	readonly store: AgentTaskStore;
	readonly trackSummary: (row: AgentTaskRow) => void;
}

export function createTaskReporter(
	port: DriverRunnerPort,
	taskId: string,
	runtime: ActiveTaskRuntime,
	resolveInlineGate: (event: InlineGateEvent) => void,
): ToolTaskReporter {
	return {
		bindExternalTask: async (ref) => {
			runtime.driver = ref.driver;
			runtime.externalTaskId = ref.externalTaskId;
			const updated = await port.store.bindExternalTask(
				taskId,
				ref.driver,
				ref.externalTaskId,
				port.now(),
			);
			if (updated !== undefined) port.trackSummary(updated);
		},
		heartbeat: () => {
			void port.store.touchHeartbeat(taskId, port.now()).catch(() => undefined);
		},
		reportProgress: (progress) => {
			void port.store
				.updateProgress(taskId, progress, port.now())
				.then((updated) => {
					if (updated !== undefined) port.trackSummary(updated);
				})
				.catch(() => undefined);
		},
		requestInput: async (req) => {
			if (runtime.controller.signal.aborted) {
				throw new AgentTaskError("task_cancelled", "Task was cancelled");
			}
			const inputRequest: AgentTaskInputRequest = {
				kind: req.kind ?? "input",
				prompt: req.prompt,
				...(req.schema === undefined ? {} : { schema: req.schema }),
			};
			port.releaseComputeSlot(runtime);
			const wasInline = !runtime.detached;
			if (wasInline) runtime.detached = true;
			const updated = await port.store.markWaitingInput(taskId, inputRequest, {
				detachInlineAndNotify: wasInline,
				nowMs: port.now(),
			});
			if (updated !== undefined) {
				port.trackSummary(updated);
				port.notifyWaiters(taskId);
				if (wasInline) {
					void Promise.resolve(
						port.onSessionHasActiveTasks?.(runtime.ownerDurableConversationId),
					).catch(() => undefined);
					resolveInlineGate({ kind: "waiting_input", request: inputRequest });
				} else {
					port.getWakeup()?.enqueue(updated);
				}
			}
			return await new Promise((resolve, reject) => {
				runtime.inputWaiter = { reject, resolve };
			});
		},
		taskId,
	};
}

export async function raceInlineGraceWindow(
	inlineGate: Promise<InlineGateEvent>,
	inlineGraceMs: number,
	runtime: ActiveTaskRuntime,
	turnSignal: AbortSignal | undefined,
): Promise<InlineGateEvent | { readonly kind: "grace_expired" }> {
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let onTurnAbort: (() => void) | undefined;
	const res = await new Promise<InlineGateEvent | { readonly kind: "grace_expired" }>((resolve) => {
		void inlineGate.then(resolve);
		graceTimer = setTimeout(() => resolve({ kind: "grace_expired" }), inlineGraceMs);
		graceTimer.unref?.();
		if (turnSignal !== undefined) {
			onTurnAbort = () => {
				if (runtime.cancelOnParentInterrupt) {
					runtime.controller.abort(new Error("parent_interrupted"));
				}
				resolve({ kind: "grace_expired" });
			};
			if (turnSignal.aborted) onTurnAbort();
			else turnSignal.addEventListener("abort", onTurnAbort, { once: true });
		}
	});
	if (graceTimer !== undefined) clearTimeout(graceTimer);
	if (onTurnAbort !== undefined && turnSignal !== undefined) {
		turnSignal.removeEventListener("abort", onTurnAbort);
	}
	return res;
}

export async function runDriverLifecycle(
	port: DriverRunnerPort,
	taskId: string,
	runtime: ActiveTaskRuntime,
	input: ExecuteManagedTaskInput,
	reporter: ToolTaskReporter,
	resolveInlineGate: (event: InlineGateEvent) => void,
): Promise<void> {
	try {
		const result = await input.execute(runtime.controller.signal, reporter, (stream, chunk) =>
			port.artifacts.append(taskId, stream, chunk),
		);
		const artifactPath = await port.artifacts.finalize(taskId);
		const status = result.isError === true ? "failed" : "completed";
		const settled = await port.store.settleTask({
			...(result.isError === true ? { errorCode: "tool_error" } : {}),
			nowMs: port.now(),
			outputMediaIds: result.outputMediaIds,
			resultArtifactPath: artifactPath,
			resultSummary: summarizeManagedResult(result),
			retryable: result.isError === true && input.sideEffect === "read_only",
			status,
			taskId,
		});
		if (settled !== undefined) {
			port.trackSummary(settled.row);
			port.notifyWaiters(taskId);
			if (settled.wonInline) resolveInlineGate({ kind: "settled", result });
			else port.getWakeup()?.enqueue(settled.row);
		}
	} catch (error) {
		if (isShutdownReconcileAbort(runtime.controller.signal)) {
			// Remote-survivable task stays `running` in SQLite for post-restart reconciliation.
			return;
		}
		const artifactPath = await port.artifacts.finalize(taskId);
		const message = error instanceof Error ? error.message : String(error);
		const isAborted = runtime.controller.signal.aborted;
		const status =
			isAborted && message === "task_timeout" ? "timed_out" : isAborted ? "cancelled" : "failed";
		const settled = await port.store.settleTask({
			errorCode:
				status === "timed_out"
					? "timeout"
					: status === "cancelled"
						? "cancelled"
						: "execution_failed",
			errorMessage: message,
			nowMs: port.now(),
			resultArtifactPath: artifactPath,
			retryable: status === "failed" && input.sideEffect === "read_only",
			status,
			taskId,
		});
		if (settled !== undefined) {
			port.trackSummary(settled.row);
			port.notifyWaiters(taskId);
			if (settled.wonInline) {
				resolveInlineGate({
					kind: "settled",
					result: { isError: true, output: [{ text: message, type: "text" }] },
				});
			} else {
				port.getWakeup()?.enqueue(settled.row);
			}
		}
	} finally {
		clearTimeout(runtime.timer);
		port.cleanupRuntime(taskId, runtime);
	}
}

export async function runManagedPluginTool(
	deps: {
		readonly executeManaged: (input: ExecuteManagedTaskInput) => Promise<ManagedTaskOutcome>;
		readonly resolveAuthChain: ((durableConversationId: string) => Promise<AuthChain>) | undefined;
		readonly resolveOriginRunId:
			| ((durableConversationId: string) => string | undefined)
			| undefined;
	},
	request: PluginToolTaskExecutionRequest,
): Promise<{
	readonly isError?: boolean;
	readonly output: ToolContentPart[];
}> {
	const durableConversationId = request.invocationContext.conversationId;
	if (durableConversationId === undefined || deps.resolveAuthChain === undefined) {
		request.releaseSemaphore();
		return {
			isError: true,
			output: [{ text: "Task manager requires an active conversation context", type: "text" }],
		};
	}
	const authChain = await deps.resolveAuthChain(durableConversationId);
	const driver: AgentTaskDriver =
		request.tool.source?.kind === "mcp" ? "mcp_detached" : "plugin_tool";
	const serverId = request.tool.source?.kind === "mcp" ? request.tool.source.id : undefined;

	let outcome: ManagedTaskOutcome;
	try {
		outcome = await deps.executeManaged({
			args: request.args,
			authChain,
			blockingMode:
				request.taskPolicy.blockingMode === "always_async" ? "always_async" : "auto_detach",
			cancelOnParentInterrupt: request.taskPolicy.cancelOnParentInterrupt,
			canonicalName: request.tool.name,
			driver,
			execute: async (signal, reporter) => {
				const invocationResult: PluginToolInvocationResult = await request.executeTool(
					signal,
					reporter,
				);
				if (!invocationResult.ok) {
					return {
						isError: true,
						output: [
							{
								text:
									invocationResult.reason === "permission_denied"
										? `Permission denied: ${invocationResult.permission}`
										: (invocationResult.message ?? invocationResult.reason),
								type: "text",
							},
						],
					};
				}
				return {
					output: [
						...invocationResult.result.content.map((part) => ({
							text: part.text,
							type: "text" as const,
						})),
						...(invocationResult.result.images ?? []).map((img) => ({
							data: img.data,
							mimeType: img.mimeType,
							type: "image" as const,
						})),
					],
				};
			},
			...(request.taskPolicy.inlineGraceMs === undefined
				? {}
				: { inlineGraceMs: request.taskPolicy.inlineGraceMs }),
			...(request.taskPolicy.maxTaskDurationMs === undefined
				? {}
				: { maxDurationMs: request.taskPolicy.maxTaskDurationMs }),
			originRunId: deps.resolveOriginRunId?.(durableConversationId),
			...(request.callId === undefined ? {} : { originToolCallId: request.callId }),
			ownerDurableConversationId: durableConversationId,
			releaseToolSemaphore: request.releaseSemaphore,
			replayPayload: { args: request.args, toolName: request.tool.name },
			...(serverId === undefined ? {} : { serverId }),
			sideEffect: request.taskPolicy.sideEffect,
			toolName: request.tool.modelName ?? request.tool.name,
			...(request.turnSignal === undefined ? {} : { turnSignal: request.turnSignal }),
			wakeupPolicy: request.taskPolicy.wakeupPolicy,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			isError: true,
			output: [{ text: `Tool ${request.tool.name} failed: ${message}`, type: "text" }],
		};
	}
	if (outcome.mode === "inline") {
		return {
			...(outcome.result.isError === true ? { isError: true } : {}),
			output: outcome.result.output,
		};
	}
	return { output: [{ text: JSON.stringify(outcome.handle), type: "text" }] };
}
