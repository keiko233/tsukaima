import { z } from "zod";

export const agentTaskIdSchema = z.string().regex(/^tsk_[0-9a-f]{12,32}$/u);
export type AgentTaskId = z.infer<typeof agentTaskIdSchema>;

export const AGENT_TASK_STATUSES = [
	"queued",
	"running",
	"waiting_input",
	"completed",
	"failed",
	"cancelled",
	"timed_out",
	"uncertain",
] as const;

export const agentTaskStatusSchema = z.enum(AGENT_TASK_STATUSES);
export type AgentTaskStatus = z.infer<typeof agentTaskStatusSchema>;

export const AGENT_TASK_DRIVERS = [
	"plugin_tool",
	"mcp_native",
	"mcp_detached",
	"exec_process",
	"async_job",
	"wait",
] as const;

export const agentTaskDriverSchema = z.enum(AGENT_TASK_DRIVERS);
export type AgentTaskDriver = z.infer<typeof agentTaskDriverSchema>;

export const AGENT_TASK_SURFACES = ["chat", "workspace", "goal", "maintenance"] as const;

export const agentTaskSurfaceSchema = z.enum(AGENT_TASK_SURFACES);
export type AgentTaskSurface = z.infer<typeof agentTaskSurfaceSchema>;

export const AGENT_TASK_SIDE_EFFECTS = ["read_only", "idempotent_write", "mutating"] as const;

export const agentTaskSideEffectSchema = z.enum(AGENT_TASK_SIDE_EFFECTS);
export type AgentTaskSideEffect = z.infer<typeof agentTaskSideEffectSchema>;

export const AGENT_TASK_WAKEUP_POLICIES = ["auto_wake", "inject_on_next_turn", "silent"] as const;

export const agentTaskWakeupPolicySchema = z.enum(AGENT_TASK_WAKEUP_POLICIES);
export type AgentTaskWakeupPolicy = z.infer<typeof agentTaskWakeupPolicySchema>;

export const AGENT_TASK_BLOCKING_MODES = ["sync_only", "auto_detach", "always_async"] as const;

export const agentTaskBlockingModeSchema = z.enum(AGENT_TASK_BLOCKING_MODES);
export type AgentTaskBlockingMode = z.infer<typeof agentTaskBlockingModeSchema>;

export const AGENT_TASK_EVENT_KINDS = [
	"created",
	"started",
	"detached",
	"progress",
	"input_required",
	"input_supplied",
	"heartbeat",
	"completed",
	"failed",
	"cancelled",
	"timed_out",
	"uncertain",
	"wakeup_sent",
	"reconciled",
] as const;

export const agentTaskEventKindSchema = z.enum(AGENT_TASK_EVENT_KINDS);
export type AgentTaskEventKind = z.infer<typeof agentTaskEventKindSchema>;

export const agentTaskProgressSchema = z.object({
	current: z.number().finite().nullable().optional(),
	message: z.string().max(280).nullable().optional(),
	total: z.number().finite().nullable().optional(),
});
export type AgentTaskProgress = z.infer<typeof agentTaskProgressSchema>;

export const agentTaskInputRequestSchema = z.object({
	kind: z.enum(["approval", "elicitation", "input"]).default("input"),
	prompt: z.string().min(1).max(2_000),
	schema: z.record(z.string(), z.unknown()).optional(),
});
export type AgentTaskInputRequest = z.infer<typeof agentTaskInputRequestSchema>;

/**
 * Compact secret-free task projection emitted over SSE and list endpoints.
 * Intentionally excludes internal `replayPayloadJson` and raw `authChainSnapshotJson`.
 */
export const agentTaskSummarySchema = z.object({
	blockingMode: agentTaskBlockingModeSchema,
	canRetry: z.boolean().default(false),
	completedAtMs: z.number().int().nonnegative().nullable(),
	createdAtMs: z.number().int().nonnegative(),
	deadlineAtMs: z.number().int().nonnegative(),
	detached: z.boolean(),
	driver: agentTaskDriverSchema,
	errorCode: z.string().nullable(),
	errorMessage: z.string().nullable(),
	hasArtifactOutput: z.boolean().default(false),
	heartbeatAtMs: z.number().int().nonnegative(),
	id: agentTaskIdSchema,
	inputRequest: agentTaskInputRequestSchema.nullable(),
	ownerSessionId: z.string().min(1),
	ownerSurface: agentTaskSurfaceSchema,
	progress: agentTaskProgressSchema.nullable(),
	retryable: z.boolean(),
	rootConversationId: z.string().min(1),
	serverId: z.string().nullable(),
	sideEffect: agentTaskSideEffectSchema,
	startedAtMs: z.number().int().nonnegative().nullable(),
	status: agentTaskStatusSchema,
	toolName: z.string().min(1),
	updatedAtMs: z.number().int().nonnegative(),
	wakeupPolicy: agentTaskWakeupPolicySchema,
});
export type AgentTaskSummary = z.infer<typeof agentTaskSummarySchema>;

/**
 * Full public task detail returned by `admin.tasks.get` and mutation RPCs.
 * Intentionally omits internal `replayPayloadJson` and raw `authChainSnapshotJson`.
 */
