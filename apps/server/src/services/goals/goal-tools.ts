import {
	goalActionInputSchema,
	goalCreateInputSchema,
	goalListInputSchema,
	goalStepEventPayloadSchema,
	goalSendInputSchema,
	type GoalEvent,
	type GoalStepEventPayload,
} from "@tsukaima/contracts";
import type { DurableExtension, DurableToolRegistration } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import { z } from "zod";
import type { Logger } from "../../logging.ts";
import { describeGoalListDenial, type GoalCallerIdentity } from "./goal-authorization.ts";
import { GoalServiceError, type GoalService } from "./goal-service.ts";

export const GOAL_TOOLS_EXTENSION_NAME = "tsukaima-goal-tools";
export const GOAL_TOOL_NAMES = [
	"goal_start",
	"goal_list",
	"goal_status",
	"goal_send",
	"goal_pause",
	"goal_resume",
	"goal_stop",
] as const;

export interface GoalToolsExtensionDeps {
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly logger: Logger;
	readonly resolveCaller: (durableConversationId: string) => Promise<GoalCallerIdentity>;
	readonly service: GoalService;
}

function okOutput(value: unknown) {
	return {
		output: [{ text: JSON.stringify(value), type: "text" as const }],
	};
}

function errorOutput(error: unknown) {
	const msg =
		error instanceof GoalServiceError
			? `${error.code}: ${error.message}`
			: error instanceof Error
				? error.message
				: String(error);
	return {
		isError: true as const,
		output: [{ text: JSON.stringify({ error: msg, ok: false }), type: "text" as const }],
	};
}

function summarizeGoal(goal: ReturnType<GoalService["getGoal"]>) {
	return {
		adapterKind: goal.adapterKind,
		budget: goal.budget,
		failureReason: goal.failureReason,
		goalId: goal.id,
		nextRunAt: goal.nextRunAt,
		notebookKey: goal.notebookKey,
		objective: goal.objective,
		recovery: goal.checkpoint.recovery ?? null,
		sessionId: goal.sessionId,
		stage: goal.stage,
		status: goal.status,
		stopPolicy: goal.stopPolicy,
		summary: goal.summary,
		targetId: goal.targetId,
		title: goal.title,
		updatedAt: goal.updatedAt,
		usage: goal.usage,
	};
}

function compactGoalStepEvent(
	event: GoalEvent,
): (GoalStepEventPayload & { readonly createdAt: string; readonly seq: number }) | null {
	const parsed = goalStepEventPayloadSchema.safeParse(event.payload);
	return parsed.success ? { ...parsed.data, createdAt: event.createdAt, seq: event.seq } : null;
}

