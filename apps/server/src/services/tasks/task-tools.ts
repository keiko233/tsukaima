import { z } from "zod";
import {
	agentTaskCancelInputSchema,
	agentTaskIdSchema,
	agentTaskStatusSchema,
	agentTaskSupplyInputSchema,
} from "@tsukaima/contracts";
import type {
	AuthChain,
	DurableExtension,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
	ToolGateRequest,
	ToolPolicyGate,
} from "@tsukaima/core";
import {
	adaptDurableToolRegistration,
	type AdaptedToolInput,
} from "../tool-registration-adapter.ts";
import type { AgentTaskManager } from "./agent-task-manager.ts";
import { AgentTaskError } from "./task-auth.ts";

export const TASK_TOOLS_EXTENSION_NAME = "tsukaima-task-tools";
export const TASK_TOOL_NAMES = [
	"task_list",
	"task_get",
	"task_wait",
	"task_cancel",
	"task_input",
] as const;

export interface TaskToolsOptions {
	readonly gate: ToolPolicyGate;
	readonly manager: AgentTaskManager;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
	readonly resolveSessionId: (durableConversationId: string) => Promise<string | undefined>;
}

const taskListArgsSchema = z.object({
	includeTerminal: z.boolean().optional(),
	limit: z.number().int().min(1).max(50).optional(),
	status: agentTaskStatusSchema.optional(),
});

const taskGetArgsSchema = z.object({
	includeOutputTail: z.boolean().optional(),
	limit: z.number().int().min(1).max(8_192).optional(),
	offset: z.number().int().min(0).optional(),
	taskId: agentTaskIdSchema,
});

const taskWaitArgsSchema = z.object({
	mode: z.enum(["any", "all"]).default("all"),
	taskIds: z.array(agentTaskIdSchema).min(1).max(8),
	timeoutMs: z.number().int().min(100).max(30_000).optional(),
});

function ok(payload: Record<string, unknown>) {
	return { content: [{ text: JSON.stringify({ ok: true, ...payload }), type: "text" as const }] };
}

function fail(error: unknown) {
	const code = error instanceof AgentTaskError ? error.code : "task_error";
	const message = error instanceof Error ? error.message : String(error);
	return {
		content: [{ text: JSON.stringify({ code, error: message, ok: false }), type: "text" as const }],
	};
}

function sanitizeTaskToolArgs(args: Readonly<JsonObject>): JsonValue {
	return {
		...(typeof args.taskId === "string" ? { taskId: args.taskId } : {}),
		...(Array.isArray(args.taskIds) ? { taskCount: args.taskIds.length } : {}),
		...(typeof args.mode === "string" ? { mode: args.mode } : {}),
		...(typeof args.approved === "boolean" ? { approved: args.approved } : {}),
		...(typeof args.status === "string" ? { status: args.status } : {}),
	};
}

