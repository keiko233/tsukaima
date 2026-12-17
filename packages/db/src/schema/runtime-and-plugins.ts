import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import { chatObjects, conversations } from "./conversations.ts";
import { now } from "./internal.ts";

/**
 * Durable prompt injections and reserved turns.
 *
 * `context` hooks are consumed once before the next agent turn. `runtime` hooks stay active
 * until they expire and are re-rendered on every turn (restart countdowns use this). `resume`
 * hooks either wait for a due time or for the next process boot, then submit a turn so the
 * assistant can return to work it promised to finish.
 */
export const promptHooks = sqliteTable(
	"prompt_hooks",
	{
		afterRestart: integer("after_restart", { mode: "boolean" }).notNull().default(false),
		createdAtMs: integer("created_at_ms").notNull(),
		createdBy: text("created_by").notNull(),
		dedupeKey: text("dedupe_key"),
		deliverAtMs: integer("deliver_at_ms"),
		expiresAtMs: integer("expires_at_ms"),
		id: text("id").primaryKey(),
		kind: text("kind", { enum: ["context", "resume", "runtime"] }).notNull(),
		lastError: text("last_error"),
		metadataJson: text("metadata_json").notNull().default("{}"),
		prompt: text("prompt").notNull(),
		sourceSessionId: text("source_session_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		startsAtMs: integer("starts_at_ms").notNull(),
		status: text("status", {
			enum: ["pending", "scheduled", "running", "fired", "cancelled", "failed"],
		}).notNull(),
		targetSessionId: text("target_session_id").references(() => conversations.id, {
			onDelete: "cascade",
		}),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		uniqueIndex("prompt_hooks_dedupe_unique")
			.on(table.dedupeKey)
			.where(sql`${table.dedupeKey} IS NOT NULL`),
		index("prompt_hooks_target_idx").on(table.targetSessionId, table.status),
		index("prompt_hooks_delivery_idx").on(table.status, table.deliverAtMs),
	],
);

/** One graceful restart/update intent. Only one row may be scheduled at a time. */
export const runtimeRestarts = sqliteTable(
	"runtime_restarts",
	{
		completedAtMs: integer("completed_at_ms"),
		createdAtMs: integer("created_at_ms").notNull(),
		executeAtMs: integer("execute_at_ms").notNull(),
		id: text("id").primaryKey(),
		metadataJson: text("metadata_json").notNull().default("{}"),
		mode: text("mode", { enum: ["restart", "update"] }).notNull(),
		reason: text("reason").notNull(),
		requestedBy: text("requested_by").notNull(),
		status: text("status", {
			enum: ["scheduled", "cancelled", "executing", "completed", "failed"],
		}).notNull(),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [index("runtime_restarts_status_idx").on(table.status, table.executeAtMs)],
);

/**
 * One administrator-initiated upstream upgrade. Fast-forward upgrades merge the tracked
 * upstream branch directly; upgrades with local commits run in a governed workspace and are
 * merged back only after the workspace has produced a proposal.
 */
export const runtimeUpgrades = sqliteTable(
	"runtime_upgrades",
	{
		ahead: integer("ahead").notNull().default(0),
		autoFinalize: integer("auto_finalize", { mode: "boolean" }).notNull().default(true),
		behind: integer("behind").notNull().default(0),
		branch: text("branch").notNull(),
		completedAtMs: integer("completed_at_ms"),
		createdAtMs: integer("created_at_ms").notNull(),
		currentCommit: text("current_commit").notNull(),
		currentVersion: text("current_version").notNull(),
		error: text("error"),
		id: text("id").primaryKey(),
		mode: text("mode", { enum: ["fast_forward", "workspace", "image"] }).notNull(),
		remote: text("remote").notNull(),
		restartId: text("restart_id"),
		status: text("status", {
			enum: ["running", "ready", "merging", "restarting", "completed", "failed", "cancelled"],
		}).notNull(),
		targetCommit: text("target_commit").notNull(),
		targetVersion: text("target_version").notNull(),
		taskId: text("task_id"),
		updatedAtMs: integer("updated_at_ms").notNull(),
		upstreamRef: text("upstream_ref").notNull(),
		workspaceSessionId: text("workspace_session_id"),
		worktreePath: text("worktree_path"),
	},
	(table) => [
		index("runtime_upgrades_status_idx").on(table.status, table.createdAtMs),
		index("runtime_upgrades_created_idx").on(table.createdAtMs),
	],
);

/**
 * Legacy host-owned migration ledger from when plugin tables lived in `domain.sqlite`.
 * Plugin migrations now record themselves in each plugin's own database; rows here are
 * deleted as their tables are moved out. The table stays so existing deployments migrate
 * without a destructive core migration.
 */
export const pluginMigrations = sqliteTable(
	"plugin_migrations",
	{
		appliedAt: text("applied_at").notNull().default(now),
		checksum: text("checksum").notNull(),
		durationMs: integer("duration_ms").notNull().default(0),
		id: text("id").primaryKey(),
		pluginId: text("plugin_id").notNull(),
		rollbackSql: text("rollback_sql"),
		status: text("status", { enum: ["applied", "rolled_back", "failed"] })
			.notNull()
			.default("applied"),
		version: text("version").notNull(),
	},
	(table) => [
		unique("plugin_migrations_plugin_version_unique").on(table.pluginId, table.version),
		index("plugin_migrations_plugin_idx").on(table.pluginId, table.appliedAt),
	],
);

export const pluginKvStorage = sqliteTable(
	"plugin_kv_storage",
	{
		key: text("key").notNull(),
		pluginId: text("plugin_id").notNull(),
		scope: text("scope", { enum: ["global", "conversation"] }).notNull(),
		scopeKey: text("scope_key").notNull().default(""),
		updatedAt: text("updated_at").notNull().default(now),
		valueJson: text("value_json").notNull(),
	},
	(table) => [
		unique("plugin_kv_storage_unique").on(table.pluginId, table.scope, table.scopeKey, table.key),
		index("plugin_kv_storage_plugin_idx").on(table.pluginId, table.scope, table.scopeKey),
	],
);

export const pluginTasks = sqliteTable(
	"plugin_tasks",
	{
		attempts: integer("attempts").notNull().default(0),
		chatObjectId: text("chat_object_id").references(() => chatObjects.id, {
			onDelete: "set null",
		}),
		conversationId: text("conversation_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		createdAtMs: integer("created_at_ms").notNull(),
		dedupeKey: text("dedupe_key"),
		id: text("id").primaryKey(),
		intervalMs: integer("interval_ms"),
		kind: text("kind").notNull(),
		logsJson: text("logs_json").notNull().default("[]"),
		maxAttempts: integer("max_attempts").notNull().default(3),
		nextRunAtMs: integer("next_run_at_ms").notNull(),
		outcomeJson: text("outcome_json"),
		payloadJson: text("payload_json"),
		permissionsJson: text("permissions_json").notNull().default("[]"),
		pluginId: text("plugin_id").notNull(),
		status: text("status", {
			enum: ["pending", "running", "completed", "failed", "cancelled"],
		})
			.notNull()
			.default("pending"),
		updatedAtMs: integer("updated_at_ms").notNull(),
	},
	(table) => [
		index("plugin_tasks_due_idx").on(table.status, table.nextRunAtMs),
		index("plugin_tasks_plugin_dedupe_idx").on(table.pluginId, table.dedupeKey),
		index("plugin_tasks_plugin_status_idx").on(table.pluginId, table.status),
	],
);

export const pluginInstallStates = sqliteTable("plugin_install_states", {
	backupJson: text("backup_json"),
	failureCount: integer("failure_count").notNull().default(0),
	installedVersion: text("installed_version").notNull(),
	kind: text("kind", { enum: ["builtin", "first-party", "third-party"] }).notNull(),
	manifestJson: text("manifest_json").notNull(),
	pluginId: text("plugin_id").primaryKey(),
	quarantineReason: text("quarantine_reason"),
	quarantinedAt: text("quarantined_at"),
	retainData: integer("retain_data").notNull().default(1),
	updatedAt: text("updated_at").notNull().default(now),
});
