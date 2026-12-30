import { z } from "zod";
import { InFlightActionCheckpointSchema } from "./fast-path-contracts.ts";
import { FastPathExitReasonSchema } from "./fast-path-protocol.ts";
import { goalPipelineCheckpointSchema, goalPipelineSpecSchema } from "./goal-pipeline.ts";

export const GOAL_STATUSES = [
	"pending",
	"running",
	"waiting",
	"paused",
	"needs_attention",
	"completed",
	"failed",
	"cancelling",
	"cancelled",
] as const;

export const goalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatus = z.infer<typeof goalStatusSchema>;

export const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
	"completed",
	"failed",
	"cancelled",
]);

export const ACTIVE_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
	"pending",
	"running",
	"waiting",
	"cancelling",
]);

export const GOAL_EVENT_TYPES = [
	"created",
	"started",
	"progress",
	"step",
	"waiting",
	"observation_requested",
	"action_started",
	"action_finished",
	"watcher_triggered",
	"human_intervened",
	"steer_received",
	"pause_requested",
	"resume_requested",
	"needs_attention",
	"budget_exhausted",
	"completed",
	"failed",
	"cancelled",
] as const;

export const goalEventTypeSchema = z.enum(GOAL_EVENT_TYPES);
export type GoalEventType = z.infer<typeof goalEventTypeSchema>;

export const goalControlModeSchema = z.enum(["steer", "follow_up", "update_objective"]);
export type GoalControlMode = z.infer<typeof goalControlModeSchema>;

export const goalBudgetSchema = z.object({
	maxActions: z.number().int().min(1).max(10_000).default(60),
	maxConsecutiveFailures: z.number().int().min(1).max(50).default(3),
	maxCostUsd: z.number().positive().max(1_000).optional(),
	maxIdleMs: z.number().int().min(1_000).max(86_400_000).default(600_000),
	maxModelTurns: z.number().int().min(1).max(1_000).default(24),
	maxWallTimeMs: z.number().int().min(5_000).max(86_400_000).default(1_800_000),
});
export type GoalBudget = z.infer<typeof goalBudgetSchema>;

export const goalBudgetInputSchema = goalBudgetSchema.partial();
export type GoalBudgetInput = z.infer<typeof goalBudgetInputSchema>;

export const goalUsageSchema = z.object({
	actions: z.number().int().nonnegative().default(0),
	consecutiveFailures: z.number().int().nonnegative().default(0),
	estimatedCostUsd: z.number().nonnegative().default(0),
	/** Fast-Path actions dispatched; counts against `actions` as well. */
	fastPathSteps: z.number().int().nonnegative().default(0),
	/** Fast-Path decision model calls, including targeted risk verification calls. */
	fastPathTurns: z.number().int().nonnegative().default(0),
	modelTurns: z.number().int().nonnegative().default(0),
	stagnantObservations: z.number().int().nonnegative().default(0),
	/**
	 * Model tool calls issued across all steps. One step is a whole agentic model turn, so
	 * `modelTurns` and `actions` undercount real work; this is informational and never budgeted.
	 */
	toolCalls: z.number().int().nonnegative().default(0),
	wallTimeMs: z.number().int().nonnegative().default(0),
});
export type GoalUsage = z.infer<typeof goalUsageSchema>;

/**
 * Step trace retention policy: high-frequency `step` events are ring-limited to the newest 200
 * per Goal (oldest evicted on write), each payload is capped at 2 KiB, and summaries are capped
 * at 300 characters. Images, base64 blobs, and full model text are never stored here; only
 * short summaries and opaque/hash screenshot references are allowed.
 */
export const GOAL_STEP_EVENT_SUMMARY_MAX_CHARS = 300;
export const GOAL_STEP_EVENT_MAX_PER_GOAL = 200;
export const GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES = 2_048;

export const GOAL_STEP_EVENT_SOURCES = ["planner", "fast_path", "recovery"] as const;
export const goalStepEventSourceSchema = z.enum(GOAL_STEP_EVENT_SOURCES);
export type GoalStepEventSource = z.infer<typeof goalStepEventSourceSchema>;

export const GOAL_STEP_EVENT_KINDS = [
	"observe",
	"action",
	"decision",
	"verify",
	"escalate",
	"tool",
	"recovery",
] as const;
export const goalStepEventKindSchema = z.enum(GOAL_STEP_EVENT_KINDS);
export type GoalStepEventKind = z.infer<typeof goalStepEventKindSchema>;

export const GOAL_RECOVERY_CLASSES = [
	"recoverable_transient",
	"recoverable_unknown_inflight",
	"fatal",
] as const;
export const goalRecoveryClassSchema = z.enum(GOAL_RECOVERY_CLASSES);
export type GoalRecoveryClass = z.infer<typeof goalRecoveryClassSchema>;

