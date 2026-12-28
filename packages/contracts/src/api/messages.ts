import { z } from "zod";
import { messagePartSchema } from "../base.ts";
import { triggerClassificationSchema } from "../policy.ts";
import { chatKindSchema } from "./internal.ts";

export const logLevels = ["trace", "debug", "info", "warn", "error"] as const;
export const logLevelSchema = z.enum(logLevels);
export type LogLevel = z.infer<typeof logLevelSchema>;
export const deliveryStatusSchema = z.enum([
	"received",
	"pending",
	"accepted",
	"sent",
	"failed",
	"uncertain",
]);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;
export const channelStateSchema = z.string();

// ─── WebUI view models ───────────────────────────────────────────────────────

export const inboundReplyDecisionSchema = z.object({
	cooldownMs: z.number().nonnegative(),
	gate: z
		.object({
			confidence: z.number().min(0).max(1).optional(),
			decision: z.enum(["REPLY", "SKIP"]),
			modelId: z.string().optional(),
			reason: z.string().optional(),
			source: z.enum(["gate", "fallback"]),
		})
		.optional(),
	reason: z.string(),
});
export type InboundReplyDecision = z.infer<typeof inboundReplyDecisionSchema>;

export const messageReplyPreviewSchema = z.object({
	contentText: z.string(),
	fromSelf: z.boolean().optional(),
	messageId: z.string().optional(),
	parts: z.array(messagePartSchema).optional(),
	senderDisplayName: z.string().optional(),
	senderExternalId: z.string().nullable().optional(),
});
export type MessageReplyPreview = z.infer<typeof messageReplyPreviewSchema>;

/** How a message enters a running or idle durable conversation. */
export const messageDeliveryModeSchema = z.enum(["steer", "follow-up", "interrupt"]);
export type MessageDeliveryMode = z.infer<typeof messageDeliveryModeSchema>;

/** The provider and model selected for one model call, once the stream names them. */
export const liveRunModelSchema = z.object({
	modelId: z.string().min(1),
	providerId: z.string().min(1),
});
export type LiveRunModel = z.infer<typeof liveRunModelSchema>;

/**
 * One structured round of an agent run: the model call, its reasoning, the tools it ran, and the
 * text it produced before the round ended. Equivalent to a `runStepSchema` list, but kept as the
 * durable unit so a completed segment and a live run render through the same shape.
 */
export const runToolCallSchema = z.object({
	callId: z.string().optional(),
	toolName: z.string().min(1),
	/** Arguments the model passed, as a compact single-line JSON string. */
	argumentsText: z.string(),
	/** The tool's own text output, truncated. Empty when it produced none. */
	output: z.string(),
	isError: z.boolean(),
	status: z.enum(["pending", "running", "done"]).optional(),
	durationMs: z.number().int().nonnegative().optional(),
});
export type RunToolCall = z.infer<typeof runToolCallSchema>;

export const runRoundSchema = z.object({
	roundIndex: z.number().int().nonnegative(),
	model: liveRunModelSchema.optional(),
	/** Reason text for this round. */
	thinking: z.string().optional(),
	toolCalls: z.array(runToolCallSchema),
	/** Text streamed before the tool calls of this round, if any. */
	intermediateText: z.string().optional(),
	stopReason: z.enum(["stop", "toolUse", "aborted", "length", "error"]).optional(),
	durationMs: z.number().int().nonnegative().optional(),
	failure: z.string().optional(),
});
export type RunRound = z.infer<typeof runRoundSchema>;

export const runSegmentStatusSchema = z.enum([
	"running",
	"steered",
	"completed",
	"interrupted",
	"failed",
	"suppressed",
]);
export type RunSegmentStatus = z.infer<typeof runSegmentStatusSchema>;

export const runSegmentTriggerKindSchema = z.enum(["initial", "steer", "follow-up"]);
export type RunSegmentTriggerKind = z.infer<typeof runSegmentTriggerKindSchema>;

/**
 * One persisted stretch of an agent run, anchored at its own `seq` in the conversation timeline.
 *
 * A run continued by a steer message has several segments; each segment's `seq` places it after
 * the message that triggered it, which is what keeps a steered timeline strictly interleaved.
 */
