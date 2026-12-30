import type {
	DeviceActionPolicyState,
	DeviceObservationResult,
	GoalEvent,
	GoalRecord,
} from "@tsukaima/contracts";
import {
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_GOAL_OBSERVE_RPC,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_STOP_ACTION_POLICY_RPC,
} from "@tsukaima/contracts";
import type { TanStackConversationHost } from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { readRuntimeSettingsSync } from "../runtime-settings.ts";
import { DeviceGoalAdapter, type DeviceGoalPort } from "../services/goals/device-goal-adapter.ts";
import {
	createFastPathDeviceGoalPort,
	raceWithTimeoutAndSignal,
	type FastPathDeviceGoalPort,
	type FastPathPortOptions,
} from "../services/goals/fast-path-port-wiring.ts";
import { createFastDecisionModelPort } from "../services/goals/fast-decision-model-port.ts";
import { GoalAdapterRegistry, WorkflowGoalAdapter } from "../services/goals/goal-adapter.ts";
import { runGoalHostTurn } from "../services/goals/goal-host-turn.ts";
import {
	GoalNotebookWriter,
	isGoalNotebookLogStatus,
} from "../services/goals/goal-notebook-writer.ts";
import {
	PostGoalConsolidator,
	isPostGoalTerminalStatus,
} from "../services/goals/post-goal-consolidator.ts";
import { GoalNotifier } from "../services/goals/goal-notifier.ts";
import {
	DEFAULT_GOAL_NOTEBOOK_NUDGE_TOOL_CALLS,
	GoalNotebookNudger,
} from "../services/goals/goal-notebook-nudger.ts";
import { GoalRepository } from "../services/goals/goal-repository.ts";
import {
	GoalRunner,
	type GoalModelTurnPort,
	type GoalRunnerOptions,
	type GoalTargetLeasePort,
} from "../services/goals/goal-runner.ts";
import { GoalService, type ExternalGoalEvent } from "../services/goals/goal-service.ts";
import { goalStepModelTraceFields } from "../services/goals/goal-step-trace.ts";
import { GoalToolActivityBus } from "../services/goals/goal-tool-activity.ts";
import { GoalLiveSessionPool } from "../services/goals/live-device-goal-pool.ts";
import { runLiveDeviceGoalTurn } from "../services/goals/live-device-goal-turn.ts";
import { McpGoalAdapter } from "../services/goals/mcp-goal-adapter.ts";
import {
	PipelineGoalAdapter,
	type GoalPipelineToolPort,
} from "../services/goals/pipeline/pipeline-adapter.ts";
import { createPluginHostRealtimeBroker } from "../services/realtime/realtime-plugin-broker.ts";
import type { HookBus } from "../services/hook-bus.ts";
import type { MemoryService } from "../services/memory-service.ts";
import type { ModelRoleResolver } from "../services/model-role-routing.ts";
import type { NotebookPatchedEvent } from "../services/memory/types.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";
import { createGoalNotebookWriterPort } from "./goal-notebook-writer-port.ts";
import { isDeviceControlTool } from "./goal-shell-guard.ts";

export interface GoalCoordinatorDeps {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly hooks: HookBus;
	readonly memory: () => MemoryService | undefined;
	readonly modelRoleResolver: Pick<ModelRoleResolver, "resolve">;
	readonly resolveNotebook?: GoalRunnerOptions["resolveNotebook"];
	readonly onGoalSessionStarted?: ((goal: GoalRecord) => Promise<void> | void) | undefined;
	readonly pipelineToolPort?: GoalPipelineToolPort | undefined;
	readonly pluginHost: () => PluginHost;
	readonly runtimeLog: Logger;
	readonly sessionMessaging: () => SessionMessagingService;
	readonly targetLease?: GoalTargetLeasePort | undefined;
}

export interface GoalUpdateSinkDeps {
	readonly consolidator?: Pick<PostGoalConsolidator, "maybeConsolidateOutcome"> | undefined;
	readonly hooks: Pick<HookBus, "emitDetached">;
	readonly log: Logger;
	readonly writer?: Pick<GoalNotebookWriter, "maybeWriteFallbackLog"> | undefined;
}

/**
 * The single Goal update sink. Every transition fans out through here; settled statuses also
 * schedule the terminal notebook fallback without delaying the transition itself.
 */
