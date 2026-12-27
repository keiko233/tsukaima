import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
	unique,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./auth-and-users.ts";
import { conversations } from "./conversations.ts";
import { now } from "./internal.ts";

export const memories = sqliteTable(
	"memories",
	{
		confidence: real("confidence").notNull().default(1),
		content: text("content").notNull(),
		conversationId: text("conversation_id").references(() => conversations.id, {
			onDelete: "cascade",
		}),
		createdAt: text("created_at").notNull().default(now),
		createdBy: text("created_by", {
			enum: ["agent", "user", "migration", "system", "task"],
		}).notNull(),
		dedupeKey: text("dedupe_key"),
		embeddingJson: text("embedding_json"),
		embeddingModel: text("embedding_model"),
		evidenceJson: text("evidence_json"),
		expiresAt: text("expires_at"),
		extractionModel: text("extraction_model"),
		extractionPromptVersion: text("extraction_prompt_version"),
		id: text("id").primaryKey(),
		importance: real("importance").notNull().default(0.5),
		kind: text("kind").notNull(),
		pinned: integer("pinned").notNull().default(0),
		projectId: text("project_id"),
		revokedAt: text("revoked_at"),
		scope: text("scope", {
			enum: ["global", "persona", "user", "conversation", "project", "ephemeral"],
		}).notNull(),
		sourceActivityId: text("source_activity_id"),
		sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		sourceEntryId: text("source_entry_id"),
		sourceMessageId: text("source_message_id"),
		status: text("status", {
			enum: ["active", "pending", "rejected", "expired", "revoked"],
		})
			.notNull()
			.default("active"),
		subjectUserId: text("subject_user_id").references(() => users.id, { onDelete: "cascade" }),
		summary: text("summary").notNull(),
		updatedAt: text("updated_at").notNull().default(now),
		visibility: text("visibility").notNull().default("private"),
	},
	(table) => [
		index("memories_scope_idx").on(
			table.scope,
			table.subjectUserId,
			table.conversationId,
			table.updatedAt,
		),
		index("memories_status_scope_expiry_idx").on(table.status, table.scope, table.expiresAt),
		uniqueIndex("memories_dedupe_key_unique")
			.on(table.dedupeKey)
			.where(sql`${table.dedupeKey} IS NOT NULL`),
		index("memories_content_idx").on(table.summary),
	],
);

/**
 * Durable cursor of the background semantic memory consolidation for one conversation. The
 * watermark marks the last settled message folded into the warm state; `pendingSince` and
 * `pendingMessages` drive the idle debounce, and the failure columns bound retries of one batch
 * (identified by `failedBatchKey`) so a malformed model output is dropped instead of looping.
 */
export const memoryConsolidationState = sqliteTable("memory_consolidation_state", {
	conversationId: text("conversation_id")
		.primaryKey()
		.references(() => conversations.id, { onDelete: "cascade" }),
	createdAt: text("created_at").notNull().default(now),
	droppedBatches: integer("dropped_batches").notNull().default(0),
	failedBatchKey: text("failed_batch_key"),
	failureCount: integer("failure_count").notNull().default(0),
	lastError: text("last_error"),
	lastRunAt: text("last_run_at"),
	pendingMessages: integer("pending_messages").notNull().default(0),
	pendingSince: text("pending_since"),
	updatedAt: text("updated_at").notNull().default(now),
	watermarkMessageId: text("watermark_message_id"),
	watermarkOccurredAt: text("watermark_occurred_at"),
});

export const plugins = sqliteTable(
	"plugins",
	{
		apiVersion: text("api_version").notNull(),
		configJson: text("config_json"),
		configSchemaJson: text("config_schema_json"),
		enabled: integer("enabled").notNull().default(0),
		id: text("id").primaryKey(),
		installedAt: text("installed_at").notNull().default(now),
		kind: text("kind", { enum: ["builtin", "first-party", "third-party"] }).notNull(),
		manifestJson: text("manifest_json").notNull(),
		name: text("name").notNull(),
		runMode: text("run_mode", { enum: ["host", "worker"] }).notNull(),
		updatedAt: text("updated_at").notNull().default(now),
		version: text("version").notNull(),
	},
	(table) => [
		unique("plugins_name_unique").on(table.name),
		index("plugins_enabled_idx").on(table.enabled, table.kind),
	],
);

