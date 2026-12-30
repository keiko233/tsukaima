import { z } from "zod";

export const GOAL_PIPELINE_MAX_NODES = 128;
export const GOAL_PIPELINE_MAX_TRANSITIONS_DEFAULT = 100;
export const GOAL_PIPELINE_MAX_TRANSITIONS_LIMIT = 500;
export const GOAL_PIPELINE_MAX_OUTPUT_BYTES = 16_384;

export const goalPipelinePathMappingSchema = z.object({
	from: z.string().min(1).max(512),
	name: z.string().trim().min(1).max(64).optional(),
	to: z.string().min(1).max(512),
});
export type GoalPipelinePathMapping = z.infer<typeof goalPipelinePathMappingSchema>;

export const goalPipelineConditionSchema = z.object({
	equals: z.unknown().optional(),
	exists: z.boolean().optional(),
	gt: z.number().optional(),
	in: z.array(z.unknown()).max(64).optional(),
	lt: z.number().optional(),
	notEquals: z.unknown().optional(),
	path: z.string().trim().min(1).max(256),
	truthy: z.boolean().optional(),
});
export type GoalPipelineCondition = z.infer<typeof goalPipelineConditionSchema>;

export const goalPipelineRetrySchema = z.object({
	backoffFactor: z.number().min(1).max(4).default(2),
	backoffMs: z.number().int().min(0).max(300_000).default(1_000),
	maxAttempts: z.number().int().min(1).max(10).default(2),
	maxBackoffMs: z.number().int().min(0).max(600_000).default(30_000),
});
export type GoalPipelineRetry = z.infer<typeof goalPipelineRetrySchema>;

const nodeIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u, "Invalid pipeline node id");

const assignMapSchema = z.record(
	z.string().trim().min(1).max(64),
	z.string().trim().min(1).max(256),
);

export const goalPipelineTransformOpSchema = z.discriminatedUnion("kind", [
	z.object({
		direction: z.enum(["forward", "reverse"]).default("forward"),
		from: z.string().trim().min(1).max(256),
		kind: z.literal("map_path"),
		mappingName: z.string().trim().min(1).max(64).optional(),
		target: z.string().trim().min(1).max(64),
	}),
	z.object({
		kind: z.literal("set"),
		target: z.string().trim().min(1).max(64),
		value: z.unknown(),
	}),
	z.object({
		from: z.string().trim().min(1).max(256),
		kind: z.literal("pick"),
		target: z.string().trim().min(1).max(64),
	}),
]);
export type GoalPipelineTransformOp = z.infer<typeof goalPipelineTransformOpSchema>;

export const goalPipelineToolNodeSchema = z.object({
	args: z.record(z.string(), z.unknown()).default({}),
	assign: assignMapSchema.optional(),
	id: nodeIdSchema,
	next: nodeIdSchema.optional(),
	onError: nodeIdSchema.optional(),
	retry: goalPipelineRetrySchema.optional(),
	tool: z.string().trim().min(1).max(128),
	type: z.literal("tool"),
});
export type GoalPipelineToolNode = z.infer<typeof goalPipelineToolNodeSchema>;

export const goalPipelinePollNodeSchema = z.object({
	args: z.record(z.string(), z.unknown()).default({}),
	assign: assignMapSchema.optional(),
	backoffFactor: z.number().min(1).max(4).default(1),
	failWhen: goalPipelineConditionSchema.optional(),
	id: nodeIdSchema,
	intervalMs: z.number().int().min(10).max(300_000).default(5_000),
	maxAttempts: z.number().int().min(1).max(200).default(30),
	maxIntervalMs: z.number().int().min(10).max(600_000).default(60_000),
	next: nodeIdSchema.optional(),
	onError: nodeIdSchema.optional(),
	timeoutMs: z.number().int().min(100).max(86_400_000).optional(),
	tool: z.string().trim().min(1).max(128),
	type: z.literal("poll"),
	until: goalPipelineConditionSchema,
});
export type GoalPipelinePollNode = z.infer<typeof goalPipelinePollNodeSchema>;

export const goalPipelineApprovalNodeSchema = z.object({
	id: nodeIdSchema,
	next: nodeIdSchema.optional(),
	onReject: nodeIdSchema.optional(),
	prompt: z.string().trim().min(1).max(2_000),
	type: z.literal("approval"),
});
export type GoalPipelineApprovalNode = z.infer<typeof goalPipelineApprovalNodeSchema>;

export const goalPipelineBranchNodeSchema = z.object({
	condition: goalPipelineConditionSchema,
	id: nodeIdSchema,
	onFalse: nodeIdSchema.optional(),
	onTrue: nodeIdSchema,
	type: z.literal("branch"),
});
export type GoalPipelineBranchNode = z.infer<typeof goalPipelineBranchNodeSchema>;

export const goalPipelineTransformNodeSchema = z.object({
	id: nodeIdSchema,
	next: nodeIdSchema.optional(),
	operations: z.array(goalPipelineTransformOpSchema).min(1).max(32),
	type: z.literal("transform"),
});
export type GoalPipelineTransformNode = z.infer<typeof goalPipelineTransformNodeSchema>;

