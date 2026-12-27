import { ORPCError } from "@orpc/server";
import { AgentTaskError } from "../services/tasks/task-auth.ts";
import { adminBase } from "./base.ts";

function mapTaskError(error: unknown): unknown {
	if (error instanceof AgentTaskError) {
		switch (error.code) {
			case "task_not_found":
				return new ORPCError("NOT_FOUND", { message: error.message });
			case "principal_mismatch_denied":
			case "surface_isolated":
			case "tainted_chain_denied":
				return new ORPCError("FORBIDDEN", { message: error.message });
			case "invalid_task_state":
			case "task_not_resumable":
			case "retry_payload_unavailable":
			case "retry_driver_unavailable":
				return new ORPCError("BAD_REQUEST", { message: error.message });
			case "task_quota_exceeded":
			case "server_draining":
				return new ORPCError("TOO_MANY_REQUESTS", { message: error.message });
			default:
				return new ORPCError("INTERNAL_SERVER_ERROR", { message: error.message });
		}
	}
	return error;
}

async function runTaskRpc<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		throw mapTaskError(error);
	}
}

export const adminTasksRouter = {
	cancel: adminBase.admin.tasks.cancel.handler(async ({ context, input }) =>
		runTaskRpc(() =>
			context.lifecycle.agentTasks.cancelTask({
				isAdminOverride: true,
				reason: input.reason,
				taskId: input.taskId,
			}),
		),
	),
	events: adminBase.admin.tasks.events.handler(async ({ context, input }) =>
		runTaskRpc(() =>
			context.lifecycle.agentTaskStore.listEvents(
				input.taskId,
				input.afterSeq ?? 0,
				input.limit ?? 100,
			),
		),
	),
	get: adminBase.admin.tasks.get.handler(async ({ context, input }) =>
		runTaskRpc(async () => (await context.lifecycle.agentTaskStore.getById(input.taskId)) ?? null),
	),
	list: adminBase.admin.tasks.list.handler(async ({ context, input }) =>
		runTaskRpc(() => context.lifecycle.agentTasks.listTasksAdmin(input)),
	),
	output: adminBase.admin.tasks.output.handler(async ({ context, input }) =>
		runTaskRpc(() =>
			context.lifecycle.agentTasks.readTaskOutputAdmin({
				limit: input.limit,
				offset: input.offset,
				taskId: input.taskId,
			}),
		),
	),
	retry: adminBase.admin.tasks.retry.handler(async ({ context, input }) =>
		runTaskRpc(() => context.lifecycle.agentTasks.retryTaskAdmin(input.taskId)),
	),
	supplyInput: adminBase.admin.tasks.supplyInput.handler(async ({ context, input }) =>
		runTaskRpc(() =>
			context.lifecycle.agentTasks.supplyInput({
				approved: input.approved,
				input: input.input,
				isAdminOverride: true,
				taskId: input.taskId,
			}),
		),
	),
};
