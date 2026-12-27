import type { AgentTaskSummary } from "@tsukaima/contracts";
import {
	ToolPolicyGate,
	type AgentSurface,
	type AuthChain,
	type DurableExtension,
	type TanStackConversationHost,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type {
	AuditEntry,
	PluginExternalJobDriverPort,
	PluginToolInvocationResult,
	ToolContentPart,
} from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import { createServerAuditSink } from "../services/auth-chain-factory.ts";
import type { GoalService } from "../services/goals/goal-service.ts";
import type { HookBus } from "../services/hook-bus.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PromptHookService } from "../services/prompt-hooks.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";
import { AgentTaskManager, type TaskReplayLauncher } from "../services/tasks/agent-task-manager.ts";
import { AgentTaskStore, toTaskSummary } from "../services/tasks/agent-task-store.ts";
import { ExternalJobPollDriver } from "../services/tasks/external-job-driver.ts";
import { renderActiveTasksContextXml } from "../services/tasks/task-auth.ts";
import { TaskOutputArtifacts } from "../services/tasks/task-output-artifacts.ts";
import { TaskRecoveryService } from "../services/tasks/task-recovery.ts";
import { TASK_TOOL_NAMES, createTaskToolsExtension } from "../services/tasks/task-tools.ts";
import { TaskWakeupDispatcher } from "../services/tasks/task-wakeup-dispatcher.ts";
import { resolveSessionIdForDurableConversation } from "./boot-storage.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

export interface LifecycleTaskRuntime {
	readonly activeTasksHint: (durableConversationId: string) => Promise<string | undefined>;
	readonly artifacts: TaskOutputArtifacts;
	readonly externalJobPort: PluginExternalJobDriverPort;
	readonly externalJobs: ExternalJobPollDriver;
	readonly manager: AgentTaskManager;
	readonly recovery: TaskRecoveryService;
	readonly store: AgentTaskStore;
	readonly toolsExtension: DurableExtension;
	readonly wakeup: TaskWakeupDispatcher;
}

function invocationToManagedResult(result: PluginToolInvocationResult): {
	readonly isError?: boolean;
	readonly output: ToolContentPart[];
} {
	if (!result.ok) {
		return {
			isError: true,
			output: [
				{
					text:
						result.reason === "permission_denied"
							? `Permission denied: ${result.permission}`
							: (result.message ?? result.reason),
					type: "text",
				},
			],
		};
	}
	return {
		output: [
			...result.result.content.map((part) => ({ text: part.text, type: "text" as const })),
			...(result.result.images ?? []).map((img) => ({
				data: img.data,
				mimeType: img.mimeType,
				type: "image" as const,
			})),
		],
	};
}

export function createLifecycleTaskRuntime(input: {
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly config: TsukaimaConfig;
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly goals: () => GoalService | undefined;
	readonly hooks: HookBus;
	readonly onInboxChanged?: (() => void) | undefined;
	readonly pluginHost: () => PluginHost;
	readonly promptHooks: PromptHookService;
	readonly runtimeLog: Logger;
	readonly sessionMessaging: () => SessionMessagingService;
	readonly turnAuth: TurnAuthTracker;
}): LifecycleTaskRuntime {
	const artifacts = new TaskOutputArtifacts({ dataDir: input.config.dataDir });
	const store = new AgentTaskStore({
		database: input.domainDatabase,
	});

	const resolveDynamicAuthChain = async (durableConversationId: string): Promise<AuthChain> => {
		const kind = await input.turnAuth.readConversationKind(durableConversationId);
		const surface: AgentSurface =
			kind === "workspace" ? "workspace" : kind === "goal" ? "goal" : "chat";
		return await input.turnAuth.buildAuthChain(durableConversationId, surface);
	};

	const wakeup = new TaskWakeupDispatcher({
		goalWakeup: {
			deliverTaskWakeup: async (arg) => {
				const goals = input.goals();
				if (goals !== undefined) await goals.deliverTaskWakeup(arg);
			},
		},
		logger: input.runtimeLog,
		promptHooks: input.promptHooks,
		sessionWakeup: {
			sendTaskWakeup: async (arg) => {
				await input.sessionMessaging().sendAgentMessage({
					deliveryMode: "follow-up",
					direction: "system",
					messageId: arg.messageId,
					requestId: arg.requestId,
					sessionId: arg.sessionId,
					source: "task-manager",
					text: arg.text,
				});
			},
		},
		store,
	});

	const manager = new AgentTaskManager({
		artifacts,
		audit: input.audit,
		logger: input.runtimeLog,
		onSessionHasActiveTasks: async (durableConversationId) => {
			await input.conversationHost()?.discoverTools(durableConversationId, TASK_TOOL_NAMES);
		},
		onTaskUpdated: (summary: AgentTaskSummary, previousStatus) => {
			if (summary.status === "waiting_input" || previousStatus === "waiting_input") {
				input.onInboxChanged?.();
			}
			input.hooks.emitDetached("agent_task.updated", {
				sessionId: summary.ownerSessionId,
				task: summary,
			});
		},
		resolveAuthChain: resolveDynamicAuthChain,
		resolveOriginRunId: (durableConversationId) =>
			input.conversationHost()?.activeOperationId(durableConversationId),
		store,
		wakeup,
	});

	// Register SEP-1686 MCP native task reconciler & remote cancellation
	manager.registerReconciler("mcp_native", {
		cancel: async (task) => {
			if (task.serverId === null || task.externalTaskId === null) return;
			await input.pluginHost().invokeRpc("mcp.tasks.cancel", {
				externalTaskId: task.externalTaskId,
				serverId: task.serverId,
			});
		},
		reconcile: async (task) => {
			if (task.serverId === null || task.externalTaskId === null) {
				return {
					code: "missing_mcp_ref",
					message: "Missing serverId or externalTaskId",
					status: "uncertain",
				};
			}
			const raw = (await input.pluginHost().invokeRpc("mcp.tasks.reconcile", {
				conversationId: task.ownerDurableConversationId,
				externalTaskId: task.externalTaskId,
				serverId: task.serverId,
			})) as {
				readonly message?: string;
				readonly result?: {
					readonly content?: readonly { readonly text: string }[];
					readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
					readonly isError?: boolean;
				};
				readonly status: "completed" | "failed" | "cancelled" | "input_required" | "running";
			};
			if (raw.status === "completed") {
				const output: ToolContentPart[] = [
					...(raw.result?.content ?? []).map((part) => ({
						text: part.text,
						type: "text" as const,
					})),
					...(raw.result?.images ?? []).map((img) => ({
						data: img.data,
						mimeType: img.mimeType,
						type: "image" as const,
					})),
				];
				return {
					result: { isError: raw.result?.isError === true, output },
					status: "completed",
				};
			}
			if (raw.status === "input_required") {
				return {
					inputRequest: { kind: "input", prompt: raw.message ?? "Remote MCP task requires input" },
					status: "waiting_input",
				};
			}
			if (raw.status === "running") return { message: raw.message, status: "running" };
			return { code: raw.status, message: raw.message, status: raw.status };
		},
	});

	// Register plugin_tool & mcp_detached admin replay launchers
	const createPluginReplayLauncher = (
		driver: "plugin_tool" | "mcp_detached",
	): TaskReplayLauncher => {
		return async ({ authChain, original, replayPayload }) => {
			const toolName =
				typeof replayPayload.toolName === "string"
					? replayPayload.toolName
					: original.canonicalName;
			const args =
				typeof replayPayload.args === "object" &&
				replayPayload.args !== null &&
				!Array.isArray(replayPayload.args)
					? (replayPayload.args as Record<string, unknown>)
					: {};
			const outcome = await manager.executeManaged({
				args,
				authChain,
				blockingMode: "always_async",
				canonicalName: original.canonicalName,
				driver,
				execute: async (signal, reporter) => {
					const res = await input.pluginHost().invokeTool(toolName, args, {
						conversationId: original.ownerDurableConversationId,
						signal,
						task: reporter,
					});
					return invocationToManagedResult(res);
				},
				maxDurationMs: original.maxDurationMs,
				ownerDurableConversationId: original.ownerDurableConversationId,
				parentTaskId: original.id,
				replayPayload,
				...(original.serverId === null ? {} : { serverId: original.serverId }),
				sideEffect: original.sideEffect,
				toolName: original.toolName,
				wakeupPolicy: original.wakeupPolicy,
			});
			const record = await store.getById(outcome.taskId);
			if (record === undefined) throw new Error(`Retried task ${outcome.taskId} not found`);
			return record;
		};
	};
	manager.registerReplayLauncher("plugin_tool", createPluginReplayLauncher("plugin_tool"));
	manager.registerReplayLauncher("mcp_detached", createPluginReplayLauncher("mcp_detached"));

	const externalJobs = new ExternalJobPollDriver({ logger: input.runtimeLog, manager });
	const recovery = new TaskRecoveryService({
		artifacts,
		logger: input.runtimeLog,
		manager,
		onWaitingInputCleared: input.onInboxChanged,
		store,
		wakeup,
	});
	const toolsExtension = createTaskToolsExtension({
		gate: new ToolPolicyGate({ audit: createServerAuditSink(input.audit) }),
		manager,
		resolveAuthChain: resolveDynamicAuthChain,
		resolveSessionId: (durableId) =>
			resolveSessionIdForDurableConversation(input.domainDatabase(), durableId),
	});

	const activeTasksHint = async (durableConversationId: string): Promise<string | undefined> => {
		const byId = new Map<string, AgentTaskSummary>();
		for (const item of manager.listActiveSummariesForDurableConversation(durableConversationId)) {
			byId.set(item.id, item);
		}
		const sessionId = await resolveSessionIdForDurableConversation(
			input.domainDatabase(),
			durableConversationId,
		);
		if (sessionId !== undefined) {
			const rows = await store.listTasks({
				limit: 8,
				sessionId,
				statuses: ["queued", "running", "waiting_input", "uncertain"],
			});
			for (const row of rows) {
				if (!byId.has(row.id)) byId.set(row.id, toTaskSummary(row));
			}
		}
		return renderActiveTasksContextXml([...byId.values()]);
	};

	const externalJobPort: PluginExternalJobDriverPort = {
		cancelTask: async (taskId, reason) => {
			try {
				await manager.cancelTask({ isAdminOverride: true, reason, taskId });
				return true;
			} catch {
				return false;
			}
		},
		getTask: async (taskId) => {
			const record = await store.getById(taskId);
			if (record === undefined) return undefined;
			return {
				createdAtMs: record.createdAtMs,
				errorMessage: record.errorMessage,
				externalTaskId: record.externalTaskId,
				id: record.id,
				resultSummary: record.resultSummary,
				status: record.status,
			};
		},
		registerJobKind: (spec) =>
			externalJobs.registerJobKind({
				...(spec.cancel === undefined ? {} : { cancel: spec.cancel }),
				kind: spec.kind,
				poll: async (externalTaskId, meta, signal) => {
					const verdict = await spec.poll(externalTaskId, meta, signal);
					if (verdict.status === "completed") {
						return {
							result: {
								output: verdict.output,
								...(verdict.outputMediaIds === undefined
									? {}
									: { outputMediaIds: verdict.outputMediaIds }),
								...(verdict.summary === undefined ? {} : { summary: verdict.summary }),
							},
							status: "completed",
						};
					}
					return verdict;
				},
			}),
		submitAndTrack: async (jobInput) => {
			const authChain = await resolveDynamicAuthChain(jobInput.ownerDurableConversationId);
			const outcome = await externalJobs.submitAndTrack({
				...jobInput,
				authChain,
				originRunId: input
					.conversationHost()
					?.activeOperationId(jobInput.ownerDurableConversationId),
			});
			return outcome.mode === "detached"
				? { handle: outcome.handle, mode: "detached", taskId: outcome.taskId }
				: { mode: "inline", taskId: outcome.taskId };
		},
	};

	return {
		activeTasksHint,
		artifacts,
		externalJobPort,
		externalJobs,
		manager,
		recovery,
		store,
		toolsExtension,
		wakeup,
	};
}