export const GOAL_RECOVERY_DECISIONS = [
	"classified",
	"scheduled",
	"resumed",
	"exhausted",
	"suppressed",
	"reset",
] as const;
export const goalRecoveryDecisionSchema = z.enum(GOAL_RECOVERY_DECISIONS);
export type GoalRecoveryDecision = z.infer<typeof goalRecoveryDecisionSchema>;

export const goalStepRecoverySchema = z.object({
	attempt: z.number().int().positive().max(100).optional(),
	classification: goalRecoveryClassSchema,
	decision: goalRecoveryDecisionSchema,
	delayMs: z.number().int().nonnegative().max(86_400_000).optional(),
	maxAttempts: z.number().int().positive().max(100).optional(),
});
export type GoalStepRecovery = z.infer<typeof goalStepRecoverySchema>;

export const GOAL_STEP_MODEL_ROLES = [
	"decision.fast",
	"chat",
	"decision.choice",
	"audio.live_interactive",
] as const;
export const goalStepModelRoleSchema = z.enum(GOAL_STEP_MODEL_ROLES);
export type GoalStepModelRole = z.infer<typeof goalStepModelRoleSchema>;

export const GOAL_STEP_MODEL_SOURCES = [
	"policy",
	"policy-fallback",
	"runtime-setting",
	"catalog",
	"active",
	"native",
] as const;
export const goalStepModelSourceSchema = z.enum(GOAL_STEP_MODEL_SOURCES);
export type GoalStepModelSource = z.infer<typeof goalStepModelSourceSchema>;

const shortTextSchema = (max: number) => z.string().trim().min(1).max(max);

const goalStepScreenshotRefSchema = shortTextSchema(128).refine(
	(value) => !/^data:|^blob:|;base64,/iu.test(value),
	{ message: "screenshotRef must be a reference or hash, not inline image data" },
);

export const goalStepEventPayloadSchema = z
	.object({
		durationMs: z.number().int().nonnegative().max(86_400_000),
		errorCode: shortTextSchema(128).optional(),
		exitReason: FastPathExitReasonSchema.optional(),
		index: z.number().int().nonnegative().max(1_000_000),
		inputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
		kind: goalStepEventKindSchema,
		modelId: shortTextSchema(128).optional(),
		modelRole: goalStepModelRoleSchema.optional(),
		modelSource: goalStepModelSourceSchema.optional(),
		ok: z.boolean().optional(),
		outputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
		providerId: shortTextSchema(128).optional(),
		recovery: goalStepRecoverySchema.optional(),
		screenshotRef: goalStepScreenshotRefSchema.optional(),
		source: goalStepEventSourceSchema,
		summary: shortTextSchema(GOAL_STEP_EVENT_SUMMARY_MAX_CHARS),
		toolName: shortTextSchema(128).optional(),
	})
	.strict()
	.refine(
		(payload) =>
			new TextEncoder().encode(JSON.stringify(payload)).byteLength <=
			GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES,
		{ message: `step event payload exceeds ${GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES} bytes` },
	);
export type GoalStepEventPayload = z.infer<typeof goalStepEventPayloadSchema>;

export const GOAL_AUTO_RECOVER_DEFAULTS = {
	backoffBaseMs: 5_000,
	backoffMaxMs: 120_000,
	enabled: false,
	maxAttempts: 5,
	windowMs: 1_800_000,
} as const;

export const goalAutoRecoverPolicySchema = z
	.object({
		backoffBaseMs: z
			.number()
			.int()
			.min(1)
			.max(600_000)
			.default(GOAL_AUTO_RECOVER_DEFAULTS.backoffBaseMs),
		backoffMaxMs: z
			.number()
			.int()
			.min(1)
			.max(3_600_000)
			.default(GOAL_AUTO_RECOVER_DEFAULTS.backoffMaxMs),
		enabled: z.boolean().default(GOAL_AUTO_RECOVER_DEFAULTS.enabled),
		maxAttempts: z.number().int().min(1).max(20).default(GOAL_AUTO_RECOVER_DEFAULTS.maxAttempts),
		windowMs: z
			.number()
			.int()
			.min(1_000)
			.max(86_400_000)
			.default(GOAL_AUTO_RECOVER_DEFAULTS.windowMs),
	})
	.refine((policy) => policy.backoffMaxMs >= policy.backoffBaseMs, {
		message: "backoffMaxMs must be greater than or equal to backoffBaseMs",
		path: ["backoffMaxMs"],
	});
