import type { GoalEvent, GoalEventType, GoalRecord } from "@tsukaima/contracts";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";
import type { GoalRepository } from "./goal-repository.ts";

export const HIGH_SIGNAL_GOAL_EVENTS: ReadonlySet<GoalEventType> = new Set([
	"completed",
	"failed",
	"cancelled",
	"needs_attention",
	"human_intervened",
	"budget_exhausted",
]);

export interface GoalParentNotificationPayload {
	readonly eventSeq: number;
	readonly eventType: GoalEventType;
	readonly goalId: string;
	readonly message: string;
	readonly parentSessionId: string;
	readonly requestId: string;
	readonly terminal: boolean;
}

export interface GoalParentNotifierPort {
	notifyParent(payload: GoalParentNotificationPayload): Promise<void>;
}

const DEFAULT_MIN_NOTIFY_INTERVAL_MS = 5_000;

export class GoalNotifier {
	private readonly minNotifyIntervalMs: number;
	private readonly onError: ((error: unknown, requestId: string) => void) | undefined;
	private readonly port: GoalParentNotifierPort | undefined;
	private readonly repo: GoalRepository;
	private readonly sentRequestIds = new Set<string>();

	constructor(options: {
		readonly minNotifyIntervalMs?: number | undefined;
		readonly onError?: ((error: unknown, requestId: string) => void) | undefined;
		readonly port?: GoalParentNotifierPort | undefined;
		readonly repo: GoalRepository;
	}) {
		this.repo = options.repo;
		this.port = options.port;
		this.minNotifyIntervalMs = options.minNotifyIntervalMs ?? DEFAULT_MIN_NOTIFY_INTERVAL_MS;
		this.onError = options.onError;
	}

	async maybeNotify(goal: GoalRecord, event: GoalEvent): Promise<boolean> {
		if (this.port === undefined || goal.parentSessionId === null) return false;
		if (!HIGH_SIGNAL_GOAL_EVENTS.has(event.eventType)) return false;

		const isTerminal =
			event.eventType === "completed" ||
			event.eventType === "failed" ||
			event.eventType === "cancelled" ||
			TERMINAL_GOAL_STATUSES.has(goal.status);

		if (isTerminal && goal.notificationState.terminalNotified) return false;
		if (event.seq <= goal.notificationState.lastNotifiedEventSeq) return false;

		const nowMs = Date.now();
		if (
			!isTerminal &&
			goal.notificationState.lastNotifiedAtMs !== undefined &&
			nowMs - goal.notificationState.lastNotifiedAtMs < this.minNotifyIntervalMs
		) {
			return false;
		}

		const requestId = `goal-notify:${goal.id}:${isTerminal ? "terminal" : event.seq}`;
		if (this.sentRequestIds.has(requestId)) return false;
		this.sentRequestIds.add(requestId);

		const message = formatGoalNotification(goal, event);
		try {
			await this.port.notifyParent({
				eventSeq: event.seq,
				eventType: event.eventType,
				goalId: goal.id,
				message,
				parentSessionId: goal.parentSessionId,
				requestId,
				terminal: isTerminal,
			});
		} catch (error) {
			// Allow a later high-signal event or recovery pass to retry the same notification.
			this.sentRequestIds.delete(requestId);
			this.onError?.(error, requestId);
			throw error;
		}

		this.repo.transition(goal.id, goal.version, {
			notificationState: {
				lastNotifiedAtMs: nowMs,
				lastNotifiedEventSeq: event.seq,
				terminalNotified: goal.notificationState.terminalNotified || isTerminal,
			},
		});
		return true;
	}
}

export function formatGoalNotification(goal: GoalRecord, event: GoalEvent): string {
	const header = `[Goal ${goal.id}] ${goal.title} (${goal.status})`;
	const failureFirst =
		event.eventType === "needs_attention" ||
		event.eventType === "failed" ||
		event.eventType === "budget_exhausted";
	const detail =
		(failureFirst
			? (goal.failureReason ?? goal.checkpoint.lastReason ?? goal.summary)
			: (goal.summary ?? goal.failureReason ?? goal.checkpoint.lastReason)) ??
		(typeof event.payload.reason === "string" ? event.payload.reason : undefined);
	const body = detail === undefined ? `Event: ${event.eventType}` : `${event.eventType}: ${detail}`;
	const toolCalls = event.payload.toolCalls;
	const ranMs = event.payload.ranMs;
	const progress =
		typeof toolCalls === "number" && toolCalls > 0
			? `\nThe Goal turn was still issuing tool calls (${toolCalls} observed${
					typeof ranMs === "number" ? ` over ${Math.round(ranMs / 1_000)}s` : ""
				}) before it timed out, so the executor was running, not dead. The last action's outcome is unknown: inspect the screen before repeating it. goal_status shows the recent events.`
			: "";
	// `modelTurns` counts whole agentic turns, each of which may issue dozens of tool calls; say so
	// explicitly so the parent does not read "1 turn" as "1 action".
	const usage = `\nUsage: ${goal.usage.modelTurns} model turn(s), ${goal.usage.toolCalls} tool call(s) in total, ${Math.round(goal.usage.wallTimeMs / 1_000)}s. A turn is many tool calls, not one action.`;
	return `${header}\n${body}${progress}${usage}\n(System notification only — do not spawn another autonomous loop unless the user asks.)`;
}