export const goalPipelineLlmNodeSchema = z.object({
	assign: assignMapSchema.optional(),
	expectJson: z.boolean().default(false),
	id: nodeIdSchema,
	next: nodeIdSchema.optional(),
	onError: nodeIdSchema.optional(),
	prompt: z.string().trim().min(1).max(8_000),
	retry: goalPipelineRetrySchema.optional(),
	type: z.literal("llm"),
});
export type GoalPipelineLlmNode = z.infer<typeof goalPipelineLlmNodeSchema>;

export const goalPipelineNodeSchema = z.discriminatedUnion("type", [
	goalPipelineToolNodeSchema,
	goalPipelinePollNodeSchema,
	goalPipelineApprovalNodeSchema,
	goalPipelineBranchNodeSchema,
	goalPipelineTransformNodeSchema,
	goalPipelineLlmNodeSchema,
]);
export type GoalPipelineNode = z.infer<typeof goalPipelineNodeSchema>;

export const goalPipelineSpecSchema = z
	.object({
		entryNodeId: nodeIdSchema.optional(),
		inputs: z.record(z.string(), z.unknown()).default({}),
		maxNodeTransitions: z
			.number()
			.int()
			.min(1)
			.max(GOAL_PIPELINE_MAX_TRANSITIONS_LIMIT)
			.default(GOAL_PIPELINE_MAX_TRANSITIONS_DEFAULT),
		nodes: z.array(goalPipelineNodeSchema).min(1).max(GOAL_PIPELINE_MAX_NODES),
		pathMappings: z.array(goalPipelinePathMappingSchema).max(32).default([]),
		vars: z.record(z.string(), z.unknown()).default({}),
		version: z.literal(1).default(1),
	})
	.superRefine((spec, ctx) => {
		const ids = new Set<string>();
		for (let i = 0; i < spec.nodes.length; i += 1) {
			const node = spec.nodes[i]!;
			if (ids.has(node.id)) {
				ctx.addIssue({
					code: "custom",
					message: `Duplicate pipeline node id: ${node.id}`,
					path: ["nodes", i, "id"],
				});
			}
			ids.add(node.id);
		}
		if (spec.entryNodeId !== undefined && !ids.has(spec.entryNodeId)) {
			ctx.addIssue({
				code: "custom",
				message: `Unknown entryNodeId: ${spec.entryNodeId}`,
				path: ["entryNodeId"],
			});
		}
		const checkTarget = (target: string | undefined, path: (string | number)[]) => {
			if (target !== undefined && !ids.has(target)) {
				ctx.addIssue({
					code: "custom",
					message: `Unknown target node id: ${target}`,
					path,
				});
			}
		};
		for (let i = 0; i < spec.nodes.length; i += 1) {
			const node = spec.nodes[i]!;
			if (node.type === "branch") {
				checkTarget(node.onTrue, ["nodes", i, "onTrue"]);
				checkTarget(node.onFalse, ["nodes", i, "onFalse"]);
			} else if (node.type === "approval") {
				checkTarget(node.next, ["nodes", i, "next"]);
				checkTarget(node.onReject, ["nodes", i, "onReject"]);
			} else if (node.type === "transform") {
				checkTarget(node.next, ["nodes", i, "next"]);
			} else {
				checkTarget(node.next, ["nodes", i, "next"]);
				checkTarget(node.onError, ["nodes", i, "onError"]);
			}
		}
	});
export type GoalPipelineSpec = z.infer<typeof goalPipelineSpecSchema>;

export const goalPipelineStepStateSchema = z.object({
	attempts: z.number().int().nonnegative().default(0),
	error: z.string().max(1_024).optional(),
	finishedAt: z.string().optional(),
	output: z.unknown().optional(),
	pollAttempts: z.number().int().nonnegative().optional(),
	pollStartedAtMs: z.number().int().nonnegative().optional(),
	startedAt: z.string().optional(),
	status: z.enum(["pending", "running", "waiting", "completed", "failed", "rejected", "skipped"]),
});
export type GoalPipelineStepState = z.infer<typeof goalPipelineStepStateSchema>;

export const goalPipelineStateSchema = z.object({
	currentNodeId: z.string().nullable(),
	lastDecision: z.string().max(256).optional(),
	status: z.enum(["running", "waiting_poll", "waiting_approval", "completed", "failed"]),
	steps: z.record(z.string(), goalPipelineStepStateSchema).default({}),
	transitions: z.number().int().nonnegative().default(0),
	vars: z.record(z.string(), z.unknown()).default({}),
});
export type GoalPipelineState = z.infer<typeof goalPipelineStateSchema>;

export const goalPipelineCheckpointSchema = z.object({
	spec: goalPipelineSpecSchema,
	state: goalPipelineStateSchema,
});
export type GoalPipelineCheckpoint = z.infer<typeof goalPipelineCheckpointSchema>;

export function createInitialGoalPipelineState(spec: GoalPipelineSpec): GoalPipelineState {
	const entryNodeId = spec.entryNodeId ?? spec.nodes[0]?.id ?? null;
	return {
		currentNodeId: entryNodeId,
		status: entryNodeId === null ? "completed" : "running",
		steps: {},
		transitions: 0,
		vars: { ...spec.vars },
	};
}
