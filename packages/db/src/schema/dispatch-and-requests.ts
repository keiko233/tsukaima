import {
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	unique,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { chatObjects, conversations } from "./conversations.ts";
import { now } from "./internal.ts";

/**
 * Durable reply-dispatch ledger: one row per assistant answer that must reach a channel.
 *
 * The row is claimed before the send and keyed by `(conversationId, durableEntryId)`, so a
 * restart can find exactly the answers it has not dispatched without guessing how far back to
 * look or assuming entry ids are ordered.
 */
export const replyDispatchIntents = sqliteTable(
	"reply_dispatch_intents",
	{
		claimedAtMs: integer("claimed_at_ms").notNull(),
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		durableEntryId: text("durable_entry_id").notNull(),
		/** Set when the claimed outbound message row exists. */
		messageId: text("message_id"),
		state: text("state", { enum: ["claimed", "settled"] }).notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.conversationId, table.durableEntryId] }),
		index("reply_dispatch_intents_state_idx").on(table.state, table.claimedAtMs),
	],
);

/**
 * Durable turn expectation: one row per user turn admitted for a reply, written *before* the
 * durable submission exists.
 *
 * `reply_dispatch_intents` can only be written once the terminal answer entry id is known, which
 * leaves a crash window between the answer commit and the first claim. This row closes that
 * window: recovery resolves the durable submission by `submission_request_id` and dispatches only
 * its exact terminal answer. A conversation with no expectation is never replayed from history,
 * so old, suppressed, and intermediate assistant entries are never resent.
 */
export const replyDispatchExpectations = sqliteTable(
	"reply_dispatch_expectations",
	{
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		createdAtMs: integer("created_at_ms").notNull(),
		/** Terminal answer entry once the submission settled; null while it is still running. */
		durableEntryId: text("durable_entry_id"),
		/**
		 * `chat` turns are dispatched as-is. `background` turns go through proactive marker
		 * handling, so recovery must consume those markers before sending anything.
		 */
		kind: text("kind", { enum: ["background", "chat"] }).notNull(),
		lastDetail: text("last_detail"),
		state: text("state", { enum: ["pending", "settled", "suppressed", "abandoned"] }).notNull(),
		/** Conversation-scoped durable submission request id (`activityId#envelopeId`). */
		submissionRequestId: text("submission_request_id").notNull(),
		/** Owning plugin for a background turn; null for ordinary chat turns. */
		sourcePluginId: text("source_plugin_id"),
		/** Scheduler task that initiated a background turn, when known. */
		sourceTaskId: text("source_task_id"),
		/** Scheduler kind to use if the answer defers itself with `schedule-later`. */
		sourceFollowUpKind: text("source_follow_up_kind"),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.conversationId, table.submissionRequestId] }),
		index("reply_dispatch_expectations_state_idx").on(table.state, table.createdAtMs),
	],
);

/**
 * Durable handoff for a background answer that asked to continue later.
 *
 * The row is written before the reply expectation settles, so a crash after the answer commits
 * cannot lose the follow-up. The owning plugin materializes its own task and then completes the
 * row. The host never writes plugin task tables, preserving plugin ownership.
 */
export const pluginFollowUpIntents = sqliteTable(
	"plugin_follow_up_intents",
	{
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		createdAtMs: integer("created_at_ms").notNull(),
		delayMs: integer("delay_ms").notNull(),
		/** Scheduler kind the plugin should materialize (`proactive`, `remind`, ...). */
		followUpKind: text("follow_up_kind").notNull(),
		id: text("id").primaryKey(),
		pluginId: text("plugin_id").notNull(),
		scheduledForMs: integer("scheduled_for_ms").notNull(),
		sourceTaskId: text("source_task_id"),
		status: text("status", { enum: ["pending", "completed"] }).notNull(),
		submissionRequestId: text("submission_request_id").notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		index("plugin_follow_up_intents_status_idx").on(table.status, table.scheduledForMs),
		index("plugin_follow_up_intents_plugin_idx").on(table.pluginId, table.status),
		uniqueIndex("plugin_follow_up_intents_submission_unique").on(
			table.pluginId,
			table.submissionRequestId,
		),
	],
);

export const requests = sqliteTable(
	"requests",
	{
		accountId: text("account_id").notNull(),
		channelId: text("channel_id").notNull(),
		comment: text("comment"),
		createdAt: text("created_at").notNull().default(now),
		errorMessage: text("error_message"),
		flag: text("flag").notNull(),
		groupExternalId: text("group_external_id"),
		id: text("id").primaryKey(),
		kind: text("kind", {
			enum: ["friend", "group-add", "group-invite"],
		}).notNull(),
		rawJson: text("raw_json"),
		requesterDisplayName: text("requester_display_name"),
		requesterExternalId: text("requester_external_id").notNull(),
		resolutionAction: text("resolution_action", {
			enum: ["approve", "reject"],
		}),
		resolutionReason: text("resolution_reason"),
		resolvedAt: text("resolved_at"),
		status: text("status", {
			enum: ["pending", "approved", "rejected", "failed", "uncertain"],
		})
			.notNull()
			.default("pending"),
		subType: text("sub_type"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		unique("requests_channel_flag_unique").on(table.channelId, table.flag),
		index("requests_status_time_idx").on(table.status, table.createdAt),
		index("requests_group_idx").on(table.groupExternalId),
	],
);

export const personas = sqliteTable("personas", {
	aliasesJson: text("aliases_json").notNull().default("[]"),
	behaviorJson: text("behavior_json").notNull(),
	createdAt: text("created_at").notNull().default(now),
	createdBy: text("created_by"),
	id: text("id").primaryKey(),
	isActive: integer("is_active").notNull().default(1),
	modelPolicyId: text("model_policy_id"),
	name: text("name").notNull(),
	promptJson: text("prompt_json").notNull(),
	summary: text("summary").notNull(),
});

export const personaBindings = sqliteTable(
	"persona_bindings",
	{
		chatKind: text("chat_kind", { enum: ["private", "group"] }),
		chatObjectId: text("chat_object_id").references(() => chatObjects.id, {
			onDelete: "cascade",
		}),
		conversationId: text("conversation_id").references(() => conversations.id, {
			onDelete: "cascade",
		}),
		createdAt: text("created_at").notNull().default(now),
		id: text("id").primaryKey(),
		isActive: integer("is_active").notNull().default(1),
		isGlobal: integer("is_global").notNull(),
		personaId: text("persona_id").notNull(),
	},
	(table) => [
		index("persona_bindings_target_idx").on(
			table.isActive,
			table.isGlobal,
			table.chatKind,
			table.chatObjectId,
			table.conversationId,
		),
	],
);

export const modelPolicies = sqliteTable(
	"model_policies",
	{
		allowedToolsJson: text("allowed_tools_json"),
		capability: text("capability").notNull(),
		createdAt: text("created_at").notNull().default(now),
		dailyBudgetUsd: real("daily_budget_usd"),
		fallbacksJson: text("fallbacks_json").notNull(),
		id: text("id").primaryKey(),
		isActive: integer("is_active").notNull().default(1),
		maxOutputTokens: integer("max_output_tokens"),
		primaryModel: text("primary_model").notNull(),
		primaryProvider: text("primary_provider").notNull(),
		thinkingLevel: text("thinking_level"),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [unique("model_policies_capability_unique").on(table.capability)],
);