export type GoalAutoRecoverPolicy = z.infer<typeof goalAutoRecoverPolicySchema>;
export const goalAutoRecoverPolicyInputSchema = z
	.object({
		backoffBaseMs: z.number().int().min(1).max(600_000).optional(),
		backoffMaxMs: z.number().int().min(1).max(3_600_000).optional(),
		enabled: z.boolean().optional(),
		maxAttempts: z.number().int().min(1).max(20).optional(),
		windowMs: z.number().int().min(1_000).max(86_400_000).optional(),
	})
	.refine(
		(policy) =>
			policy.backoffBaseMs === undefined ||
			policy.backoffMaxMs === undefined ||
			policy.backoffMaxMs >= policy.backoffBaseMs,
		{
			message: "backoffMaxMs must be greater than or equal to backoffBaseMs",
			path: ["backoffMaxMs"],
		},
	);
export type GoalAutoRecoverPolicyInput = z.infer<typeof goalAutoRecoverPolicyInputSchema>;

export const goalStopPolicySchema = z.object({
	autoRecover: goalAutoRecoverPolicySchema.optional(),
	mode: z.enum(["complete_when_done", "open_ended"]).default("complete_when_done"),
	onBudgetExhausted: z.enum(["pause", "needs_attention", "complete"]).default("pause"),
	pauseOnHumanTakeover: z.boolean().default(true),
});
export type GoalStopPolicy = z.infer<typeof goalStopPolicySchema>;

export const goalStopPolicyInputSchema = goalStopPolicySchema
	.extend({ autoRecover: goalAutoRecoverPolicyInputSchema.optional() })
	.partial();
export type GoalStopPolicyInput = z.infer<typeof goalStopPolicyInputSchema>;

export const goalChecklistItemSchema = z.object({
	done: z.boolean(),
	id: z.string().trim().min(1).max(64),
	label: z.string().trim().min(1).max(256),
});
export type GoalChecklistItem = z.infer<typeof goalChecklistItemSchema>;

export const goalRecoveryStateSchema = z.object({
	attempts: z.number().int().nonnegative().max(100).default(0),
	lastClassification: goalRecoveryClassSchema.optional(),
	lastReason: z.string().max(512).optional(),
	lastResumedAtMs: z.number().int().nonnegative().optional(),
	nextResumeAtMs: z.number().int().nonnegative().optional(),
	pending: z.boolean().default(false),
	windowStartedAtMs: z.number().int().nonnegative().optional(),
});
export type GoalRecoveryState = z.infer<typeof goalRecoveryStateSchema>;

export const goalCheckpointSchema = z.object({
	actionId: z.string().trim().min(1).max(128).optional(),
	inFlightAction: InFlightActionCheckpointSchema.optional(),
	lastActiveApp: z.string().max(256).optional(),
	lastFrameHash: z.string().trim().min(1).max(128).optional(),
	lastMediaId: z.string().trim().min(1).max(128).optional(),
	lastReason: z.string().max(512).optional(),
	note: z.string().max(1_024).optional(),
	pipeline: goalPipelineCheckpointSchema.optional(),
	recovery: goalRecoveryStateSchema.optional(),
	sideEffectPending: z.boolean().default(false),
	updatedAt: z.string().optional(),
});
export type GoalCheckpoint = z.infer<typeof goalCheckpointSchema>;

export const goalNotificationStateSchema = z.object({
	lastNotifiedAtMs: z.number().int().nonnegative().optional(),
	lastNotifiedEventSeq: z.number().int().nonnegative().default(0),
	terminalNotified: z.boolean().default(false),
});
export type GoalNotificationState = z.infer<typeof goalNotificationStateSchema>;

/**
 * Notebook keys name the cross-Goal VFS mount `/projects/goal-<key>/`. They are deliberately
 * ASCII-only and lowercase so two callers can never collide through Unicode look-alikes or case.
 */
export const GOAL_NOTEBOOK_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
export const goalNotebookKeySchema = z.string().regex(GOAL_NOTEBOOK_KEY_PATTERN);

