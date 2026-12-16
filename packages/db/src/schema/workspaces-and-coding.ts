import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { chatObjects, conversations, messages } from "./conversations.ts";

export const codingTasks = sqliteTable(
	"coding_tasks",
	{
		artifactsJson: text("artifacts_json").notNull().default("[]"),
		baseRef: text("base_ref").notNull(),
		constraintsJson: text("constraints_json").notNull(),
		createdAtMs: integer("created_at_ms").notNull(),
		goal: text("goal").notNull(),
		id: text("id").primaryKey(),
		logsJson: text("logs_json").notNull().default("[]"),
		mode: text("mode", { enum: ["analysis", "patch", "proposal", "maintenance"] }).notNull(),
		sourceConversationId: text("source_conversation_id").notNull(),
		status: text("status", {
			enum: [
				"awaiting_approval",
				"approved",
				"cancelled",
				"completed",
				"deploying",
				"failed",
				"in_progress",
				"pending",
			],
		}).notNull(),
		timelineJson: text("timeline_json").notNull().default("[]"),
		updatedAtMs: integer("updated_at_ms").notNull(),
		worktreePath: text("worktree_path"),
	},
	(table) => [
		index("coding_tasks_status_idx").on(table.status, table.updatedAtMs),
		index("coding_tasks_conversation_idx").on(table.sourceConversationId, table.updatedAtMs),
	],
);

export const codingApprovals = sqliteTable(
	"coding_approvals",
	{
		action: text("action").notNull(),
		createdAtMs: integer("created_at_ms").notNull(),
		expiresAtMs: integer("expires_at_ms").notNull(),
		id: text("id").primaryKey(),
		note: text("note"),
		proposalId: text("proposal_id"),
		requestedBy: text("requested_by").notNull(),
		resolvedAtMs: integer("resolved_at_ms"),
		resolvedBy: text("resolved_by"),
		status: text("status", { enum: ["approved", "expired", "pending", "rejected"] }).notNull(),
		taskId: text("task_id").notNull(),
	},
	(table) => [
		index("coding_approvals_status_idx").on(table.status, table.expiresAtMs),
		index("coding_approvals_task_idx").on(table.taskId),
	],
);

export const codingProposals = sqliteTable(
	"coding_proposals",
	{
		artifactMetadataJson: text("artifact_metadata_json"),
		changedFilesJson: text("changed_files_json").notNull().default("[]"),
		createdAtMs: integer("created_at_ms").notNull(),
		diff: text("diff").notNull(),
		diffChecksum: text("diff_checksum").notNull().default(""),
		envChangesJson: text("env_changes_json").notNull().default("[]"),
		evidenceJson: text("evidence_json"),
		id: text("id").primaryKey(),
		motivation: text("motivation").notNull().default(""),
		requiresRestart: integer("requires_restart").notNull().default(0),
		riskAssessment: text("risk_assessment").notNull(),
		rollbackNotes: text("rollback_notes").notNull(),
		sourceRevision: text("source_revision").notNull().default(""),
		status: text("status", {
			enum: [
				"approved",
				"cancelled",
				"deployed",
				"deploying",
				"draft",
				"failed",
				"pending_approval",
				"rejected",
				"rolled_back",
			],
		}).notNull(),
		taskId: text("task_id").notNull(),
		testResultJson: text("test_result_json"),
		title: text("title").notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		index("coding_proposals_task_idx").on(table.taskId, table.updatedAtMs),
		index("coding_proposals_status_idx").on(table.status),
	],
);