export function createGoalUpdateSink(
	deps: GoalUpdateSinkDeps,
): (goal: GoalRecord, event?: GoalEvent) => void {
	return (goal, event) => {
		deps.hooks.emitDetached("goal.updated", {
			...(event === undefined ? {} : { event }),
			goal,
		});
		if (deps.writer !== undefined && isGoalNotebookLogStatus(goal.status)) {
			void deps.writer.maybeWriteFallbackLog(goal).catch((error: unknown) => {
				deps.log.warn("goal notebook fallback log failed", {
					error: error instanceof Error ? error.message : String(error),
					goalId: goal.id,
					status: goal.status,
				});
			});
		}
		if (deps.consolidator !== undefined && isPostGoalTerminalStatus(goal.status)) {
			void deps.consolidator.maybeConsolidateOutcome(goal).catch((error: unknown) => {
				deps.log.warn("post-goal outcome consolidation failed", {
					error: error instanceof Error ? error.message : String(error),
					goalId: goal.id,
					status: goal.status,
				});
			});
		}
	};
}

const DEFAULT_OBSERVE_TIMEOUT_MS = 30_000;
const DEFAULT_HAS_TARGET_TIMEOUT_MS = 10_000;

export interface PluginDeviceGoalPortOptions extends FastPathPortOptions {
	readonly hasTargetTimeoutMs?: number | undefined;
	readonly observeTimeoutMs?: number | undefined;
}

export function createPluginDeviceGoalPort(
	pluginHost: () => PluginHost,
	options?: PluginDeviceGoalPortOptions,
): FastPathDeviceGoalPort {
	const observeTimeoutMs = Math.max(1, options?.observeTimeoutMs ?? DEFAULT_OBSERVE_TIMEOUT_MS);
	const hasTargetTimeoutMs = Math.max(
		1,
		options?.hasTargetTimeoutMs ?? DEFAULT_HAS_TARGET_TIMEOUT_MS,
	);
	const basePort: DeviceGoalPort = {
		async emergencyStop(targetId?: string): Promise<void> {
			await pluginHost().invokeRpc(DEVICE_EMERGENCY_STOP_RPC, {
				clearWatchers: true,
				...(targetId === undefined ? {} : { targetId }),
			});
		},
		async hasTarget(targetId: string): Promise<boolean> {
			try {
				const snapshot = (await raceWithTimeoutAndSignal(
					pluginHost().invokeRpc(DEVICE_SNAPSHOT_RPC, {}),
					hasTargetTimeoutMs,
					`device_has_target_timeout:${hasTargetTimeoutMs}ms`,
				)) as
					| {
							readonly enabled?: boolean;
							readonly nodes?: readonly {
								readonly targets?: readonly { readonly targetId?: string }[];
							}[];
					  }
					| undefined;
				if (snapshot?.enabled === false || !Array.isArray(snapshot?.nodes)) return false;
				return snapshot.nodes.some(
					(node) =>
						Array.isArray(node.targets) &&
						node.targets.some(
							(target: { readonly targetId?: string }) => target.targetId === targetId,
						),
				);
			} catch {
				return false;
			}
		},
		async observe(
			targetId: string,
			signal?: AbortSignal,
			conversationId?: string,
		): Promise<DeviceObservationResult & { readonly mediaId?: string }> {
			const res = await raceWithTimeoutAndSignal(
				pluginHost().invokeRpc(DEVICE_GOAL_OBSERVE_RPC, {
					...(conversationId === undefined ? {} : { conversationId }),
					targetId,
				}),
				observeTimeoutMs,
				`device_observe_timeout:${observeTimeoutMs}ms`,
				signal,
			);
			return res as DeviceObservationResult & { readonly mediaId?: string };
		},
		async stopActionPolicy(
			targetId: string,
			executionId?: string,
		): Promise<DeviceActionPolicyState | undefined> {
			const res = await pluginHost().invokeRpc(DEVICE_STOP_ACTION_POLICY_RPC, {
				...(executionId === undefined ? {} : { executionId }),
				targetId,
			});
			return res as DeviceActionPolicyState | undefined;
		},
	};
	return createFastPathDeviceGoalPort(basePort, pluginHost, options);
}

