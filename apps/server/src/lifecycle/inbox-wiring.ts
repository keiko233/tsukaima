import { goalStatusSchema, type GoalRecord } from "@tsukaima/contracts";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import type { ChannelRegistry } from "../services/channel-registry.ts";
import type { GoalService } from "../services/goals/goal-service.ts";
import type { HookBus } from "../services/hook-bus.ts";
import { InboxChangeNotifier } from "../services/inbox/inbox-notifier.ts";
import { InboxService } from "../services/inbox/inbox-service.ts";
import type { RealtimeRuntimePort } from "../services/realtime/realtime-runtime-port.ts";
import type { AgentTaskManager } from "../services/tasks/agent-task-manager.ts";
import type { AgentTaskStore } from "../services/tasks/agent-task-store.ts";
import type { UpgradePort } from "../services/upgrade-port.ts";

const INBOX_ADMIN_CALLER = {
	chatKind: "webui" as const,
	isAdmin: true,
	userId: "system:inbox",
};

const GOAL_LEAVING_ATTENTION_EVENTS = new Set([
	"resume_requested",
	"cancelled",
	"pause_requested",
	"human_intervened",
	"completed",
	"failed",
]);

export interface InboxWiringResult {
	readonly dispose: () => void;
	readonly inbox: InboxService;
	readonly notifyChanged: () => void;
}

export function createInboxWiring(input: {
	readonly channels: () => ChannelRegistry;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly goals: () => GoalService;
	readonly hooks: HookBus;
	readonly logger: Logger;
	readonly realtime: () => RealtimeRuntimePort | undefined;
	readonly taskManager: () => AgentTaskManager;
	readonly taskStore: () => AgentTaskStore;
	readonly upgrades: () => UpgradePort;
}): InboxWiringResult {
	const notifier = new InboxChangeNotifier({ hooks: input.hooks });
	const knownAttentionGoals = new Set<string>();

	const disposeGoalHook = input.hooks.on("goal.updated", (payload) => {
		if (typeof payload !== "object" || payload === null) return;
		const record = payload as {
			readonly event?: { readonly eventType?: unknown } | undefined;
			readonly goal?: { readonly id?: unknown; readonly status?: unknown } | undefined;
		};
		const id = typeof record.goal?.id === "string" ? record.goal.id : undefined;
		const parsedStatus = goalStatusSchema.safeParse(record.goal?.status);
		if (id === undefined || !parsedStatus.success) return;
		const wasAttention = knownAttentionGoals.has(id);
		const isAttention = parsedStatus.data === "needs_attention";
		if (isAttention) knownAttentionGoals.add(id);
		else knownAttentionGoals.delete(id);
		const eventType =
			typeof record.event?.eventType === "string" ? record.event.eventType : undefined;
		if (
			wasAttention !== isAttention ||
			(eventType !== undefined && GOAL_LEAVING_ATTENTION_EVENTS.has(eventType))
		) {
			notifier.notify();
		}
	});

	const inbox = new InboxService({
		logger: input.logger,
		ports: {
			channels: {
				get: (channelId) => input.channels().get(channelId),
			},
			database: input.database,
			goals: {
				listNeedsAttention: (): readonly GoalRecord[] =>
					input.goals().listGoals(INBOX_ADMIN_CALLER, {
						limit: 200,
						status: "needs_attention",
					}),
			},
			realtime: {
				listSessions: () => input.realtime()?.listSessions() ?? [],
			},
			tasks: {
				hasLiveInputWaiter: (taskId) => input.taskManager().hasLiveInputWaiter(taskId),
				listWaitingInput: () =>
					input.taskStore().listTasks({
						limit: 200,
						statuses: ["waiting_input"],
					}),
			},
			upgrades: {
				status: () => input.upgrades().status(),
			},
		},
	});

	return {
		dispose: () => {
			disposeGoalHook();
			notifier.dispose();
		},
		inbox,
		notifyChanged: () => notifier.notify(),
	};
}
