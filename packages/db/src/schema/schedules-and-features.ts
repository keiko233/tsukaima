import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { chatObjects, conversations, messages } from "./conversations.ts";
import { now } from "./internal.ts";

/**
 * User-visible durable schedule definitions. This is a host-owned domain table, not a plugin
 * task: the WebUI and chat tools share it, and occurrences carry their own execution history.
 */
export const schedules = sqliteTable(
	"schedules",
	{
		actionKind: text("action_kind", {
			enum: ["agent_turn", "workspace_turn", "notify"],
		}).notNull(),
		cancelledAtMs: integer("cancelled_at_ms"),
		catchUp: text("catch_up", { enum: ["skip", "latest", "all"] }).notNull(),
		completedAtMs: integer("completed_at_ms"),
		createdAtMs: integer("created_at_ms").notNull(),
		dedupeKey: text("dedupe_key"),
		graceMs: integer("grace_ms").notNull(),
		id: text("id").primaryKey(),
		lastRunAtMs: integer("last_run_at_ms"),
		maxAttempts: integer("max_attempts").notNull(),
		maxRuns: integer("max_runs"),
		nextRunAtMs: integer("next_run_at_ms"),
		ownerId: text("owner_id").notNull(),
		ownerIsAdmin: integer("owner_is_admin", { mode: "boolean" }),
		ownerKind: text("owner_kind", {
			enum: ["user", "agent", "plugin", "system"],
		}).notNull(),
		ownerPluginId: text("owner_plugin_id"),
		pausedAtMs: integer("paused_at_ms"),
		prompt: text("prompt").notNull(),
		recurrenceJson: text("recurrence_json").notNull(),
		recurrenceKind: text("recurrence_kind", {
			enum: ["once", "interval", "calendar"],
		}).notNull(),
		respectQuietHours: integer("respect_quiet_hours", { mode: "boolean" }).notNull().default(false),
		revision: integer("revision").notNull().default(1),
		runCount: integer("run_count").notNull().default(0),
		source: text("source").notNull(),
		status: text("status", {
			enum: ["active", "paused", "completed", "cancelled", "failed"],
		})
			.notNull()
			.default("active"),
		targetChatObjectId: text("target_chat_object_id").references(() => chatObjects.id, {
			onDelete: "set null",
		}),
		targetSessionId: text("target_session_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		timeZone: text("time_zone").notNull(),
		title: text("title").notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		index("schedules_due_idx").on(table.status, table.nextRunAtMs),
		index("schedules_target_idx").on(table.targetSessionId, table.status, table.nextRunAtMs),
		uniqueIndex("schedules_dedupe_unique")
			.on(table.dedupeKey)
			.where(sql`${table.dedupeKey} IS NOT NULL`),
	],
);

/**
 * One materialized due time. The occurrence key makes materialization idempotent; the snapshot
 * freezes what the schedule meant when it was queued. Manual runs use a separate key so they can
 * coexist with a regular occurrence at the same instant.
 */
export const scheduleOccurrences = sqliteTable(
	"schedule_occurrences",
	{
		attempt: integer("attempt").notNull().default(0),
		availableAtMs: integer("available_at_ms").notNull(),
		createdAtMs: integer("created_at_ms").notNull(),
		error: text("error"),
		finishedAtMs: integer("finished_at_ms"),
		id: text("id").primaryKey(),
		leaseExpiresAtMs: integer("lease_expires_at_ms"),
		leaseOwner: text("lease_owner"),
		maxAttempts: integer("max_attempts").notNull().default(3),
		messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
		occurrenceKey: text("occurrence_key").notNull(),
		resultJson: text("result_json"),
		scheduleId: text("schedule_id")
			.notNull()
			.references(() => schedules.id, { onDelete: "cascade" }),
		scheduleRevision: integer("schedule_revision").notNull(),
		scheduledForMs: integer("scheduled_for_ms").notNull(),
		snapshotJson: text("snapshot_json").notNull(),
		startedAtMs: integer("started_at_ms"),
		status: text("status", {
			enum: [
				"pending",
				"claimed",
				"running",
				"succeeded",
				"failed",
				"skipped",
				"uncertain",
				"cancelled",
			],
		})
			.notNull()
			.default("pending"),
		submissionRequestId: text("submission_request_id"),
		triggerKind: text("trigger_kind", {
			enum: ["scheduled", "manual", "catch_up"],
		}).notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		uniqueIndex("schedule_occurrences_key_unique").on(table.scheduleId, table.occurrenceKey),
		uniqueIndex("schedule_occurrences_scheduled_unique")
			.on(table.scheduleId, table.scheduledForMs)
			.where(sql`${table.triggerKind} = 'scheduled'`),
		index("schedule_occurrences_claim_idx").on(table.status, table.availableAtMs),
		index("schedule_occurrences_lease_idx").on(table.status, table.leaseExpiresAtMs),
		index("schedule_occurrences_schedule_idx").on(table.scheduleId, table.scheduledForMs),
	],
);

/**
 * Admin chat snapshot: a local logical checkpoint of one chat's recoverable context. The payload
 * captures the visible transcript, the conversation-scoped active memories, and the durable
 * committed entries that back the model context. Applying a snapshot reconciles conversation
 * memories and resets the durable context generation; shared/global/user/persona memory is never
 * included or restored, and an undo checkpoint is captured before every apply.
 */
export const chatSnapshots = sqliteTable(
	"chat_snapshots",
	{
		appliedAt: text("applied_at"),
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		createdAt: text("created_at").notNull().default(now),
		createdBy: text("created_by").notNull(),
		durableConversationId: text("durable_conversation_id"),
		id: text("id").primaryKey(),
		payloadJson: text("payload_json").notNull(),
		/** `undo` snapshots are captured automatically right before an apply mutates state. */
		purpose: text("purpose", { enum: ["checkpoint", "undo"] })
			.notNull()
			.default("checkpoint"),
		restoredFromId: text("restored_from_id"),
		status: text("status", { enum: ["active", "applied"] })
			.notNull()
			.default("active"),
		title: text("title"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [index("chat_snapshots_conversation_idx").on(table.conversationId, table.createdAt)],
);

/**
 * Per-conversation social familiarity profile (`HumanProfile`), compatible with DSH
 * `human-profiles.json`. Tracks interaction cadence, who initiates, proactive response rate,
 * explicit refusal / consecutive unanswered cooldowns, active hour histogram, and derived
 * familiarity level (`L0` / `L1` / `L2`).
 */
export const socialProfiles = sqliteTable(
	"social_profiles",
	{
		activeHoursJson: text("active_hours_json").notNull().default("{}"),
		conversationId: text("conversation_id")
			.primaryKey()
			.references(() => conversations.id, { onDelete: "cascade" }),
		createdAt: text("created_at").notNull().default(now),
		dayKey: text("day_key"),
		interactions: integer("interactions").notNull().default(0),
		level: text("level", { enum: ["L0", "L1", "L2"] })
			.notNull()
			.default("L0"),
		otherFirst: integer("other_first").notNull().default(0),
		proactiveAnswered: integer("proactive_answered").notNull().default(0),
		proactiveSent: integer("proactive_sent").notNull().default(0),
		proactiveToday: integer("proactive_today").notNull().default(0),
		refusedAt: integer("refused_at"),
		refusedCount: integer("refused_count").notNull().default(0),
		selfFirst: integer("self_first").notNull().default(0),
		silentUntil: integer("silent_until"),
		unansweredAt: integer("unanswered_at"),
		unansweredStreak: integer("unanswered_streak").notNull().default(0),
		updatedAt: text("updated_at").notNull().default(now),
		warm: integer("warm", { mode: "boolean" }).notNull().default(false),
	},
	(table) => [index("social_profiles_level_idx").on(table.level, table.silentUntil)],
);

/**
 * User-space compressed tool description overrides and upstream source fingerprints.
 * Applied dynamically at runtime without modifying plugin or MCP server source code.
 */
export const toolCompressionOverrides = sqliteTable(
	"tool_compression_overrides",
	{
		compressedAtMs: integer("compressed_at_ms"),
		compressedBy: text("compressed_by", { enum: ["manual", "workspace_agent", "auto_hook"] }),
		compressedDescription: text("compressed_description"),
		compressedSourceHash: text("compressed_source_hash"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		lastSeenDescription: text("last_seen_description").notNull(),
		lastSeenHash: text("last_seen_hash").notNull(),
		lastSeenAtMs: integer("last_seen_at_ms").notNull(),
		sourceId: text("source_id").notNull(),
		sourceKind: text("source_kind", { enum: ["mcp", "plugin", "builtin"] }).notNull(),
		toolName: text("tool_name").primaryKey(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [index("tool_compression_source_idx").on(table.sourceKind, table.sourceId)],
);
