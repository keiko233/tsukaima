import { sql } from "drizzle-orm";
import {
	customType,
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { conversations } from "./conversations.ts";
import { now } from "./internal.ts";
import { memories } from "./memories-and-system.ts";

const float32Blob = customType<{ data: Uint8Array; driverData: Uint8Array }>({
	dataType() {
		return "blob";
	},
});

export const memoryVfsNodes = sqliteTable(
	"memory_vfs_nodes",
	{
		confidence: real("confidence").notNull().default(1),
		createdAt: text("created_at").notNull().default(now),
		createdBy: text("created_by", {
			enum: ["agent", "user", "migration", "system", "task"],
		}).notNull(),
		expiresAt: text("expires_at"),
		headingsJson: text("headings_json").notNull().default("[]"),
		id: text("id").primaryKey(),
		importance: real("importance").notNull().default(0.5),
		kind: text("kind").notNull().default("fact"),
		legacyMemoryId: text("legacy_memory_id").references(() => memories.id, {
			onDelete: "set null",
		}),
		markdownBody: text("markdown_body").notNull(),
		ownerId: text("owner_id").notNull(),
		pinned: integer("pinned").notNull().default(0),
		revision: integer("revision").notNull().default(1),
		revokedAt: text("revoked_at"),
		scope: text("scope", {
			enum: ["global", "persona", "user", "conversation", "project"],
		}).notNull(),
		sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		sourceEpisodeIdsJson: text("source_episode_ids_json").notNull().default("[]"),
		status: text("status", {
			enum: ["active", "pending", "rejected", "expired", "revoked"],
		})
			.notNull()
			.default("active"),
		summary: text("summary").notNull(),
		supersededById: text("superseded_by_id"),
		title: text("title").notNull(),
		updatedAt: text("updated_at").notNull().default(now),
		validFrom: text("valid_from"),
		validUntil: text("valid_until"),
		vfsPath: text("vfs_path").notNull(),
		visibility: text("visibility").notNull().default("private"),
	},
	(table) => [
		uniqueIndex("memory_vfs_mount_path_unique").on(table.scope, table.ownerId, table.vfsPath),
		uniqueIndex("memory_vfs_legacy_memory_unique")
			.on(table.legacyMemoryId)
			.where(sql`${table.legacyMemoryId} IS NOT NULL`),
		index("memory_vfs_mount_status_idx").on(
			table.scope,
			table.ownerId,
			table.status,
			table.pinned,
			table.updatedAt,
		),
		index("memory_vfs_status_expiry_idx").on(table.status, table.expiresAt),
		index("memory_vfs_temporal_validity_idx").on(table.status, table.validUntil),
	],
);

export const memoryVfsChunks = sqliteTable(
	"memory_vfs_chunks",
	{
		chunkIndex: integer("chunk_index").notNull(),
		chunkText: text("chunk_text").notNull(),
		contentSha256: text("content_sha256").notNull(),
		embeddingBlob: float32Blob("embedding_blob"),
		embeddingDim: integer("embedding_dim"),
		embeddingModel: text("embedding_model"),
		headingPath: text("heading_path").notNull().default(""),
		id: text("id").primaryKey(),
		nodeId: text("node_id")
			.notNull()
			.references(() => memoryVfsNodes.id, { onDelete: "cascade" }),
		updatedAt: text("updated_at").notNull().default(now),
	},
	(table) => [
		uniqueIndex("memory_vfs_chunks_node_idx").on(table.nodeId, table.chunkIndex),
		index("memory_vfs_chunks_sha_idx").on(table.nodeId, table.contentSha256),
	],
);

export const memoryVfsRevisions = sqliteTable(
	"memory_vfs_revisions",
	{
		actorId: text("actor_id"),
		actorKind: text("actor_kind", {
			enum: ["agent", "user", "migration", "system", "task"],
		}).notNull(),
		createdAt: text("created_at").notNull().default(now),
		diffPreview: text("diff_preview").notNull(),
		id: text("id").primaryKey(),
		nodeId: text("node_id")
			.notNull()
			.references(() => memoryVfsNodes.id, { onDelete: "cascade" }),
		operation: text("operation", {
			enum: ["create", "overwrite", "append", "replace_text", "replace_section", "delete", "sync"],
		}).notNull(),
		previousBody: text("previous_body"),
		revision: integer("revision").notNull(),
		sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
			onDelete: "set null",
		}),
		summary: text("summary").notNull(),
	},
	(table) => [
		index("memory_vfs_revisions_node_idx").on(table.nodeId, table.revision),
		index("memory_vfs_revisions_time_idx").on(table.createdAt),
	],
);