export function createGoalToolsExtension(deps: GoalToolsExtensionDeps): DurableExtension {
	const goalStart: DurableToolRegistration = {
		deferred: false,
		description:
			"Start a long-running Goal in its own independent session and return immediately without blocking chat. Use for multi-step autonomous device/game operation, remote installs/builds, waiting for services or downloads, or continuous collaborative tasks. Do NOT use for simple Q&A, single screenshots/clicks, or repository code changes (use Coding Workspace for code). Goal sessions do NOT have admin_host, sandbox_*, coding, or chat-only tools (such as history_search): in objective, specify MCP tools (noting deferred ones can be found with tool_search) and target-machine paths for device_exec rather than server-container-only paths.",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const input = goalCreateInputSchema.parse(args);
				const result = await deps.service.startGoal(caller, input);
				await deps.audit({
					action: "goal.start",
					actorKind: caller.chatKind === "webui" ? "user" : "agent",
					payload: {
						adapterKind: input.adapterKind,
						notebookKey: result.notebookKey,
						targetId: input.targetId,
					},
					result: "ok",
					targetId: result.goalId,
					targetKind: "goal",
				});
				return okOutput({ ok: true, ...result });
			} catch (error) {
				deps.logger.warn("goal_start failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				return errorOutput(error);
			}
		},
		name: "goal_start",
		parameters: {
			properties: {
				adapterKind: {
					description:
						'Goal adapter: "device" (GUI/device-control), "workflow" (general LLM loop), "mcp" (all permitted MCP tools eagerly mounted, no device-control by default), or "pipeline" (deterministic DAG with tool/poll/approval/branch/transform/llm nodes)',
					type: "string",
				},
				budget: {
					properties: {
						maxActions: { type: "integer" },
						maxConsecutiveFailures: { type: "integer" },
						maxCostUsd: { type: "number" },
						maxIdleMs: { type: "integer" },
						maxModelTurns: { type: "integer" },
						maxWallTimeMs: { type: "integer" },
					},
					type: "object",
				},
				constraints: { items: { type: "string" }, type: "array" },
				idempotencyKey: { type: "string" },
				notebook: {
					description:
						"Admin only. Optional lowercase notebook slug (a-z, 0-9, inner '-', max 48) shared by Goals that should accumulate the same notes. Defaults to a key derived from the adapter, target and origin chat.",
					type: "string",
				},
				objective: { description: "What the Goal should accomplish", type: "string" },
				pipeline: {
					description:
						'Required when adapterKind is "pipeline". Declarative DAG with version=1, inputs, vars, pathMappings, maxNodeTransitions, and nodes (tool, poll, approval, branch, transform, llm).',
					type: "object",
				},
				stage: { type: "string" },
				stopPolicy: {
					properties: {
						autoRecover: {
							description:
								"Opt-in bounded auto-resume for recoverable transient or unknown-inflight failures. Unknown outcomes are always re-observed before acting.",
							properties: {
								backoffBaseMs: { type: "integer" },
								backoffMaxMs: { type: "integer" },
								enabled: { type: "boolean" },
								maxAttempts: { type: "integer" },
								windowMs: { type: "integer" },
							},
							type: "object",
						},
						mode: { enum: ["complete_when_done", "open_ended"], type: "string" },
						onBudgetExhausted: { enum: ["pause", "needs_attention", "complete"], type: "string" },
						pauseOnHumanTakeover: { type: "boolean" },
					},
					type: "object",
				},
				targetId: { description: "Optional bound device targetId", type: "string" },
				title: { type: "string" },
			},
			required: ["objective"],
			type: "object",
		},
		surface: "chat",
	};

	const goalList: DurableToolRegistration = {
		deferred: false,
		description:
			"List Goals visible to the current caller, optionally filtered by status or targetId.",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const input = goalListInputSchema.parse(args ?? {});
				const goals = deps.service.listGoals(caller, input).map(summarizeGoal);
				const hint = goals.length === 0 ? describeGoalListDenial(caller, input) : undefined;
				return okOutput({ goals, ok: true, ...(hint === undefined ? {} : { hint }) });
			} catch (error) {
				return errorOutput(error);
			}
		},
		name: "goal_list",
		parameters: {
			properties: {
				adapterKind: { type: "string" },
				limit: { type: "integer" },
				parentSessionId: { type: "string" },
				status: { type: "string" },
				targetId: { type: "string" },
			},
			type: "object",
		},
		surface: "chat",
	};

	const goalStatus: DurableToolRegistration = {
		deferred: false,
		description:
			"Inspect a Goal's current status, stage, budget usage, recent events, and compact recent step trace (Planner tool calls and Fast-Path iterations/exit).",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const { eventLimit, goalId, stepLimit } = z
					.object({
						eventLimit: z.number().int().min(0).max(50).default(10),
						goalId: z.string().trim().min(1),
						stepLimit: z.number().int().min(0).default(20),
					})
					.parse(args);
				const goal = deps.service.getGoal(caller, goalId);
				const events = eventLimit > 0 ? deps.service.listEvents(caller, goalId, 0, eventLimit) : [];
				const steps =
					stepLimit > 0
						? deps.service
								.listStepEvents(caller, goalId, Math.min(50, stepLimit))
								.flatMap((event) => {
									const compact = compactGoalStepEvent(event);
									return compact === null ? [] : [compact];
								})
						: [];
				return okOutput({ events, goal: summarizeGoal(goal), ok: true, steps });
			} catch (error) {
				return errorOutput(error);
			}
		},
		name: "goal_status",
		parameters: {
			properties: {
				eventLimit: { type: "integer" },
				goalId: { type: "string" },
				stepLimit: {
					description: "Most recent step events to include (default 20, max 50)",
					type: "integer",
				},
			},
			required: ["goalId"],
			type: "object",
		},
		surface: "chat",
	};

	const goalSend: DurableToolRegistration = {
		deferred: false,
		description:
			"Send a steer, follow-up instruction, or objective update to an active or paused Goal without blocking chat.",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const input = goalSendInputSchema.parse(args);
				const result = await deps.service.sendToGoal(caller, input);
				return okOutput({
					duplicate: result.duplicate,
					eventSeq: result.event.seq,
					goalId: result.goal.id,
					ok: true,
					status: result.goal.status,
				});
			} catch (error) {
				return errorOutput(error);
			}
		},
		name: "goal_send",
		parameters: {
			properties: {
				goalId: { type: "string" },
				idempotencyKey: { type: "string" },
				message: { type: "string" },
				mode: { enum: ["steer", "follow_up", "update_objective"], type: "string" },
			},
			required: ["goalId", "message"],
			type: "object",
		},
		surface: "chat",
	};

	const goalPause: DurableToolRegistration = {
		deferred: false,
		description:
			"Pause a running or waiting Goal safely (stopping any active local action-policy loop).",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const input = goalActionInputSchema.parse(args);
				const goal = await deps.service.pauseGoal(caller, input);
				return okOutput({ goalId: goal.id, ok: true, status: goal.status });
			} catch (error) {
				return errorOutput(error);
			}
		},
		name: "goal_pause",
		parameters: {
			properties: {
				goalId: { type: "string" },
				idempotencyKey: { type: "string" },
				reason: { type: "string" },
			},
			required: ["goalId"],
			type: "object",
		},
		surface: "chat",
	};

	const goalResume: DurableToolRegistration = {
		deferred: false,
		description: "Resume a paused or needs_attention Goal.",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const input = goalActionInputSchema.parse(args);
				const goal = await deps.service.resumeGoal(caller, input);
				return okOutput({ goalId: goal.id, ok: true, status: goal.status });
			} catch (error) {
				return errorOutput(error);
			}
		},
		name: "goal_resume",
		parameters: {
			properties: {
				goalId: { type: "string" },
				idempotencyKey: { type: "string" },
				reason: { type: "string" },
			},
			required: ["goalId"],
			type: "object",
		},
		surface: "chat",
	};

	const goalStop: DurableToolRegistration = {
		deferred: false,
		description:
			"Stop and cancel a Goal (optionally with emergency=true to trigger device emergency stop).",
		async execute(args, api) {
			try {
				const caller = await deps.resolveCaller(String(api.conversationId));
				const input = goalActionInputSchema.parse(args);
				const goal = await deps.service.stopGoal(caller, input);
				return okOutput({ goalId: goal.id, ok: true, status: goal.status });
			} catch (error) {
				return errorOutput(error);
			}
		},
		name: "goal_stop",
		parameters: {
			properties: {
				emergency: { type: "boolean" },
				goalId: { type: "string" },
				idempotencyKey: { type: "string" },
				reason: { type: "string" },
			},
			required: ["goalId"],
			type: "object",
		},
		surface: "chat",
	};

	return {
		name: GOAL_TOOLS_EXTENSION_NAME,
		tools: [goalStart, goalList, goalStatus, goalSend, goalPause, goalResume, goalStop],
	};
}
