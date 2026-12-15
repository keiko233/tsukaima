import { sql } from "drizzle-orm";
import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	unique,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./auth-and-users.ts";
import { now } from "./internal.ts";

export const chatObjects = sqliteTable(
	"chat_objects",
	{
		channelId: text("channel_id"),
		createdAt: text("created_at").notNull().default(now),
		id: text("id").primaryKey(),
		kind: text("kind", {
			enum: ["private", "group", "webui", "workspace", "goal", "task", "plugin"],
		}).notNull(),
		muted: integer("muted").notNull().default(0),
		pinned: integer("pinned").notNull().default(0),
		platformConversationId: text("platform_conversation_id"),
		status: text("status", { enum: ["active", "archived"] })
			.notNull()
			.default("active"),
		title: text("title").notNull(),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		unique("chat_objects_channel_platform_unique").on(
			table.channelId,
			table.kind,
			table.platformConversationId,
		),
		index("chat_objects_recent_idx").on(table.status, table.pinned, table.updatedAt),
	],
);

export const conversations = sqliteTable(
	"conversations",
	{
		/**
		 * Settled cross-day handoff baseline record (`sessionBaselineSchema`), or `null` when the
		 * session never inherited one. The summary text itself stays in the durable transcript.
		 */
		baselineJson: text("baseline_json"),
		chatObjectId: text("chat_object_id").references(() => chatObjects.id, {
			onDelete: "cascade",
		}),
		channelId: text("channel_id"),
		createdAt: text("created_at").notNull().default(now),
		durableConversationId: text("durable_conversation_id").notNull(),
		id: text("id").primaryKey(),
		isReceiving: integer("is_receiving").notNull().default(0),
		kind: text("kind", {
			enum: ["private", "group", "webui", "workspace", "goal", "task", "plugin"],
		}).notNull(),
		/** Monotonic timeline allocator for `messages.seq` and run segment anchors. */
		nextSeq: integer("next_seq").notNull().default(1),
		platformConversationId: text("platform_conversation_id"),
		status: text("status").notNull().default("active"),
		title: text("title"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		index("conversations_chat_idx").on(table.chatObjectId, table.status, table.updatedAt),
		uniqueIndex("conversations_one_receiving_unique")
			.on(table.chatObjectId)
			.where(sql`${table.isReceiving} = 1`),
		index("conversations_channel_idx").on(table.channelId, table.kind, table.status),
	],
);

export const conversationMembers = sqliteTable(
	"conversation_members",
	{
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		joinedAt: text("joined_at"),
		lastSeenAt: text("last_seen_at"),
		platformRole: text("platform_role"),
		role: text("role", { enum: ["member", "admin", "bot", "observer"] }).notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
	},
	(table) => [primaryKey({ columns: [table.conversationId, table.userId] })],
);

export const messages = sqliteTable(
	"messages",
	{
		chatObjectId: text("chat_object_id").references(() => chatObjects.id, {
			onDelete: "cascade",
		}),
		contentText: text("content_text"),
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		/** How an inbound user message was delivered while the session was busy; null when idle. */
		deliveryMode: text("delivery_mode", { enum: ["steer", "follow-up", "interrupt"] }),
		deliveryStatus: text("delivery_status", {
			enum: ["received", "pending", "accepted", "sent", "failed", "uncertain"],
		})
			.notNull()
			.default("received"),
		direction: text("direction", { enum: ["inbound", "outbound", "system"] }).notNull(),
		durableEntryId: text("durable_entry_id"),
		id: text("id").primaryKey(),
		ingestedAt: text("ingested_at").notNull().default(now),
		isAggregated: integer("is_aggregated").notNull().default(0),
		kind: text("kind").notNull(),
		occurredAt: text("occurred_at").notNull(),
		partsJson: text("parts_json"),
		platformMessageId: text("platform_message_id"),
		rawRefJson: text("raw_ref_json"),
		replyToMessageId: text("reply_to_message_id"),
		/** Assistant/narration/stream row owner: the `conversation_runs.id` it belongs to. */
		runId: text("run_id"),
		segmentIndex: integer("segment_index"),
		/** Strictly monotonic per-conversation timeline order; `0` for legacy rows. */
		seq: integer("seq").notNull().default(0),
		senderDisplayName: text("sender_display_name"),
		senderExternalId: text("sender_external_id"),
		senderUserId: text("sender_user_id").references(() => users.id, { onDelete: "set null" }),
		triggerClassification: text("trigger_classification", {
			enum: ["direct", "soft", "ambient"],
		})
			.notNull()
			.default("direct"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		unique("messages_conversation_platform_unique").on(
			table.conversationId,
			table.platformMessageId,
		),
		uniqueIndex("messages_chat_platform_unique").on(table.chatObjectId, table.platformMessageId),
		uniqueIndex("messages_durable_entry_unique").on(table.conversationId, table.durableEntryId),
		index("messages_conversation_time_idx").on(table.conversationId, table.occurredAt),
		index("messages_conversation_seq_idx").on(table.conversationId, table.seq),
		index("messages_run_idx").on(table.runId),
		index("messages_sender_idx").on(table.senderUserId),
		// Cross-session recency: the current speaker's latest messages across conversations.
		index("messages_sender_time_idx").on(table.senderUserId, table.occurredAt),
	],
);

/**
 * One agent run of a conversation, anchored at the timeline position its first segment occupies.
 *
 * A run may be continued by steer messages while it is busy, so its durable answers and narration
 * are grouped by run and split into segments rather than assumed to be a single contiguous turn.
 */
export const conversationRuns = sqliteTable(
	"conversation_runs",
	{
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		durationMs: integer("duration_ms"),
		/** `pi.live.run.first` for durable runs, or the workspace native run id. */
		durableRunKey: text("durable_run_key"),
		endedAt: text("ended_at"),
		failureDetail: text("failure_detail"),
		id: text("id").primaryKey(),
		/** Initial timeline anchor; mirrors the `seq` of the run's first segment. */
		seq: integer("seq").notNull(),
		startedAt: text("started_at").notNull(),
		status: text("status", {
			enum: ["running", "completed", "interrupted", "failed", "suppressed"],
		})
			.notNull()
			.default("running"),
		triggerMessageId: text("trigger_message_id"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		index("conversation_runs_conversation_seq_idx").on(table.conversationId, table.seq),
		index("conversation_runs_durable_key_idx").on(table.conversationId, table.durableRunKey),
	],
);

/**
 * One contiguous stretch of a run: rounds the agent executed before yielding or settling.
 *
 * Segment `0` starts at the trigger message; a segment created by a steer message is anchored at
 * that steer message's `seq`, which is how a transcript interleaves a steer message inside a run.
 */
export const conversationRunSegments = sqliteTable(
	"conversation_run_segments",
	{
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		durationMs: integer("duration_ms"),
		endedAt: text("ended_at"),
		failureDetail: text("failure_detail"),
		finalMessageId: text("final_message_id"),
		id: text("id").primaryKey(),
		/** Serialized `RunRound[]`: model, thinking, tool calls, intermediate text, stop reason. */
		roundsJson: text("rounds_json").notNull().default("[]"),
		runId: text("run_id")
			.notNull()
			.references(() => conversationRuns.id, { onDelete: "cascade" }),
		segmentIndex: integer("segment_index").notNull(),
		/** Timeline anchor of this segment, always >= the run's own `seq`. */
		seq: integer("seq").notNull(),
		startedAt: text("started_at").notNull(),
		status: text("status", {
			enum: ["running", "steered", "completed", "interrupted", "failed", "suppressed"],
		})
			.notNull()
			.default("running"),
		triggerKind: text("trigger_kind", { enum: ["initial", "steer", "follow-up"] })
			.notNull()
			.default("initial"),
		/** Initial user message for segment 0; the steer message for later segments. */
		triggerMessageId: text("trigger_message_id"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		uniqueIndex("conversation_run_segments_run_index_unique").on(table.runId, table.segmentIndex),
		index("conversation_run_segments_conversation_seq_idx").on(table.conversationId, table.seq),
	],
);