export const policies = sqliteTable("policies", {
	conversationId: text("conversation_id").references(() => conversations.id, {
		onDelete: "cascade",
	}),
	createdAt: text("created_at").notNull().default(now),
	id: text("id").primaryKey(),
	isActive: integer("is_active").notNull().default(1),
	policyJson: text("policy_json").notNull(),
	scope: text("scope", { enum: ["global", "conversation", "plugin", "model", "coding"] }).notNull(),
	updatedAt: text("updated_at").notNull().default(now),
});

export const auditLog = sqliteTable(
	"audit_log",
	{
		action: text("action").notNull(),
		actorId: text("actor_id"),
		actorKind: text("actor_kind", { enum: ["user", "agent", "plugin", "system"] }).notNull(),
		id: text("id").primaryKey(),
		occurredAt: text("occurred_at").notNull(),
		payloadJson: text("payload_json"),
		reason: text("reason"),
		result: text("result", { enum: ["ok", "denied", "failed"] }).notNull(),
		targetId: text("target_id"),
		targetKind: text("target_kind").notNull(),
	},
	(table) => [index("audit_time_idx").on(table.occurredAt)],
);

export const media = sqliteTable(
	"media",
	{
		createdAt: text("created_at").notNull().default(now),
		durationMs: integer("duration_ms"),
		expiresAt: text("expires_at"),
		favorite: integer("favorite").notNull().default(0),
		height: integer("height"),
		id: text("id").primaryKey(),
		kind: text("kind", { enum: ["image", "sticker", "audio", "video", "file"] }).notNull(),
		metadataJson: text("metadata_json"),
		mimeType: text("mime_type").notNull(),
		sha256: text("sha256").notNull(),
		sizeBytes: integer("size_bytes").notNull(),
		source: text("source", {
			enum: ["channel", "webui", "migration", "generated"],
		}).notNull(),
		sourceUrl: text("source_url"),
		width: integer("width"),
	},
	(table) => [
		index("media_created_id_idx").on(table.createdAt, table.id),
		index("media_kind_created_id_idx").on(table.kind, table.createdAt, table.id),
		index("media_favorite_created_id_idx").on(table.favorite, table.createdAt, table.id),
		index("media_sha256_idx").on(table.sha256),
	],
);

/**
 * Append-only provenance records for canonical `media` rows. Because bytes are deduplicated by
 * sha256, one media row may accumulate many origins across conversations, tools, and channels.
 */
export const mediaOrigins = sqliteTable(
	"media_origins",
	{
		conversationId: text("conversation_id"),
		createdAt: text("created_at").notNull().default(now),
		id: text("id").primaryKey(),
		mediaId: text("media_id")
			.notNull()
			.references(() => media.id, { onDelete: "cascade" }),
		messageId: text("message_id"),
		model: text("model"),
		origin: text("origin", {
			enum: ["generated", "received", "uploaded", "device_screenshot", "avatar", "outbound_file"],
		}).notNull(),
		parametersJson: text("parameters_json"),
		prompt: text("prompt"),
		provider: text("provider"),
		runId: text("run_id"),
	},
	(table) => [
		index("media_origins_media_idx").on(table.mediaId, table.createdAt),
		index("media_origins_origin_created_idx").on(table.origin, table.createdAt, table.mediaId),
		index("media_origins_conversation_idx").on(
			table.conversationId,
			table.createdAt,
			table.mediaId,
		),
		index("media_origins_model_idx").on(table.model),
		index("media_origins_created_media_idx").on(table.createdAt, table.mediaId),
	],
);

export const migrationRecords = sqliteTable(
	"migration_records",
	{
		createdAt: text("created_at").notNull().default(now),
		id: text("id").primaryKey(),
		migrationRunId: text("migration_run_id").notNull(),
		reason: text("reason"),
		sourceHash: text("source_hash").notNull(),
		sourceId: text("source_id").notNull(),
		sourceSystem: text("source_system").notNull(),
		status: text("status", {
			enum: ["planned", "imported", "skipped", "failed", "rolled_back"],
		}).notNull(),
		targetId: text("target_id"),
		targetKind: text("target_kind").notNull(),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		unique("migration_source_unique").on(table.sourceSystem, table.sourceId, table.targetKind),
	],
);

export const migrationRuns = sqliteTable("migration_runs", {
	finishedAt: text("finished_at"),
	id: text("id").primaryKey(),
	mode: text("mode", { enum: ["dry-run", "import"] }).notNull(),
	reportJson: text("report_json"),
	startedAt: text("started_at").notNull(),
	status: text("status", {
		enum: ["dry_run", "running", "completed", "failed", "rolled_back"],
	}).notNull(),
});
