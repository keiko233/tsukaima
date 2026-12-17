import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { conversations } from "./conversations.ts";

/**
 * Durable parent-child lineage link connecting a root Chat conversation to spawned Workspace,
 * Goal, or Maintenance agents with a frozen AuthChain snapshot.
 */
export const agentLinks = sqliteTable(
	"agent_links",
	{
		agentId: text("agent_id").primaryKey(),
		traceId: text("trace_id").notNull(),
		chainId: text("chain_id").notNull(),
		parentAgentId: text("parent_agent_id"),
		parentSessionId: text("parent_session_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		childSessionId: text("child_session_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		surface: text("surface", {
			enum: ["chat", "workspace", "goal", "maintenance", "realtime"],
		}).notNull(),
		workspaceKind: text("workspace_kind"),
		runId: text("run_id"),
		status: text("status", {
			enum: [
				"active",
				"paused_awaiting_user",
				"waiting_for_parent",
				"completed",
				"failed",
				"cancelled",
			],
		})
			.notNull()
			.default("active"),
		authChainSnapshotJson: text("auth_chain_snapshot_json").notNull(),
		pendingQuestionSteerId: text("pending_question_steer_id"),
		createdAtMs: integer("created_at_ms").notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
		closedAtMs: integer("closed_at_ms"),
	},
	(table) => [
		index("agent_links_parent_status_idx").on(table.parentSessionId, table.status),
		index("agent_links_trace_idx").on(table.traceId),
		index("agent_links_child_session_idx").on(table.childSessionId),
	],
);

/**
 * Durable bidirectional steer message persisted between linked agents (Chat <-> Workspace/Goal).
 */
export const agentSteers = sqliteTable(
	"agent_steers",
	{
		id: text("id").primaryKey(),
		traceId: text("trace_id").notNull(),
		chainId: text("chain_id").notNull(),
		fromAgentId: text("from_agent_id").notNull(),
		toAgentId: text("to_agent_id").notNull(),
		direction: text("direction", { enum: ["down", "up"] }).notNull(),
		kind: text("kind", {
			enum: ["followup", "answer", "question", "blocker", "progress", "abort"],
		}).notNull(),
		senderPrincipalId: text("sender_principal_id"),
		senderIsAdmin: integer("sender_is_admin").notNull().default(0),
		payloadJson: text("payload_json").notNull(),
		awaitReply: integer("await_reply").notNull().default(0),
		replyToSteerId: text("reply_to_steer_id"),
		deliveryState: text("delivery_state", {
			enum: ["queued", "delivered", "answered", "expired", "dropped"],
		})
			.notNull()
			.default("queued"),
		createdAtMs: integer("created_at_ms").notNull(),
		deliveredAtMs: integer("delivered_at_ms"),
		answeredAtMs: integer("answered_at_ms"),
	},
	(table) => [
		index("agent_steers_target_state_idx").on(
			table.toAgentId,
			table.deliveryState,
			table.createdAtMs,
		),
		index("agent_steers_trace_idx").on(table.traceId, table.createdAtMs),
		index("agent_steers_reply_idx").on(table.replyToSteerId),
	],
);
