import { ORPCError } from "@orpc/server";
import type { GoalCallerIdentity } from "../services/goals/goal-authorization.ts";
import { GoalServiceError } from "../services/goals/goal-service.ts";
import { adminBase } from "./base.ts";

const WEBUI_ADMIN_CALLER: GoalCallerIdentity = {
	chatKind: "webui",
	displayName: "WebUI Admin",
	isAdmin: true,
	userId: "webui-admin",
};

function mapGoalError(error: unknown): unknown {
	if (error instanceof GoalServiceError) {
		return new ORPCError(error.code, { message: error.message });
	}
	return error;
}

async function runGoalRpc<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		throw mapGoalError(error);
	}
}

export const adminGoalsRouter = {
	create: adminBase.admin.goals.create.handler(async ({ context, input }) =>
		runGoalRpc(async () => {
			const result = await context.lifecycle.goals.startGoal(WEBUI_ADMIN_CALLER, input);
			await context.lifecycle.writeAudit({
				action: "goal.create",
				actorKind: "user",
				payload: {
					adapterKind: input.adapterKind,
					notebookKey: result.notebookKey,
					targetId: input.targetId,
				},
				result: "ok",
				targetId: result.goalId,
				targetKind: "goal",
			});
			return result;
		}),
	),
	events: adminBase.admin.goals.events.handler(async ({ context, input }) =>
		runGoalRpc(() => [
			...context.lifecycle.goals.listEvents(
				WEBUI_ADMIN_CALLER,
				input.goalId,
				input.afterSeq ?? 0,
				input.limit ?? 100,
				input.tail ?? false,
			),
		]),
	),
	get: adminBase.admin.goals.get.handler(async ({ context, input }) =>
		runGoalRpc(() => {
			try {
				return context.lifecycle.goals.getGoal(WEBUI_ADMIN_CALLER, input.goalId);
			} catch (error) {
				if (error instanceof GoalServiceError && error.code === "NOT_FOUND") return null;
				throw error;
			}
		}),
	),
	list: adminBase.admin.goals.list.handler(async ({ context, input }) =>
		runGoalRpc(() => [...context.lifecycle.goals.listGoals(WEBUI_ADMIN_CALLER, input)]),
	),
	pause: adminBase.admin.goals.pause.handler(async ({ context, input }) =>
		runGoalRpc(() => context.lifecycle.goals.pauseGoal(WEBUI_ADMIN_CALLER, input)),
	),
	resume: adminBase.admin.goals.resume.handler(async ({ context, input }) =>
		runGoalRpc(() => context.lifecycle.goals.resumeGoal(WEBUI_ADMIN_CALLER, input)),
	),
	send: adminBase.admin.goals.send.handler(async ({ context, input }) =>
		runGoalRpc(async () => {
			const res = await context.lifecycle.goals.sendToGoal(WEBUI_ADMIN_CALLER, input);
			return res.goal;
		}),
	),
	stop: adminBase.admin.goals.stop.handler(async ({ context, input }) =>
		runGoalRpc(() => context.lifecycle.goals.stopGoal(WEBUI_ADMIN_CALLER, input)),
	),
	takeover: adminBase.admin.goals.takeover.handler(async ({ context, input }) =>
		runGoalRpc(() => context.lifecycle.goals.humanTakeover(WEBUI_ADMIN_CALLER, input)),
	),
};
