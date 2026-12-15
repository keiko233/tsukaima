import type { GoalBudget, GoalStatus, GoalUsage } from "@tsukaima/contracts";
import { TERMINAL_GOAL_STATUSES } from "@tsukaima/contracts";

export const GOAL_ALLOWED_TRANSITIONS: Readonly<Record<GoalStatus, ReadonlySet<GoalStatus>>> = {
	cancelled: new Set(),
	cancelling: new Set(["cancelled", "failed"]),
	completed: new Set(),
	failed: new Set(),
	needs_attention: new Set([
		"waiting",
		"running",
		"paused",
		"cancelling",
		"cancelled",
		"failed",
		"completed",
	]),
	paused: new Set(["running", "waiting", "cancelling", "cancelled", "completed"]),
	pending: new Set([
		"running",
		"waiting",
		"paused",
		"needs_attention",
		"cancelling",
		"cancelled",
		"failed",
	]),
	running: new Set([
		"running",
		"waiting",
		"paused",
		"needs_attention",
		"completed",
		"failed",
		"cancelling",
		"cancelled",
	]),
	waiting: new Set([
		"running",
		"waiting",
		"paused",
		"needs_attention",
		"completed",
		"failed",
		"cancelling",
		"cancelled",
	]),
};

export function canTransitionGoalStatus(from: GoalStatus, to: GoalStatus): boolean {
	if (from === to && !TERMINAL_GOAL_STATUSES.has(from)) return true;
	return GOAL_ALLOWED_TRANSITIONS[from].has(to);
}

export function assertGoalTransition(from: GoalStatus, to: GoalStatus): void {
	if (!canTransitionGoalStatus(from, to)) {
		throw new Error(`invalid_goal_transition:${from}->${to}`);
	}
}

export interface GoalBudgetCheckResult {
	readonly exhausted: boolean;
	readonly reason?: string;
}

export function evaluateGoalBudget(input: {
	readonly budget: GoalBudget;
	readonly createdAtMs: number;
	readonly lastHeartbeatAtMs?: number | undefined;
	readonly nowMs: number;
	readonly usage: GoalUsage;
}): GoalBudgetCheckResult {
	const { budget, usage, nowMs, createdAtMs, lastHeartbeatAtMs } = input;
	if (usage.modelTurns >= budget.maxModelTurns) {
		return { exhausted: true, reason: `max_model_turns_reached:${budget.maxModelTurns}` };
	}
	if (usage.actions >= budget.maxActions) {
		return { exhausted: true, reason: `max_actions_reached:${budget.maxActions}` };
	}
	if (budget.maxCostUsd !== undefined && usage.estimatedCostUsd >= budget.maxCostUsd) {
		return { exhausted: true, reason: `max_cost_reached:${budget.maxCostUsd}` };
	}
	const elapsedMs = Math.max(usage.wallTimeMs, nowMs - createdAtMs);
	if (elapsedMs >= budget.maxWallTimeMs) {
		return { exhausted: true, reason: `max_wall_time_reached:${budget.maxWallTimeMs}` };
	}
	if (lastHeartbeatAtMs !== undefined && nowMs - lastHeartbeatAtMs >= budget.maxIdleMs) {
		return { exhausted: true, reason: `max_idle_reached:${budget.maxIdleMs}` };
	}
	return { exhausted: false };
}
