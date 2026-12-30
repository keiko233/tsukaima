import type { GoalCheckpoint, GoalRecord } from "@tsukaima/contracts";
import { goalNotebookPromptLines, type GoalNotebookInfo } from "./goal-notebook-prompt.ts";
import type { GoalStepTraceInput } from "./goal-step-trace.ts";

export interface GoalStepUsageDelta {
	readonly fastPathStepsDelta?: number | undefined;
	readonly fastPathTurnsDelta?: number | undefined;
	/** Set false when an outcome parked before invoking the planner model. */
	readonly modelTurnUsed?: boolean | undefined;
}

export type GoalStepOutcome = GoalStepUsageDelta &
	(
		| {
				readonly actionsDelta?: number | undefined;
				readonly activeExecutionId?: string | null | undefined;
				readonly checkpoint?: GoalCheckpoint | undefined;
				readonly costDeltaUsd?: number | undefined;
				readonly kind: "continue";
				readonly nextRunAfterMs?: number | undefined;
				readonly stage?: string | undefined;
				readonly stagnantObservations?: number | undefined;
				readonly summary?: string | undefined;
		  }
		| {
				readonly actionsDelta?: number | undefined;
				readonly activeExecutionId?: string | null | undefined;
				readonly checkpoint?: GoalCheckpoint | undefined;
				readonly costDeltaUsd?: number | undefined;
				readonly kind: "wait";
				readonly stagnantObservations?: number | undefined;
				readonly nextRunAfterMs?: number | undefined;
				readonly reason: string;
				readonly stage?: string | undefined;
		  }
		| {
				readonly actionsDelta?: number | undefined;
				readonly checkpoint?: GoalCheckpoint | undefined;
				readonly costDeltaUsd?: number | undefined;
				readonly kind: "complete";
				readonly summary: string;
		  }
		| {
				readonly actionsDelta?: number | undefined;
				readonly checkpoint?: GoalCheckpoint | undefined;
				readonly costDeltaUsd?: number | undefined;
				readonly kind: "needs_attention";
				readonly reason: string;
				readonly stagnantObservations?: number | undefined;
		  }
		| {
				readonly actionsDelta?: number | undefined;
				readonly checkpoint?: GoalCheckpoint | undefined;
				readonly costDeltaUsd?: number | undefined;
				readonly kind: "pause";
				readonly reason: string;
		  }
		| {
				readonly actionsDelta?: number | undefined;
				readonly checkpoint?: GoalCheckpoint | undefined;
				readonly costDeltaUsd?: number | undefined;
				readonly kind: "fail";
				readonly reason: string;
		  }
	);

export interface GoalTurnImage {
	readonly data: string;
	readonly mimeType: string;
}

export interface GoalStepContext {
	readonly goal: GoalRecord;
	/** Set per step only when the model can actually use this Goal's notebook tools. */
	readonly notebook?: GoalNotebookInfo | undefined;
	readonly pendingMessages: readonly string[];
	readonly pendingWakeups?: readonly string[] | undefined;
	readonly persistCheckpoint?: ((checkpoint: GoalCheckpoint) => boolean) | undefined;
	readonly runModelTurn: (
		prompt: string,
		options?: { readonly images?: readonly GoalTurnImage[] },
	) => Promise<{ readonly text: string }>;
	readonly signal: AbortSignal;
	readonly traceStep?: ((input: GoalStepTraceInput) => void) | undefined;
	/** Model tool calls started so far in this step; lets an adapter tell a cut-off turn from a finished one. */
	readonly toolCallsThisStep?: (() => number) | undefined;
}

export interface GoalExternalEvent {
	readonly detail: string;
	readonly executionId?: string | undefined;
	readonly goalId?: string | undefined;
	readonly idempotencyKey?: string | undefined;
	readonly kind:
		| "watcher.triggered"
		| "human.intervened"
		| "action_policy.status"
		| "autopilot.status"
		| "node.disconnected"
		| "job.completed"
		| "custom";
	readonly payload?: Record<string, unknown> | undefined;
	readonly targetId?: string | undefined;
}

export interface GoalAdapter {
	readonly kind: string;
	executeStep(context: GoalStepContext): Promise<GoalStepOutcome>;
	onPause?(goal: GoalRecord, reason: string): Promise<void>;
	onStop?(goal: GoalRecord, emergency: boolean, reason: string): Promise<void>;
}

export class GoalAdapterRegistry {
	private readonly adapters = new Map<string, GoalAdapter>();

	register(adapter: GoalAdapter): void {
		this.adapters.set(adapter.kind, adapter);
	}

	get(kind: string): GoalAdapter | undefined {
		return this.adapters.get(kind);
	}

	listKinds(): readonly string[] {
		return [...this.adapters.keys()];
	}
}

