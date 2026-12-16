import { z } from "zod";
import type { AuthChain } from "@tsukaima/core";
import type { AgentSteerCoordinator } from "../lifecycle/agent-steer-coordinator.ts";

export const CHAT_STEER_TOOL_NAMES = ["agent_steer", "agent_status", "agent_stop"] as const;
export const CHILD_STEER_TOOL_NAMES = ["parent_steer"] as const;

export const agentSteerInputSchema = z.object({
	agentId: z.string().min(1),
	kind: z.enum(["followup", "answer"]).default("followup"),
	message: z.string().min(1),
	replyToSteerId: z.string().min(1).optional(),
});

export const agentStatusInputSchema = z.object({
	agentId: z.string().min(1).optional(),
});

export const agentStopInputSchema = z.object({
	agentId: z.string().min(1),
	reason: z.string().min(1).optional(),
});

export const parentSteerInputSchema = z.object({
	kind: z.enum(["question", "blocker", "progress"]),
	message: z.string().min(1),
	awaitReply: z.boolean().default(false),
});

/**
 * Surface-scoped tool facade wrapping `AgentSteerCoordinator` with Zod input validation:
 * - Chat surface exposes `agent_steer`, `agent_status`, `agent_stop`.
 * - Workspace & Goal surfaces expose `parent_steer`.
 */
export function createChatSteerToolHandlers(coordinator: AgentSteerCoordinator) {
	return {
		async agent_steer(
			ctx: { readonly chain: AuthChain; readonly sessionId: string },
			rawInput: unknown,
		) {
			const input = agentSteerInputSchema.parse(rawInput);
			return await coordinator.steerChild({
				callerChain: ctx.chain,
				callerSessionId: ctx.sessionId,
				targetAgentId: input.agentId,
				kind: input.kind,
				message: input.message,
				replyToSteerId: input.replyToSteerId,
			});
		},

		async agent_status(ctx: { readonly sessionId: string }, rawInput: unknown) {
			const input = agentStatusInputSchema.parse(rawInput ?? {});
			const agents = await coordinator.getAgentStatus({
				callerSessionId: ctx.sessionId,
				targetAgentId: input.agentId,
			});
			return { agents };
		},

		async agent_stop(
			ctx: { readonly chain: AuthChain; readonly sessionId: string },
			rawInput: unknown,
		) {
			const input = agentStopInputSchema.parse(rawInput);
			const link = await coordinator.stopAgent({
				callerChain: ctx.chain,
				callerSessionId: ctx.sessionId,
				targetAgentId: input.agentId,
				reason: input.reason,
			});
			return { stopped: true, link };
		},
	};
}

export function createChildSteerToolHandlers(coordinator: AgentSteerCoordinator) {
	return {
		async parent_steer(ctx: { readonly childAgentId: string }, rawInput: unknown) {
			const input = parentSteerInputSchema.parse(rawInput);
			return await coordinator.steerParent({
				childAgentId: ctx.childAgentId,
				kind: input.kind,
				message: input.message,
				awaitReply: input.awaitReply,
			});
		},
	};
}
