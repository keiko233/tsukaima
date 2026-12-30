import {
	type GoalAdapter,
	type GoalStepContext,
	type GoalStepOutcome,
	parseGoalWaitDirective,
} from "./goal-adapter.ts";
import { goalNotebookPromptLines } from "./goal-notebook-prompt.ts";

/**
 * Literature Basis:
 * - MCP-Zero (arXiv:2506.01056): Chat keeps deferred lazy MCP discovery to save prefix tokens,
 *   while this dedicated Goal adapter eagerly promotes permitted MCP tools into the session via
 *   `host.discoverTools` and omits `device-control` unless explicitly opted in.
 * - Progent (arXiv:2504.11703) & FIDES (arXiv:2505.23643): Capability narrowing is enforced in
 *   code (`createGoalSessionAuthHandler`), never by prompt warnings alone.
 */
export class McpGoalAdapter implements GoalAdapter {
	readonly kind = "mcp";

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
		const deviceAllowed = context.goal.allowedCapabilities.includes("device.control");
		const prompt = [
			`You are executing an MCP-first Tsukaima Goal (id=${context.goal.id}, adapter=mcp).`,
			`Objective: ${context.goal.objective}`,
			`Current stage: ${context.goal.stage}`,
			`Turn ${context.goal.usage.modelTurns + 1}/${context.goal.budget.maxModelTurns}`,
			deviceAllowed
				? `Tooling notes: All permitted MCP tools are directly mounted for this Goal. Prefer MCP tools over device_exec/GUI actions; admin_host, sandbox_*, coding, and chat-only tools are unavailable.`
				: `Tooling notes: All permitted MCP tools are directly mounted for this Goal. device-control tools are disabled by default (no GUI/shell fallback), and admin_host, sandbox_*, coding, and chat-only tools are unavailable. Do not attempt to bypass MCP by polling internal SQLite databases.`,
			constraintsBlock,
			wakeupBlock,
			steerBlock,
			...goalNotebookPromptLines(context),
			`Reply with a concise progress update. Prefix with "GOAL_DONE:" when complete, "GOAL_WAIT(<delay>):" (e.g. "GOAL_WAIT(60s):" or "GOAL_WAIT(5m):") when polling an async MCP job, "GOAL_WAIT:" only when waiting for an explicit external event, or "GOAL_ATTENTION:" if user input is needed.`,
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
