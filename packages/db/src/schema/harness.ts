import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Durable TanStack AI Harness log header, ownership lease, snapshot, and wake metadata.
 * `epoch` never decreases, including across `deleteLog`, so stale fenced writers always fail
 * with `OwnershipLostError`.
 */
export const harnessLogs = sqliteTable(
	"harness_logs",
	{
		affinity: text("affinity"),
		deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
		epoch: integer("epoch").notNull().default(0),
		expiresAt: integer("expires_at"),
		firstSeq: integer("first_seq").notNull().default(1),
		harness: text("harness"),
		headSeq: integer("head_seq").notNull().default(0),
		logId: text("log_id").primaryKey(),
		nextOfferOrder: integer("next_offer_order").notNull().default(1),
		ownerId: text("owner_id"),
		released: integer("released", { mode: "boolean" }).notNull().default(true),
		snapshotSeq: integer("snapshot_seq"),
		snapshotStateJson: text("snapshot_state_json"),
		snapshotVersion: text("snapshot_version"),
		updatedAt: integer("updated_at").notNull(),
		wakeAt: integer("wake_at"),
	},
	(table) => [
		index("harness_logs_owner_expiry_idx").on(table.released, table.expiresAt),
		index("harness_logs_wake_idx").on(table.released, table.wakeAt),
		index("harness_logs_harness_idx").on(table.harness),
	],
);

/** Append-only records of one TanStack AI Harness session tree log (`seq` starts at 1). */
export const harnessLogEntries = sqliteTable(
	"harness_log_entries",
	{
		logId: text("log_id")
			.notNull()
			.references(() => harnessLogs.logId, { onDelete: "cascade" }),
		recordJson: text("record_json").notNull(),
		seq: integer("seq").notNull(),
	},
	(table) => [primaryKey({ columns: [table.logId, table.seq] })],
);

/** Pending and consumed input offers in the TanStack AI Harness input lane. */
export const harnessLogOffers = sqliteTable(
	"harness_log_offers",
	{
		consumed: integer("consumed", { mode: "boolean" }).notNull().default(false),
		inputId: text("input_id").notNull(),
		logId: text("log_id")
			.notNull()
			.references(() => harnessLogs.logId, { onDelete: "cascade" }),
		offerOrder: integer("offer_order").notNull(),
		offeredAt: integer("offered_at").notNull(),
		recordJson: text("record_json").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.logId, table.inputId] }),
		index("harness_log_offers_pending_idx").on(table.logId, table.consumed, table.offerOrder),
		index("harness_log_offers_unconsumed_idx").on(table.consumed, table.offeredAt),
	],
);

/** Liveness heartbeats for TanStack AI Harness worker affinities. */
export const harnessHosts = sqliteTable("harness_hosts", {
	expiresAt: integer("expires_at").notNull(),
	hostId: text("host_id").primaryKey(),
});

/** Durable session index backing `@tanstack/ai-persistence` `SessionIndexStore`. */
export const harnessSessionIndex = sqliteTable(
	"harness_session_index",
	{
		archived: integer("archived", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at").notNull(),
		harness: text("harness"),
		membersJson: text("members_json").notNull().default("[]"),
		metadataJson: text("metadata_json"),
		parentThreadId: text("parent_thread_id"),
		parentToolCallId: text("parent_tool_call_id"),
		pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
		revision: text("revision").notNull(),
		tenantId: text("tenant_id").notNull().default(""),
		threadId: text("thread_id").notNull(),
		title: text("title"),
		updatedAt: integer("updated_at").notNull(),
		usageJson: text("usage_json"),
	},
	(table) => [
		primaryKey({ columns: [table.tenantId, table.threadId] }),
		index("harness_session_index_order_idx").on(
			table.tenantId,
			table.archived,
			table.updatedAt,
			table.threadId,
		),
		index("harness_session_index_parent_idx").on(table.tenantId, table.parentThreadId),
		index("harness_session_index_harness_idx").on(table.tenantId, table.harness),
	],
);

/** Versioned key/value metadata backing `@tanstack/ai-persistence` `MetadataStore`. */
export const harnessMetadata = sqliteTable(
	"harness_metadata",
	{
		key: text("key").notNull(),
		namespace: text("namespace").notNull(),
		revision: text("revision").notNull(),
		updatedAt: integer("updated_at").notNull(),
		valueJson: text("value_json").notNull(),
	},
	(table) => [primaryKey({ columns: [table.namespace, table.key] })],
);
