import type {
	DeviceActionPolicyState,
	DeviceObservationResult,
	GoalEvent,
	GoalRecord,
} from "@tsukaima/contracts";
import type { TanStackConversationHost } from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import { DeviceGoalAdapter, type DeviceGoalPort } from "../services/goals/device-goal-adapter.ts";
import { GoalAdapterRegistry, WorkflowGoalAdapter } from "../services/goals/goal-adapter.ts";
import { GoalNotifier } from "../services/goals/goal-notifier.ts";
import { GoalRepository } from "../services/goals/goal-repository.ts";
import { GoalRunner, type GoalModelTurnPort } from "../services/goals/goal-runner.ts";
import { GoalService, type ExternalGoalEvent } from "../services/goals/goal-service.ts";
import type { HookBus } from "../services/hook-bus.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";

export interface GoalCoordinatorDeps {
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly hooks: HookBus;
	readonly pluginHost: () => PluginHost;
	readonly runtimeLog: Logger;
	readonly sessionMessaging: () => SessionMessagingService;
}

function createPluginDeviceGoalPort(pluginHost: () => PluginHost): DeviceGoalPort {
	return {
		async emergencyStop(targetId?: string): Promise<void> {
			await pluginHost().invokeRpc(
				"device-control.emergencyStop",
				targetId === undefined ? {} : { targetId },
			);
		},
		hasTarget(_targetId: string): boolean {
			return true;
		},
		async observe(targetId: string): Promise<DeviceObservationResult> {
			const res = await pluginHost().invokeRpc("device-control.goalObserve", { targetId });
			return res as DeviceObservationResult;
		},
		async stopActionPolicy(
			targetId: string,
			executionId?: string,
		): Promise<DeviceActionPolicyState | undefined> {
			const res = await pluginHost().invokeRpc("device-control.stopActionPolicy", {
				...(executionId === undefined ? {} : { executionId }),
				targetId,
			});
			return res as DeviceActionPolicyState | undefined;
		},
	};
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
	private readonly log: Logger;
	private disposeExternalEventHook: (() => void) | undefined;

	constructor(deps: GoalCoordinatorDeps) {
		this.log = deps.runtimeLog.child("tsukaima::server::goals");
		const repo = new GoalRepository(deps.domainDatabase);
		const adapters = new GoalAdapterRegistry();
		adapters.register(new WorkflowGoalAdapter());
		adapters.register(new DeviceGoalAdapter(() => createPluginDeviceGoalPort(deps.pluginHost)));

		const emitUpdate = (goal: GoalRecord, event?: GoalEvent): void => {
			deps.hooks.emitDetached("goal.updated", {
				...(event === undefined ? {} : { event }),
				goal,
			});
		};

		const notifier = new GoalNotifier({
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

		const modelPort: GoalModelTurnPort = {
			async runGoalTurn({ goal, prompt }) {
				const host = deps.conversationHost();
				if (host === undefined) {
					throw new Error("Conversation host is not ready");
				}
				const result = await host.submitBackgroundTurn({
					conversationId: goal.durableConversationId,
					kind: "proactive",
					prompt,
				});
				const reply =
					typeof result === "object" &&
					result !== null &&
					"reply" in result &&
					typeof (result as { reply?: unknown }).reply === "string"
						? (result as { reply: string }).reply
						: "GOAL_CONTINUE: Step executed.";
				return { text: reply };
			},
		};

		const runner = new GoalRunner({
			adapters,
			modelPort,
			notifier,
			onGoalUpdated: emitUpdate,
			repo,
		});

		this.service = new GoalService({
			adapters,
			notifier,
			onGoalUpdated: emitUpdate,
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

	async stop(): Promise<void> {
		this.disposeExternalEventHook?.();
		this.disposeExternalEventHook = undefined;
		await this.service.stop();
	}
}