export const runSegmentSummarySchema = z.object({
	id: z.string(),
	runId: z.string(),
	segmentIndex: z.number().int().nonnegative(),
	seq: z.number().int().nonnegative(),
	triggerMessageId: z.string().nullable(),
	triggerKind: runSegmentTriggerKindSchema,
	status: runSegmentStatusSchema,
	roundCount: z.number().int().nonnegative().optional(),
	/** Unified step count computed via `computeRunStepCount`, identical across collapsed and expanded views. */
	stepCount: z.number().int().nonnegative().optional(),
	/** True when at least one round in this segment recorded model reasoning/thinking text. */
	hasThinking: z.boolean().optional(),
	roundsLoaded: z.boolean().optional(),
	rounds: z.array(runRoundSchema),
	finalMessageId: z.string().nullable(),
	startedAt: z.string(),
	endedAt: z.string().nullable(),
	durationMs: z.number().int().nonnegative().nullable(),
	failureDetail: z.string().nullable(),
});
export type RunSegmentSummary = z.infer<typeof runSegmentSummarySchema>;

export const messageSummarySchema = z.object({
	contentText: z.string(),
	deliveryStatus: deliveryStatusSchema,
	/** How the user message was delivered while the session was busy; null for idle sends. */
	deliveryMode: messageDeliveryModeSchema.nullable(),
	direction: z.enum(["inbound", "outbound", "system"]),
	/**
	 * Durable entry this message was produced from, when it is an assistant answer. It is the
	 * handle the transcript uses to expand the run's steps; `null` for messages with no agent
	 * run behind them.
	 */
	durableEntryId: z.string().nullable(),
	id: z.string(),
	kind: z.string(),
	occurredAt: z.string(),
	parts: z.array(messagePartSchema),
	platformMessageId: z.string().nullable(),
	replyTo: messageReplyPreviewSchema.optional(),
	replyToMessageId: z.string().nullable(),
	replyDecision: inboundReplyDecisionSchema.optional(),
	/** Run this row belongs to; `null` for user messages, notices, and legacy rows. */
	runId: z.string().nullable(),
	/** Segment within the run; `null` outside a run segment. */
	segmentIndex: z.number().int().nonnegative().nullable(),
	/** Strict per-conversation timeline order; `0` for legacy rows written before sequencing. */
	seq: z.number().int().nonnegative(),
	senderDisplayName: z.string(),
	senderExternalId: z.string().nullable(),
	senderKind: z.enum(["human", "bot", "assistant", "system"]),
	triggerClassification: triggerClassificationSchema,
});
export type MessageSummary = z.infer<typeof messageSummarySchema>;

/**
 * State of a session's cross-day handoff baseline: the summary a new daily session inherits
 * from the session that preceded it.
 *
 * `status` moves `compacting` → `ready` (or `failed`) while the summarizer runs, so a client can
 * show the compaction in progress instead of an empty transcript. `method` says how the summary
 * was produced once it settles, and `summaryText` is only populated for `ready`.
 */
export const sessionBaselineSchema = z.object({
	error: z.string().nullable(),
	method: z.enum(["llm", "carry-forward", "fallback", "none"]),
	/** Session the summary was inherited from; `null` when there was no predecessor. */
	sourceSessionId: z.string().nullable(),
	sourceSessionTitle: z.string().nullable(),
	/** `compacting` while the summarizer runs, `ready` once settled, `failed` on an error. */
	status: z.enum(["compacting", "ready", "failed", "none"]),
	summaryChars: z.number().int().nonnegative(),
	summaryText: z.string().nullable(),
	updatedAt: z.string(),
});
export type SessionBaseline = z.infer<typeof sessionBaselineSchema>;

/**
 * One page of a session transcript, ordered oldest → newest inside the page.
 *
 * `nextCursor` points at the oldest message in the page and is `null` once the beginning of
 * the conversation has been reached. Clients only ever echo the opaque value back.
 */
export const messagePageSchema = z.object({
	/** Cross-day handoff baseline for this session; `null` when it carries none. */
	baseline: sessionBaselineSchema.nullable().optional(),
	messages: z.array(messageSummarySchema),
	nextCursor: z.string().nullable(),
	/** Persisted run segments in the page's timeline range, ordered by `seq` ascending. */
	runSegments: z.array(runSegmentSummarySchema),
});
export type MessagePage = z.infer<typeof messagePageSchema>;

export const sessionSummarySchema = z.object({
	createdAt: z.string(),
	id: z.string(),
	isReceiving: z.boolean(),
	kind: z.string(),
	latestMessage: messageSummarySchema.nullable(),
	status: z.string(),
	title: z.string(),
	updatedAt: z.string(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const chatSummarySchema = z.object({
	channelId: z.string().nullable(),
	createdAt: z.string(),
	id: z.string(),
	kind: chatKindSchema,
	pinned: z.boolean(),
	platformConversationId: z.string().nullable(),
	sessions: z.array(sessionSummarySchema),
	status: z.string(),
	title: z.string(),
	updatedAt: z.string(),
});
export type ChatSummary = z.infer<typeof chatSummarySchema>;
