import { z } from "zod";
import { InFlightActionCheckpointSchema } from "./fast-path-contracts.ts";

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
	modelTurns: z.number().int().nonnegative().default(0),
	stagnantObservations: z.number().int().nonnegative().default(0),
	wallTimeMs: z.number().int().nonnegative().default(0),
});
export type GoalUsage = z.infer<typeof goalUsageSchema>;

export const goalStopPolicySchema = z.object({
	mode: z.enum(["complete_when_done", "open_ended"]).default("complete_when_done"),
	onBudgetExhausted: z.enum(["pause", "needs_attention", "complete"]).default("pause"),
	pauseOnHumanTakeover: z.boolean().default(true),
});
export type GoalStopPolicy = z.infer<typeof goalStopPolicySchema>;

export const goalStopPolicyInputSchema = goalStopPolicySchema.partial();
export type GoalStopPolicyInput = z.infer<typeof goalStopPolicyInputSchema>;

export const goalChecklistItemSchema = z.object({
	done: z.boolean(),
	id: z.string().trim().min(1).max(64),
	label: z.string().trim().min(1).max(256),
});
export type GoalChecklistItem = z.infer<typeof goalChecklistItemSchema>;

export const goalCheckpointSchema = z.object({
	actionId: z.string().trim().min(1).max(128).optional(),
	inFlightAction: InFlightActionCheckpointSchema.optional(),
	lastActiveApp: z.string().max(256).optional(),
	lastFrameHash: z.string().trim().min(1).max(128).optional(),
	lastMediaId: z.string().trim().min(1).max(128).optional(),
	lastReason: z.string().max(512).optional(),
	note: z.string().max(1_024).optional(),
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

export const goalRecordSchema = z.object({
	activeExecutionId: z.string().nullable(),
	activeJobId: z.string().nullable(),
	adapterKind: z.string().min(1),
	allowedCapabilities: z.array(z.string()),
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

export const goalEventSchema = z.object({
	actorId: z.string().nullable(),
	actorKind: z.string(),
	createdAt: z.string(),
	eventType: goalEventTypeSchema,
	goalId: z.string().min(1),
	id: z.string().min(1),
	idempotencyKey: z.string().nullable(),
	payload: z.record(z.string(), z.unknown()),
	seq: z.number().int().positive(),
});
export type GoalEvent = z.infer<typeof goalEventSchema>;

export const goalCreateInputSchema = z.object({
	adapterKind: z.string().trim().min(1).max(64).default("device"),
	allowedCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
	budget: goalBudgetInputSchema.optional(),
	checklist: z.array(goalChecklistItemSchema).max(64).optional(),
	constraints: z.array(z.string().trim().min(1).max(512)).max(32).optional(),
	idempotencyKey: z.string().trim().min(1).max(128).optional(),
	objective: z.string().trim().min(1).max(4_000),
	parentSessionId: z.string().trim().min(1).max(128).optional(),
	stage: z.string().trim().min(1).max(128).optional(),
	stopPolicy: goalStopPolicyInputSchema.optional(),
	targetId: z.string().trim().min(1).max(128).optional(),
	title: z.string().trim().min(1).max(200).optional(),
});
export type GoalCreateInput = z.infer<typeof goalCreateInputSchema>;

export const goalStartResultSchema = z.object({
	created: z.boolean(),
	goalId: z.string().min(1),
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
});
export type GoalEventsInput = z.infer<typeof goalEventsInputSchema>;