export const agentTaskRecordSchema = agentTaskSummarySchema.extend({
	argsSummary: z.record(z.string(), z.unknown()).default({}),
	cancelOnParentInterrupt: z.boolean(),
	canonicalName: z.string().min(1),
	detachedAtMs: z.number().int().nonnegative().nullable(),
	externalTaskId: z.string().nullable(),
	idempotencyKey: z.string().min(1),
	inlineGraceMs: z.number().int().nonnegative(),
	maxDurationMs: z.number().int().positive(),
	notifiedAtMs: z.number().int().nonnegative().nullable(),
	originMessageSeq: z.number().int().nonnegative(),
	originRunId: z.string().nullable(),
	originToolCallId: z.string().nullable(),
	outputMediaIds: z.array(z.string()),
	ownerAgentId: z.string().nullable(),
	ownerDurableConversationId: z.string().min(1),
	ownerPrincipalId: z.string().nullable(),
	parentTaskId: z.string().nullable(),
	resultSummary: z.record(z.string(), z.unknown()).nullable(),
	traceId: z.string().min(1),
});
export type AgentTaskRecord = z.infer<typeof agentTaskRecordSchema>;

export const agentTaskEventSchema = z.object({
	createdAtMs: z.number().int().nonnegative(),
	id: z.string().min(1),
	kind: agentTaskEventKindSchema,
	payload: z.record(z.string(), z.unknown()).default({}),
	seq: z.number().int().positive(),
	taskId: agentTaskIdSchema,
});
export type AgentTaskEvent = z.infer<typeof agentTaskEventSchema>;

export const agentTaskOutputPageSchema = z.object({
	content: z.string(),
	hasMore: z.boolean(),
	limit: z.number().int().positive(),
	nextOffset: z.number().int().nonnegative().nullable(),
	offset: z.number().int().nonnegative(),
	taskId: agentTaskIdSchema,
	totalBytes: z.number().int().nonnegative(),
	truncated: z.boolean(),
});
export type AgentTaskOutputPage = z.infer<typeof agentTaskOutputPageSchema>;

export const agentTaskLinkedAgentProjectionSchema = z.object({
	id: z.string().min(1),
	kind: z.enum(["workspace", "goal", "subagent"]),
	parentSessionId: z.string().nullable(),
	sessionId: z.string().min(1),
	status: z.string().min(1),
	title: z.string().min(1),
	updatedAtMs: z.number().int().nonnegative(),
});
export type AgentTaskLinkedAgentProjection = z.infer<typeof agentTaskLinkedAgentProjectionSchema>;

export const agentTaskListInputSchema = z
	.object({
		driver: agentTaskDriverSchema.optional(),
		includeLinkedAgents: z.boolean().optional(),
		limit: z.number().int().min(1).max(200).optional(),
		sessionId: z.string().trim().min(1).max(128).optional(),
		statuses: z.array(agentTaskStatusSchema).min(1).max(AGENT_TASK_STATUSES.length).optional(),
	})
	.optional();
export type AgentTaskListInput = z.infer<typeof agentTaskListInputSchema>;

export const agentTaskListOutputSchema = z.object({
	linkedAgents: z.array(agentTaskLinkedAgentProjectionSchema).default([]),
	tasks: z.array(agentTaskSummarySchema),
});
export type AgentTaskListOutput = z.infer<typeof agentTaskListOutputSchema>;

export const agentTaskIdInputSchema = z.object({
	taskId: agentTaskIdSchema,
});
export type AgentTaskIdInput = z.infer<typeof agentTaskIdInputSchema>;

export const agentTaskEventsInputSchema = z.object({
	afterSeq: z.number().int().nonnegative().optional(),
	limit: z.number().int().min(1).max(200).optional(),
	taskId: agentTaskIdSchema,
});
export type AgentTaskEventsInput = z.infer<typeof agentTaskEventsInputSchema>;

export const agentTaskOutputInputSchema = z.object({
	limit: z.number().int().min(1).max(65_536).optional(),
	offset: z.number().int().nonnegative().optional(),
	taskId: agentTaskIdSchema,
});
export type AgentTaskOutputInput = z.infer<typeof agentTaskOutputInputSchema>;

export const agentTaskCancelInputSchema = z.object({
	reason: z.string().trim().min(1).max(512).optional(),
	taskId: agentTaskIdSchema,
});
export type AgentTaskCancelInput = z.infer<typeof agentTaskCancelInputSchema>;

export const agentTaskSupplyInputSchema = z
	.object({
		approved: z.boolean().optional(),
		input: z.unknown().optional(),
		taskId: agentTaskIdSchema,
	})
	.refine((value) => value.approved !== undefined || value.input !== undefined, {
		message: "Either approved or input must be provided",
	});
export type AgentTaskSupplyInput = z.infer<typeof agentTaskSupplyInputSchema>;

export const agentTaskRetryInputSchema = z.object({
	taskId: agentTaskIdSchema,
});
export type AgentTaskRetryInput = z.infer<typeof agentTaskRetryInputSchema>;
