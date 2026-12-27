import { z } from "zod";
import { agentTaskSummarySchema } from "../agent-tasks.ts";
import { goalStatusSchema } from "../goals.ts";
import { scheduleActionKindSchema, scheduleStatusSchema } from "../schedules.ts";
import { liveEventTimestampSchema } from "./internal.ts";
import { liveRunEventSchema } from "./live-runs.ts";
import { deliveryStatusSchema, sessionBaselineSchema } from "./messages.ts";
import { pluginStatusSnapshotSchema } from "./plugins.ts";
import { workspaceTaskStatusSchema } from "./workspaces.ts";

// ─── Live event stream ───────────────────────────────────────────────────────

export const liveSnapshotEventSchema = liveEventTimestampSchema.extend({
	lifecycle: z.object({
		reason: z.string().optional(),
		stage: z.string().min(1),
		startedAtMs: z.number().int().nonnegative(),
		state: z.enum(["starting", "degraded", "ready", "maintenance", "failed"]),
	}),
	processedMessages: z.number().int().nonnegative(),
	type: z.literal("snapshot"),
});
export type LiveSnapshotEvent = z.infer<typeof liveSnapshotEventSchema>;

export const liveHeartbeatEventSchema = liveEventTimestampSchema.extend({
	type: z.literal("heartbeat"),
});
export type LiveHeartbeatEvent = z.infer<typeof liveHeartbeatEventSchema>;

export const liveMessageReceivedEventSchema = liveEventTimestampSchema.extend({
	channelId: z.string().min(1),
	chatObjectId: z.string().min(1),
	messageId: z.string().min(1),
	sessionId: z.string().min(1),
	type: z.literal("message.received"),
});
export type LiveMessageReceivedEvent = z.infer<typeof liveMessageReceivedEventSchema>;

const liveActivityEventBaseSchema = liveEventTimestampSchema.extend({
	activityId: z.string().min(1),
	conversationId: z.string().min(1),
	envelopeCount: z.number().int().nonnegative(),
});

export const liveActivityOpenedEventSchema = liveActivityEventBaseSchema.extend({
	type: z.literal("activity.opened"),
});
export type LiveActivityOpenedEvent = z.infer<typeof liveActivityOpenedEventSchema>;

export const liveActivityClosedEventSchema = liveActivityEventBaseSchema.extend({
	type: z.literal("activity.closed"),
});
export type LiveActivityClosedEvent = z.infer<typeof liveActivityClosedEventSchema>;

const liveReplyEventBaseSchema = liveEventTimestampSchema.extend({
	channelId: z.string().min(1).nullable(),
	chatObjectId: z.string().min(1),
	entryId: z.string().min(1),
	sessionId: z.string().min(1),
	text: z.string(),
});

export const liveBeforeReplyEventSchema = liveReplyEventBaseSchema.extend({
	type: z.literal("before.reply"),
});
export type LiveBeforeReplyEvent = z.infer<typeof liveBeforeReplyEventSchema>;

export const liveAfterReplyEventSchema = liveReplyEventBaseSchema.extend({
	deliveryStatus: deliveryStatusSchema,
	type: z.literal("after.reply"),
});
export type LiveAfterReplyEvent = z.infer<typeof liveAfterReplyEventSchema>;

export const livePluginStatusEventSchema = liveEventTimestampSchema.extend({
	pluginId: z.string().min(1),
	status: pluginStatusSnapshotSchema.nullable(),
	type: z.literal("plugin.status"),
});
export type LivePluginStatusEvent = z.infer<typeof livePluginStatusEventSchema>;

export const liveScheduleChangedEventSchema = liveEventTimestampSchema.extend({
	actionKind: scheduleActionKindSchema,
	nextRunAt: z.string().nullable(),
	scheduleId: z.string().min(1),
	sessionId: z.string().min(1),
	status: scheduleStatusSchema,
	type: z.literal("schedule.changed"),
});
export type LiveScheduleChangedEvent = z.infer<typeof liveScheduleChangedEventSchema>;

export const liveWorkspaceStatusEventSchema = liveEventTimestampSchema.extend({
	sessionId: z.string().min(1),
	taskId: z.string().nullable(),
	taskStatus: workspaceTaskStatusSchema.nullable(),
	type: z.literal("workspace.status"),
});
export type LiveWorkspaceStatusEvent = z.infer<typeof liveWorkspaceStatusEventSchema>;

export const liveToolsChangedEventSchema = liveEventTimestampSchema.extend({
	reason: z.string().min(1),
	staleCount: z.number().int().nonnegative(),
	type: z.literal("tools.changed"),
});
export type LiveToolsChangedEvent = z.infer<typeof liveToolsChangedEventSchema>;

/**
 * A session's cross-day handoff baseline moved. Emitted before the summarizer starts and again
 * once it settles, so a client can render "compacting" and then the resulting summary without
 * polling.
 */
export const liveSessionBaselineEventSchema = liveEventTimestampSchema.extend({
	baseline: sessionBaselineSchema,
	chatObjectId: z.string().min(1),
	sessionId: z.string().min(1),
	type: z.literal("session.baseline"),
});
export type LiveSessionBaselineEvent = z.infer<typeof liveSessionBaselineEventSchema>;

export const liveGoalUpdatedEventSchema = liveEventTimestampSchema.extend({
	goalId: z.string().min(1),
	sessionId: z.string().min(1),
	stage: z.string(),
	status: goalStatusSchema,
	type: z.literal("goal.updated"),
});
export type LiveGoalUpdatedEvent = z.infer<typeof liveGoalUpdatedEventSchema>;

export const liveAgentTaskUpdatedEventSchema = liveEventTimestampSchema.extend({
	sessionId: z.string().min(1),
	task: agentTaskSummarySchema,
	type: z.literal("agent_task.updated"),
});
export type LiveAgentTaskUpdatedEvent = z.infer<typeof liveAgentTaskUpdatedEventSchema>;

export const liveInboxChangedEventSchema = liveEventTimestampSchema.extend({
	type: z.literal("inbox.changed"),
});
export type LiveInboxChangedEvent = z.infer<typeof liveInboxChangedEventSchema>;

export const liveQueueChangedEventSchema = liveEventTimestampSchema.extend({
	sessionId: z.string().min(1),
	type: z.literal("queue.changed"),
});
export type LiveQueueChangedEvent = z.infer<typeof liveQueueChangedEventSchema>;

export const liveEventSchema = z.discriminatedUnion("type", [
	liveAgentTaskUpdatedEventSchema,
	liveGoalUpdatedEventSchema,
	liveInboxChangedEventSchema,
	liveQueueChangedEventSchema,
	liveSnapshotEventSchema,
	liveHeartbeatEventSchema,
	liveMessageReceivedEventSchema,
	liveActivityOpenedEventSchema,
	liveActivityClosedEventSchema,
	liveBeforeReplyEventSchema,
	liveAfterReplyEventSchema,
	livePluginStatusEventSchema,
	liveScheduleChangedEventSchema,
	liveToolsChangedEventSchema,
	liveRunEventSchema,
	liveSessionBaselineEventSchema,
	liveWorkspaceStatusEventSchema,
]);
export type LiveEvent = z.infer<typeof liveEventSchema>;