function isExternalGoalEvent(payload: unknown): payload is ExternalGoalEvent {
	if (typeof payload !== "object" || payload === null) return false;
	const kind = (payload as { kind?: unknown }).kind;
	return (
		kind === "watcher.triggered" ||
		kind === "human.intervened" ||
		kind === "action_policy.status" ||
		kind === "autopilot.status" ||
		kind === "node.disconnected"
	);
}

/**
 * Coordinates the Goal execution surface lifecycle without coupling Goal domain services
 * to the root TsukaimaLifecycle composition class.
 */
export class LifecycleGoalCoordinator {
	readonly service: GoalService;
	/** Fed by the dynamic plugin-tool bridge; lets the runner see tool calls inside a step. */
	readonly toolActivity = new GoalToolActivityBus();
	readonly notebookNudger: GoalNotebookNudger;
	private readonly liveSessionPool = new GoalLiveSessionPool();
	private readonly log: Logger;
	private disposeExternalEventHook: (() => void) | undefined;

	constructor(deps: GoalCoordinatorDeps) {
		this.log = deps.runtimeLog.child("tsukaima::server::goals");
		const repo = new GoalRepository(deps.domainDatabase);
		const adapters = new GoalAdapterRegistry();
		adapters.register(new WorkflowGoalAdapter());
		adapters.register(new McpGoalAdapter());
		adapters.register(
			new PipelineGoalAdapter({
				toolPort: deps.pipelineToolPort ?? {
					async invokeTool({ args, conversationId, goal, signal, toolName }) {
						if (
							isDeviceControlTool(toolName) &&
							!goal.allowedCapabilities.includes("device.control")
						) {
							return { error: "device_control_not_allowed", ok: false, output: undefined };
						}
						const result = await deps.pluginHost().invokeTool(toolName, args, {
							channelId: "goal",
							chatKind: "goal",
							conversationId,
							isAdmin: goal.ownerIsAdmin,
							signal,
							...(goal.ownerUserId === null ? {} : { userId: goal.ownerUserId }),
						});
						if (!result.ok) {
							return { error: result.reason, ok: false, output: undefined };
						}
						const text = result.result.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.join("")
							.trim();
						let output: unknown = result.result;
						if (text.length > 0) {
							try {
								output = JSON.parse(text) as unknown;
							} catch {
								output = text;
							}
						}
						return { ok: true, output };
					},
				},
			}),
		);
		adapters.register(
			new DeviceGoalAdapter(() => createPluginDeviceGoalPort(deps.pluginHost), {
				decisionModels: createFastDecisionModelPort({
					pluginHost: deps.pluginHost,
					roles: deps.modelRoleResolver,
				}),
			}),
		);
		this.notebookNudger = new GoalNotebookNudger({
			activity: this.toolActivity,
			audit: deps.audit,
			threshold: () =>
				readRuntimeSettingsSync(deps.domainDatabase()).goalNotebookNudgeToolCalls ??
				DEFAULT_GOAL_NOTEBOOK_NUDGE_TOOL_CALLS,
		});

		const notebookPort = createGoalNotebookWriterPort({
			audit: deps.audit,
			database: deps.domainDatabase,
			log: this.log.child("notebook"),
			memory: deps.memory,
		});
		const writer = new GoalNotebookWriter(notebookPort);
		const consolidator = new PostGoalConsolidator(notebookPort);
		const updateSink = createGoalUpdateSink({
			consolidator,
			hooks: deps.hooks,
			log: this.log,
			writer,
		});
		const emitUpdate = (goal: GoalRecord, event?: GoalEvent): void => {
			if (goal.status !== "running") {
				this.notebookNudger.forget(goal.durableConversationId);
				void this.liveSessionPool.evictGoal(goal.id, `goal_${goal.status}`).catch(() => undefined);
			}
			updateSink(goal, event);
		};

		const notifier = new GoalNotifier({
			onError: (error, requestId) => {
				this.log.warn("goal notification failed", {
					error: error instanceof Error ? error.message : String(error),
					requestId,
				});
			},
			port: {
				async notifyParent({ message, parentSessionId, requestId }) {
					await deps.sessionMessaging().sendAgentMessage({
						deliveryMode: "follow-up",
						direction: "system",
						requestId,
						sessionId: parentSessionId,
						source: "session-tool",
						text: message,
					});
				},
			},
			repo,
		});

		const liveSessionPool = this.liveSessionPool;
		const liveBroker = createPluginHostRealtimeBroker(deps.pluginHost);
		const modelPort: GoalModelTurnPort = {
			async runGoalTurn({ goal, images, prompt, signal, traceStep }) {
				const host = deps.conversationHost();
				if (host === undefined) {
					throw new Error("Conversation host is not ready");
				}
				if (
					goal.adapterKind === "device" &&
					readRuntimeSettingsSync(deps.domainDatabase()).deviceGoalLiveEnabled === true
				) {
					const liveOutcome = await runLiveDeviceGoalTurn({
						broker: liveBroker,
						goal,
						host,
						...(images === undefined || images.length === 0 ? {} : { images }),
						modelRoleResolver: deps.modelRoleResolver,
						prompt,
						sessionPool: liveSessionPool,
						signal,
						...(deps.targetLease === undefined ? {} : { targetLease: deps.targetLease }),
						...(traceStep === undefined ? {} : { traceStep }),
					});
					if (liveOutcome.kind === "completed") return { text: liveOutcome.text };
				}
				const chatStartedAtMs = Date.now();
				const chatResolved = await deps.modelRoleResolver
					.resolve("chat.reply")
					.catch(() => undefined);
				const chatTraceTarget =
					chatResolved === undefined
						? undefined
						: { ...chatResolved.target, source: chatResolved.source };
				try {
					const reply = await runGoalHostTurn(host, {
						goal,
						...(images === undefined || images.length === 0 ? {} : { images }),
						prompt,
						signal,
					});
					traceStep?.({
						durationMs: Math.max(0, Date.now() - chatStartedAtMs),
						kind: "decision",
						...goalStepModelTraceFields("chat", chatTraceTarget),
						ok: true,
						source: "planner",
						summary: "Planner chat.reply turn completed",
					});
					return reply;
				} catch (error) {
					traceStep?.({
						durationMs: Math.max(0, Date.now() - chatStartedAtMs),
						errorCode: "chat_turn_failed",
						kind: "decision",
						...goalStepModelTraceFields("chat", chatTraceTarget),
						ok: false,
						source: "planner",
						summary: "Planner chat.reply turn failed",
					});
					throw error;
				}
			},
		};

		const runner = new GoalRunner({
			adapters,
			audit: deps.audit,
			modelPort,
			notifier,
			onGoalUpdated: emitUpdate,
			onStepError: (goalId, reason) => {
				this.log.warn("goal step error", { goalId, reason });
			},
			onSettledGoal: async (goal) => {
				await writer.maybeWriteFallbackLog(goal);
				await consolidator.maybeConsolidateOutcome(goal);
			},
			repo,
			resolveNotebook: deps.resolveNotebook,
			subscribeToolActivity: (durableConversationId, listener) =>
				this.toolActivity.subscribe(durableConversationId, listener),
			...(deps.targetLease === undefined ? {} : { targetLease: deps.targetLease }),
		});

		this.service = new GoalService({
			adapters,
			notifier,
			onGoalUpdated: emitUpdate,
			onSessionStarted: deps.onGoalSessionStarted,
			repo,
			runner,
		});

		this.disposeExternalEventHook = deps.hooks.on("goal.external_event", (payload) => {
			if (!isExternalGoalEvent(payload)) return;
			return this.service.handleExternalEvent(payload).catch((error: unknown) => {
				this.log.warn("goal external event handling failed", {
					error: error instanceof Error ? error.message : String(error),
					kind: payload.kind,
				});
			});
		});
	}

	async start(): Promise<void> {
		try {
			const recovered = await this.service.start();
			if (recovered.length > 0) {
				this.log.info("recovered goals on startup", { count: recovered.length });
			}
		} catch (error) {
			this.log.warn("goal startup recovery failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	consumeNudge(durableConversationId: string): string | undefined {
		return this.notebookNudger.consumeNudge(durableConversationId);
	}

	noteNotebookPatched(event: NotebookPatchedEvent): void {
		this.notebookNudger.noteNotebookPatched(`goal:${event.goalId}`);
	}

	async stop(): Promise<void> {
		this.disposeExternalEventHook?.();
		this.disposeExternalEventHook = undefined;
		this.notebookNudger.dispose();
		await this.service.stop();
		await this.liveSessionPool.shutdown().catch(() => undefined);
	}
}