export const codingDeployments = sqliteTable(
	"coding_deployments",
	{
		/**
		 * Exact identity of the bytes this deployment claims to have applied. `null` means the
		 * deployment cannot be verified; reconciliation must settle it `manual_apply_required`.
		 */
		appliedIdentityJson: text("applied_identity_json"),
		artifactMetadataJson: text("artifact_metadata_json"),
		createdAtMs: integer("created_at_ms").notNull(),
		createdBy: text("created_by").notNull(),
		id: text("id").primaryKey(),
		postCheckJson: text("post_check_json"),
		preCheckJson: text("pre_check_json"),
		/** Exact identity that was live before this deployment, and what a rollback restores. */
		previousIdentityJson: text("previous_identity_json"),
		proposalId: text("proposal_id").notNull(),
		reloadedAtMs: integer("reloaded_at_ms"),
		rollbackOfId: text("rollback_of_id"),
		rollbackPlan: text("rollback_plan").notNull(),
		sourceRevision: text("source_revision").notNull(),
		status: text("status", {
			enum: [
				"pending",
				"scheduled",
				"deployed",
				"failed",
				"rolled_back",
				"cancelled",
				"manual_apply_required",
			],
		}).notNull(),
		taskId: text("task_id").notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		index("coding_deployments_proposal_idx").on(table.proposalId, table.createdAtMs),
		index("coding_deployments_task_idx").on(table.taskId, table.createdAtMs),
		index("coding_deployments_status_idx").on(table.status, table.updatedAtMs),
	],
);

/**
 * A workspace is the execution-facing side of a chat object: one durable conversation whose
 * agent owns a coding task and can inspect or patch the running repository through native Pi
 * workspace tools. The conversation and chat object are ordinary session rows so
 * transcripts, live runs, and queue/interrupt semantics stay shared with chat.
 */
export const workspaceSessions = sqliteTable(
	"workspace_sessions",
	{
		baseRef: text("base_ref").notNull(),
		chatObjectId: text("chat_object_id")
			.notNull()
			.references(() => chatObjects.id, { onDelete: "cascade" }),
		createdAtMs: integer("created_at_ms").notNull(),
		goal: text("goal"),
		id: text("id")
			.primaryKey()
			.references(() => conversations.id, { onDelete: "cascade" }),
		mode: text("mode", {
			enum: ["analysis", "patch", "proposal", "maintenance"],
		}).notNull(),
		parentSessionId: text("parent_session_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		repositoryRoot: text("repository_root").notNull(),
		sandboxPath: text("sandbox_path"),
		tagsJson: text("tags_json").notNull().default("[]"),
		taskId: text("task_id").references(() => codingTasks.id, { onDelete: "set null" }),
		updatedAtMs: integer("updated_at_ms").notNull(),
		workspaceKind: text("workspace_kind", {
			enum: ["coding", "maintenance", "sandbox", "mcp_task", "compute"],
		})
			.notNull()
			.default("coding"),
		ownerUserId: text("owner_user_id"),
		mcpServersJson: text("mcp_servers_json").notNull().default("[]"),
		traceId: text("trace_id"),
		chainId: text("chain_id"),
		agentId: text("agent_id"),
		authChainSnapshotJson: text("auth_chain_snapshot_json"),
	},
	(table) => [
		index("workspace_sessions_task_idx").on(table.taskId),
		index("workspace_sessions_parent_idx").on(table.parentSessionId),
		index("workspace_sessions_recent_idx").on(table.updatedAtMs),
	],
);

/**
 * A workspace-local execution checklist. These rows belong to the coding task, not to the
 * long-term memory store: they are replaced atomically by the agent and survive compaction.
 */
export const workspaceTodos = sqliteTable(
	"workspace_todos",
	{
		content: text("content").notNull(),
		createdAtMs: integer("created_at_ms").notNull(),
		id: text("id").primaryKey(),
		sortOrder: integer("sort_order").notNull(),
		status: text("status", {
			enum: ["pending", "in_progress", "completed", "cancelled"],
		}).notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
		workspaceSessionId: text("workspace_session_id")
			.notNull()
			.references(() => workspaceSessions.id, { onDelete: "cascade" }),
	},
	(table) => [index("workspace_todos_workspace_idx").on(table.workspaceSessionId, table.sortOrder)],
);

/**
 * A conversation the user explicitly pulled into a workspace turn. The reference is retained so
 * the inspector can show provenance without subscribing the workspace to future messages.
 */
export const workspaceReferences = sqliteTable(
	"workspace_references",
	{
		createdAtMs: integer("created_at_ms").notNull(),
		id: text("id").primaryKey(),
		messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
		sourceSessionId: text("source_session_id")
			.notNull()
			.references(() => workspaceSessions.id, { onDelete: "cascade" }),
		targetSessionId: text("target_session_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("workspace_references_source_idx").on(table.sourceSessionId, table.createdAtMs),
		index("workspace_references_target_idx").on(table.targetSessionId),
	],
);
