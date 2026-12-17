import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { chatObjects, conversations } from "./conversations.ts";
import { now } from "./internal.ts";

export const goals = sqliteTable(
	"goals",
	{
		activeExecutionId: text("active_execution_id"),
		activeJobId: text("active_job_id"),
		adapterKind: text("adapter_kind").notNull().default("device"),
		allowedCapabilitiesJson: text("allowed_capabilities_json").notNull().default("[]"),
		budgetJson: text("budget_json").notNull(),
		checklistJson: text("checklist_json").notNull().default("[]"),
		checkpointJson: text("checkpoint_json").notNull().default("{}"),
		constraintsJson: text("constraints_json").notNull().default("[]"),
		createdAt: text("created_at").notNull().default(now),
		durableConversationId: text("durable_conversation_id").notNull(),
		failureReason: text("failure_reason"),
		id: text("id").primaryKey(),
		idempotencyKey: text("idempotency_key"),
		lastHeartbeatAt: text("last_heartbeat_at"),
		nextRunAt: text("next_run_at"),
		notificationStateJson: text("notification_state_json").notNull().default("{}"),
		objective: text("objective").notNull(),
		originChatKind: text("origin_chat_kind"),
		ownerDisplayName: text("owner_display_name"),
		ownerIsAdmin: integer("owner_is_admin").notNull().default(0),
		ownerPlatformId: text("owner_platform_id"),
		ownerUserId: text("owner_user_id"),
		parentChatObjectId: text("parent_chat_object_id").references(() => chatObjects.id, {
			onDelete: "set null",
		}),
		parentSessionId: text("parent_session_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		sessionId: text("session_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		stage: text("stage").notNull().default("init"),
		status: text("status", {
			enum: [
				"pending",
				"running",
				"waiting",
				"paused",
				"needs_attention",
				"completed",
				"failed",
				"cancelling",
				"cancelled",
			],
		})
			.notNull()
			.default("pending"),
		stopPolicyJson: text("stop_policy_json").notNull().default("{}"),
		summary: text("summary"),
		targetId: text("target_id"),
		title: text("title").notNull(),
		updatedAt: text("updated_at").notNull().default(now),
		usageJson: text("usage_json").notNull().default("{}"),
		version: integer("version").notNull().default(1),
		traceId: text("trace_id"),
		chainId: text("chain_id"),
		agentId: text("agent_id"),
		authChainSnapshotJson: text("auth_chain_snapshot_json"),
		notebookKey: text("notebook_key"),
	},
	(table) => [
		index("goals_status_next_run_idx").on(table.status, table.nextRunAt),
		index("goals_parent_session_idx").on(table.parentSessionId, table.updatedAt),
		index("goals_target_status_idx").on(table.targetId, table.status),
		uniqueIndex("goals_session_unique").on(table.sessionId),
		uniqueIndex("goals_parent_idempotency_unique").on(table.parentSessionId, table.idempotencyKey),
	],
);

export const goalEvents = sqliteTable(
	"goal_events",
	{
		actorId: text("actor_id"),
		actorKind: text("actor_kind").notNull().default("system"),
		createdAt: text("created_at").notNull().default(now),
		eventType: text("event_type").notNull(),
		goalId: text("goal_id")
			.notNull()
			.references(() => goals.id, { onDelete: "cascade" }),
		id: text("id").primaryKey(),
		idempotencyKey: text("idempotency_key"),
		payloadJson: text("payload_json").notNull().default("{}"),
		seq: integer("seq").notNull(),
	},
	(table) => [
		uniqueIndex("goal_events_goal_seq_unique").on(table.goalId, table.seq),
		uniqueIndex("goal_events_goal_idempotency_unique").on(table.goalId, table.idempotencyKey),
		index("goal_events_goal_time_idx").on(table.goalId, table.createdAt),
	],
);
