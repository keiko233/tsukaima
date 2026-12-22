import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth-and-users.ts";
import { conversations } from "./conversations.ts";
import { now } from "./internal.ts";

/**
 * Append-only L2 lossless episode archive backing dual FTS5 (`trigram` + `porter unicode61`)
 * search, Stage B microcompaction pointers, and Realtime Duplex session-close transcripts.
 */
export const memoryEpisodes = sqliteTable(
	"memory_episodes",
	{
		archivedAt: text("archived_at").notNull().default(now),
		charCount: integer("char_count").notNull(),
		contentSha256: text("content_sha256").notNull(),
		contentText: text("content_text").notNull(),
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversations.id, { onDelete: "cascade" }),
		harnessLogId: text("harness_log_id"),
		id: text("id").primaryKey(),
		metadataJson: text("metadata_json").notNull().default("{}"),
		occurredAt: text("occurred_at").notNull(),
		ownerId: text("owner_id").notNull(),
		revokedAt: text("revoked_at"),
		roleSummary: text("role_summary").notNull(),
		scope: text("scope", {
			enum: ["user", "conversation", "project"],
		}).notNull(),
		seqEnd: integer("seq_end").notNull(),
		seqStart: integer("seq_start").notNull(),
		status: text("status", {
			enum: ["active", "tombstoned"],
		})
			.notNull()
			.default("active"),
		subjectUserId: text("subject_user_id").references(() => users.id, {
			onDelete: "cascade",
		}),
		surface: text("surface", {
			enum: ["chat", "goal", "realtime"],
		}).notNull(),
		toolName: text("tool_name"),
	},
	(table) => [
		uniqueIndex("memory_episodes_log_seq_unique")
			.on(table.harnessLogId, table.seqStart, table.seqEnd)
			.where(sql`${table.harnessLogId} IS NOT NULL`),
		index("memory_episodes_scope_status_idx").on(
			table.scope,
			table.ownerId,
			table.status,
			table.occurredAt,
		),
		index("memory_episodes_conv_seq_idx").on(table.conversationId, table.seqStart),
	],
);