export const goalRecordSchema = z.object({
	activeExecutionId: z.string().nullable(),
	activeJobId: z.string().nullable(),
	adapterKind: z.string().min(1),
	allowedCapabilities: z.array(z.string()),
	authChainSnapshotJson: z.string().nullable().optional(),
	budget: goalBudgetSchema,
	checklist: z.array(goalChecklistItemSchema),
	checkpoint: goalCheckpointSchema,
	constraints: z.array(z.string()),
	createdAt: z.string(),
	durableConversationId: z.string().min(1),
	failureReason: z.string().nullable(),
	id: z.string().min(1),
	lastHeartbeatAt: z.string().nullable(),
	nextRunAt: z.string().nullable(),
	/** Null only for legacy rows; resolve through `resolveGoalNotebookKey` on the server. */
	notebookKey: goalNotebookKeySchema.nullable(),
	notificationState: goalNotificationStateSchema,
	objective: z.string().min(1),
	originChatKind: z.string().nullable(),
	ownerDisplayName: z.string().nullable(),
	ownerIsAdmin: z.boolean(),
	ownerPlatformId: z.string().nullable(),
	ownerUserId: z.string().nullable(),
	parentChatObjectId: z.string().nullable(),
	parentSessionId: z.string().nullable(),
	sessionId: z.string().min(1),
	stage: z.string(),
	status: goalStatusSchema,
	stopPolicy: goalStopPolicySchema,
	summary: z.string().nullable(),
	targetId: z.string().nullable(),
	title: z.string().min(1),
	updatedAt: z.string(),
	usage: goalUsageSchema,
	version: z.number().int().positive(),
});
export type GoalRecord = z.infer<typeof goalRecordSchema>;

export const goalEventSchema = z
	.object({
		actorId: z.string().nullable(),
		actorKind: z.string(),
		createdAt: z.string(),
		eventType: goalEventTypeSchema,
		goalId: z.string().min(1),
		id: z.string().min(1),
		idempotencyKey: z.string().nullable(),
		payload: z.record(z.string(), z.unknown()),
		seq: z.number().int().positive(),
	})
	.superRefine((event, ctx) => {
		if (event.eventType !== "step") return;
		const parsed = goalStepEventPayloadSchema.safeParse(event.payload);
		if (!parsed.success) {
			ctx.addIssue({
				code: "custom",
				message: `Invalid step event payload: ${parsed.error.issues[0]?.message ?? "invalid"}`,
				path: ["payload"],
			});
		}
	});
export type GoalEvent = z.infer<typeof goalEventSchema>;

export const goalCreateInputSchema = z.object({
	adapterKind: z.string().trim().min(1).max(64).default("device"),
	allowedCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
	budget: goalBudgetInputSchema.optional(),
	checklist: z.array(goalChecklistItemSchema).max(64).optional(),
	constraints: z.array(z.string().trim().min(1).max(512)).max(32).optional(),
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
	/** Admin-only explicit notebook slug; otherwise derived from the adapter, target and origin. */
	notebook: goalNotebookKeySchema.optional(),
	objective: z.string().trim().min(1).max(4_000),
	parentSessionId: z.string().trim().min(1).max(128).optional(),
	pipeline: goalPipelineSpecSchema.optional(),
	stage: z.string().trim().min(1).max(128).optional(),
	stopPolicy: goalStopPolicyInputSchema.optional(),
	targetId: z.string().trim().min(1).max(128).optional(),
	title: z.string().trim().min(1).max(200).optional(),
});
export type GoalCreateInput = z.infer<typeof goalCreateInputSchema>;

export const goalStartResultSchema = z.object({
	created: z.boolean(),
	goalId: z.string().min(1),
	notebookKey: goalNotebookKeySchema,
	sessionId: z.string().min(1),
	status: goalStatusSchema,
});
export type GoalStartResult = z.infer<typeof goalStartResultSchema>;

export const goalSendInputSchema = z.object({
	goalId: z.string().trim().min(1).max(128),
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
	message: z.string().trim().min(1).max(4_000),
	mode: goalControlModeSchema.default("steer"),
});
export type GoalSendInput = z.infer<typeof goalSendInputSchema>;

export const goalActionInputSchema = z.object({
	emergency: z.boolean().optional(),
	goalId: z.string().trim().min(1).max(128),
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
	reason: z.string().trim().min(1).max(512).optional(),
});
export type GoalActionInput = z.infer<typeof goalActionInputSchema>;

export const goalListInputSchema = z
	.object({
		adapterKind: z.string().trim().min(1).max(64).optional(),
		limit: z.number().int().min(1).max(200).optional(),
		parentSessionId: z.string().trim().min(1).max(128).optional(),
		sessionId: z.string().trim().min(1).max(128).optional(),
		status: goalStatusSchema.optional(),
		targetId: z.string().trim().min(1).max(128).optional(),
	})
	.optional();
export type GoalListInput = z.infer<typeof goalListInputSchema>;

export const goalEventsInputSchema = z.object({
	afterSeq: z.number().int().nonnegative().optional(),
	goalId: z.string().trim().min(1).max(128),
	limit: z.number().int().min(1).max(200).optional(),
	/** Return the newest `limit` events (oldest to newest) instead of the first page. */
	tail: z.boolean().optional(),
});
export type GoalEventsInput = z.infer<typeof goalEventsInputSchema>;