export function createTaskToolsExtension(options: TaskToolsOptions): DurableExtension {
	const evaluateGate = async (
		durableConversationId: string,
		toolName: (typeof TASK_TOOL_NAMES)[number],
		rawArgs: JsonObject,
	): Promise<
		| { readonly allowed: false; readonly response: ReturnType<typeof fail> }
		| {
				readonly allowed: true;
				readonly auditId: string;
				readonly chain: AuthChain;
				readonly gateReq: ToolGateRequest;
				readonly sessionId: string;
		  }
	> => {
		const [chain, sessionId] = await Promise.all([
			options.resolveAuthChain(durableConversationId),
			options.resolveSessionId(durableConversationId),
		]);
		const gateReq: ToolGateRequest = {
			actorKind: "agent",
			args: rawArgs,
			canonicalToolName: toolName,
			chain,
			...(sessionId === undefined ? {} : { originSessionId: sessionId }),
			requiredCapabilities: ["task.manage"],
			sanitizeArgsForAudit: sanitizeTaskToolArgs,
			toolName,
		};
		const decision = await options.gate.evaluate(gateReq);
		if (!decision.allowed) {
			return {
				allowed: false,
				response: fail(new AgentTaskError(decision.code, decision.reason ?? "denied")),
			};
		}
		if (sessionId === undefined) {
			return {
				allowed: false,
				response: fail(new AgentTaskError("session_not_found", "Conversation session not found")),
			};
		}
		return { allowed: true, auditId: decision.auditId, chain, gateReq, sessionId };
	};

	const inputs: AdaptedToolInput[] = [
		{
			deferred: true,
			name: "task_list",
			surface: "both",
			tool: {
				description:
					"List managed background tasks belonging to this conversation. Active tasks with wakeup=auto_wake notify automatically; do not spin-poll.",
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const auth = await evaluateGate(ctx.conversationId, "task_list", args);
					if (!auth.allowed) return auth.response;
					const startMs = Date.now();
					try {
						const parsed = taskListArgsSchema.parse(args);
						const tasks = await options.manager.listTasksForCaller(
							auth.chain,
							auth.sessionId,
							parsed,
						);
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: true,
						});
						return ok({ tasks });
					} catch (error) {
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						});
						return fail(error);
					}
				},
				name: "task_list",
				parameters: {
					properties: {
						includeTerminal: { type: "boolean" },
						limit: { type: "integer" },
						status: {
							enum: [
								"queued",
								"running",
								"waiting_input",
								"completed",
								"failed",
								"cancelled",
								"timed_out",
								"uncertain",
							],
							type: "string",
						},
					},
					type: "object",
				},
			},
		},
		{
			deferred: true,
			name: "task_get",
			surface: "both",
			tool: {
				description:
					"Inspect one managed task's status, progress, result summary, or read a paginated output tail (max 8 KiB per call).",
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const auth = await evaluateGate(ctx.conversationId, "task_get", args);
					if (!auth.allowed) return auth.response;
					const startMs = Date.now();
					try {
						const parsed = taskGetArgsSchema.parse(args);
						const task = await options.manager.getTaskForCaller(
							auth.chain,
							auth.sessionId,
							parsed.taskId,
						);
						if (task === undefined) {
							throw new AgentTaskError("task_not_found", `Unknown task "${parsed.taskId}"`);
						}
						const output =
							parsed.includeOutputTail === true
								? await options.manager.readTaskOutputForCaller(auth.chain, auth.sessionId, {
										limit: parsed.limit ?? 8_192,
										offset: parsed.offset ?? 0,
										taskId: parsed.taskId,
									})
								: undefined;
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: true,
						});
						return ok({ ...(output === undefined ? {} : { output }), task });
					} catch (error) {
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						});
						return fail(error);
					}
				},
				name: "task_get",
				parameters: {
					properties: {
						includeOutputTail: { type: "boolean" },
						limit: { type: "integer" },
						offset: { type: "integer" },
						taskId: { type: "string" },
					},
					required: ["taskId"],
					type: "object",
				},
			},
		},
		{
			deferred: true,
			name: "task_wait",
			surface: "both",
			tool: {
				description:
					"Join barrier: wait up to 30s for any or all specified tasks to settle. Use only when you must block on results before answering; otherwise yield and wait for automatic wakeup.",
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const auth = await evaluateGate(ctx.conversationId, "task_wait", args);
					if (!auth.allowed) return auth.response;
					const startMs = Date.now();
					try {
						const parsed = taskWaitArgsSchema.parse(args);
						const res = await options.manager.waitForTasks({
							callerChain: auth.chain,
							callerSessionId: auth.sessionId,
							mode: parsed.mode,
							taskIds: parsed.taskIds,
							timeoutMs: parsed.timeoutMs,
						});
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: true,
						});
						return ok(res);
					} catch (error) {
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						});
						return fail(error);
					}
				},
				name: "task_wait",
				parameters: {
					properties: {
						mode: { enum: ["any", "all"], type: "string" },
						taskIds: { items: { type: "string" }, type: "array" },
						timeoutMs: { type: "integer" },
					},
					required: ["taskIds"],
					type: "object",
				},
			},
		},
		{
			deferred: true,
			name: "task_cancel",
			surface: "both",
			tool: {
				description: "Cancel a queued, running, or waiting_input background task you own.",
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const auth = await evaluateGate(ctx.conversationId, "task_cancel", args);
					if (!auth.allowed) return auth.response;
					const startMs = Date.now();
					try {
						const parsed = agentTaskCancelInputSchema.parse(args);
						const task = await options.manager.cancelTask({
							callerChain: auth.chain,
							callerSessionId: auth.sessionId,
							reason: parsed.reason,
							taskId: parsed.taskId,
						});
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: true,
						});
						return ok({ task });
					} catch (error) {
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						});
						return fail(error);
					}
				},
				name: "task_cancel",
				parameters: {
					properties: {
						reason: { type: "string" },
						taskId: { type: "string" },
					},
					required: ["taskId"],
					type: "object",
				},
			},
		},
		{
			deferred: true,
			name: "task_input",
			surface: "both",
			tool: {
				description:
					"Supply user-confirmed input or approval to a background task currently in waiting_input state.",
				execute: async (rawArgs, ctx) => {
					const args = (rawArgs ?? {}) as JsonObject;
					const auth = await evaluateGate(ctx.conversationId, "task_input", args);
					if (!auth.allowed) return auth.response;
					const startMs = Date.now();
					try {
						const parsed = agentTaskSupplyInputSchema.parse(args);
						const task = await options.manager.supplyInput({
							approved: parsed.approved,
							callerChain: auth.chain,
							callerSessionId: auth.sessionId,
							input: parsed.input,
							taskId: parsed.taskId,
						});
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: true,
						});
						return ok({ task });
					} catch (error) {
						await options.gate.recordOutcome(auth.auditId, auth.gateReq, {
							durationMs: Date.now() - startMs,
							ok: false,
							reason: error instanceof Error ? error.message : String(error),
						});
						return fail(error);
					}
				},
				name: "task_input",
				parameters: {
					properties: {
						approved: { type: "boolean" },
						input: {},
						taskId: { type: "string" },
					},
					required: ["taskId"],
					type: "object",
				},
			},
		},
	];

	const tools: DurableToolRegistration[] = inputs.map(adaptDurableToolRegistration);
	return {
		name: TASK_TOOLS_EXTENSION_NAME,
		tools,
	};
}