const GOAL_WAIT_DIRECTIVE = /^GOAL_WAIT(?:\((\d+)(ms|s|m|h)\))?:/iu;
const MAX_GOAL_WAIT_DELAY_MS = 3_600_000;
const WAIT_UNIT_MS: Readonly<Record<string, number>> = {
	h: 3_600_000,
	m: 60_000,
	ms: 1,
	s: 1_000,
};

/**
 * Parses a `GOAL_WAIT:` or `GOAL_WAIT(<N>(ms|s|m|h)):` reply prefix.
 * Bare `GOAL_WAIT:` leaves `nextRunAfterMs` undefined so callers keep relying on external
 * wakeups and `maxIdleMs`; explicit delays schedule a bounded self-recheck.
 */
export function parseGoalWaitDirective(
	text: string,
): { readonly nextRunAfterMs?: number | undefined; readonly reason: string } | undefined {
	const match = GOAL_WAIT_DIRECTIVE.exec(text);
	if (match === null) return undefined;
	const reason = text.slice(match[0].length).trim() || "waiting_for_event";
	const rawAmount = match[1];
	const rawUnit = match[2]?.toLowerCase();
	if (rawAmount === undefined || rawUnit === undefined) {
		return { reason };
	}
	const amount = Number.parseInt(rawAmount, 10);
	const multiplier = WAIT_UNIT_MS[rawUnit];
	if (!Number.isFinite(amount) || amount <= 0 || multiplier === undefined) {
		return { reason };
	}
	return {
		nextRunAfterMs: Math.min(MAX_GOAL_WAIT_DELAY_MS, amount * multiplier),
		reason,
	};
}

/**
 * Default non-device Goal adapter for generic long-running workflows (e.g., research,
 * periodic checks, multi-step coordination, post-download processing).
 */
export class WorkflowGoalAdapter implements GoalAdapter {
	readonly kind = "workflow";

	async executeStep(context: GoalStepContext): Promise<GoalStepOutcome> {
		const steerBlock =
			context.pendingMessages.length === 0
				? ""
				: `\nRecent user instructions:\n${context.pendingMessages.map((m) => `- ${m}`).join("\n")}`;
		const wakeupBlock =
			context.pendingWakeups === undefined || context.pendingWakeups.length === 0
				? ""
				: `\nWakeup events since last step:\n${context.pendingWakeups.map((w) => `- ${w}`).join("\n")}`;
		const constraintsBlock =
			context.goal.constraints.length === 0
				? ""
				: `\nConstraints:\n${context.goal.constraints.map((c) => `- ${c}`).join("\n")}`;
		const prompt = [
			`You are executing a long-running Tsukaima Goal (id=${context.goal.id}, adapter=workflow).`,
			`Objective: ${context.goal.objective}`,
			`Current stage: ${context.goal.stage}`,
			`Turn ${context.goal.usage.modelTurns + 1}/${context.goal.budget.maxModelTurns}`,
			`Tooling notes: Goal sessions do not have admin_host, sandbox_*, coding, or chat-only tools (such as history_search). Use tool_search to load deferred MCP tools before falling back to device_exec, and prefer MCP tools over shell workarounds or direct SQLite polling of service databases.`,
			constraintsBlock,
			wakeupBlock,
			steerBlock,
			...goalNotebookPromptLines(context),
			`Reply with a concise progress update. Prefix with "GOAL_DONE:" when complete, "GOAL_WAIT(<delay>):" (e.g. "GOAL_WAIT(60s):" or "GOAL_WAIT(5m):") when polling an external job without automatic wakeup, "GOAL_WAIT:" only when waiting for an explicit external event or watcher, or "GOAL_ATTENTION:" if user input is needed.`,
		]
			.filter((part) => part.length > 0)
			.join("\n");

		const reply = await context.runModelTurn(prompt);
		const text = reply.text.trim();
		if (text.startsWith("GOAL_DONE:")) {
			return { kind: "complete", summary: text.slice("GOAL_DONE:".length).trim() || text };
		}
		if (text.startsWith("GOAL_ATTENTION:")) {
			return {
				kind: "needs_attention",
				reason: text.slice("GOAL_ATTENTION:".length).trim() || text,
			};
		}
		const waitDirective = parseGoalWaitDirective(text);
		if (waitDirective !== undefined) {
			return {
				kind: "wait",
				...(waitDirective.nextRunAfterMs === undefined
					? {}
					: { nextRunAfterMs: waitDirective.nextRunAfterMs }),
				reason: waitDirective.reason,
			};
		}
		if (context.goal.stopPolicy.mode === "open_ended") {
			return {
				kind: "continue",
				nextRunAfterMs: 2_000,
				stage: "working",
				summary: text.slice(0, 512),
			};
		}
		return { kind: "complete", summary: text.slice(0, 512) || "completed" };
	}
}
