import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { conversations } from "./conversations.ts";

/**
 * Durable pre-execution action ledger and outbox for managed blocking/async agent tasks
 * (explicitly opted-in plugin tools, native SEP-1686 or detached MCP calls, exec/code_run
 * processes, and external pollable jobs).
 */
export const agentTasks = sqliteTable(
	"agent_tasks",
	{
		id: text("id").primaryKey(),
		traceId: text("trace_id").notNull(),
		rootConversationId: text("root_conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		ownerSessionId: text("owner_session_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		ownerDurableConversationId: text("owner_durable_conversation_id").notNull(),
		ownerSurface: text("owner_surface", {
			enum: ["chat", "workspace", "goal", "maintenance"],
		}).notNull(),
		ownerAgentId: text("owner_agent_id"),
		originRunId: text("origin_run_id"),
		originToolCallId: text("origin_tool_call_id"),
		originMessageSeq: integer("origin_message_seq").notNull().default(0),
		parentTaskId: text("parent_task_id"),
		driver: text("driver", {
			enum: ["plugin_tool", "mcp_native", "mcp_detached", "exec_process", "async_job", "wait"],
		}).notNull(),
		toolName: text("tool_name").notNull(),
		canonicalName: text("canonical_name").notNull(),
		serverId: text("server_id"),
		externalTaskId: text("external_task_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		sideEffect: text("side_effect", {
			enum: ["read_only", "idempotent_write", "mutating"],
		}).notNull(),
		argsSummaryJson: text("args_summary_json").notNull().default("{}"),
		replayPayloadJson: text("replay_payload_json"),
		status: text("status", {
			enum: [
				"queued",
				"running",
				"waiting_input",
				"completed",
				"failed",
				"cancelled",
				"timed_out",
				"uncertain",
			],
		})
			.notNull()
			.default("queued"),
		detached: integer("detached").notNull().default(0),
		blockingMode: text("blocking_mode", {
			enum: ["auto_detach", "always_async"],
		}).notNull(),
		wakeupPolicy: text("wakeup_policy", {
			enum: ["auto_wake", "inject_on_next_turn", "silent"],
		})
			.notNull()
			.default("auto_wake"),
		cancelOnParentInterrupt: integer("cancel_on_parent_interrupt").notNull().default(0),
		inlineGraceMs: integer("inline_grace_ms").notNull(),
		maxDurationMs: integer("max_duration_ms").notNull(),
		deadlineAtMs: integer("deadline_at_ms").notNull(),
		heartbeatAtMs: integer("heartbeat_at_ms").notNull(),
		progressCurrent: integer("progress_current"),
		progressTotal: integer("progress_total"),
		progressMessage: text("progress_message"),
		inputRequestJson: text("input_request_json"),
		resultSummaryJson: text("result_summary_json"),
		resultArtifactPath: text("result_artifact_path"),
		outputMediaIdsJson: text("output_media_ids_json").notNull().default("[]"),
		errorCode: text("error_code"),
		errorMessage: text("error_message"),
		retryable: integer("retryable").notNull().default(0),
		authChainSnapshotJson: text("auth_chain_snapshot_json").notNull(),
		ownerPrincipalId: text("owner_principal_id"),
		createdAtMs: integer("created_at_ms").notNull(),
		startedAtMs: integer("started_at_ms"),
		detachedAtMs: integer("detached_at_ms"),
		updatedAtMs: integer("updated_at_ms").notNull(),
		completedAtMs: integer("completed_at_ms"),
		notifiedAtMs: integer("notified_at_ms"),
	},
	(table) => [
		uniqueIndex("agent_tasks_session_idempotency_unique").on(
			table.ownerSessionId,
			table.idempotencyKey,
		),
		index("agent_tasks_owner_status_idx").on(table.ownerSessionId, table.status, table.updatedAtMs),
		index("agent_tasks_durable_status_idx").on(
			table.ownerDurableConversationId,
			table.status,
			table.updatedAtMs,
		),
		index("agent_tasks_status_deadline_idx").on(table.status, table.deadlineAtMs),
		index("agent_tasks_outbox_idx").on(table.detached, table.notifiedAtMs, table.completedAtMs),
		index("agent_tasks_external_idx").on(table.driver, table.serverId, table.externalTaskId),
	],
);

/** Append-only per-task lifecycle timeline for diagnostics, audit, and WebUI inspection. */
export const agentTaskEvents = sqliteTable(
	"agent_task_events",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => agentTasks.id, { onDelete: "cascade" }),
		seq: integer("seq").notNull(),
		kind: text("kind", {
			enum: [
				"created",
				"started",
				"detached",
				"progress",
				"input_required",
				"input_supplied",
				"heartbeat",
				"completed",
				"failed",
				"cancelled",
				"timed_out",
				"uncertain",
				"wakeup_sent",
				"reconciled",
			],
		}).notNull(),
		payloadJson: text("payload_json").notNull().default("{}"),
		createdAtMs: integer("created_at_ms").notNull(),
	},
	(table) => [uniqueIndex("agent_task_events_task_seq_unique").on(table.taskId, table.seq)],
);
