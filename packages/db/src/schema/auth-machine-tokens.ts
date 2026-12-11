import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { authUser } from "./auth-and-users.ts";

/**
 * Durable, revocable, least-privilege machine tokens bound to a Better Auth user (`auth_user`).
 *
 * Raw `tsk_m_*` secrets are never stored: only a non-secret display prefix (`token_prefix`) and
 * the SHA-256 hex digest (`token_hash`) are persisted so unattended daemons (such as
 * `@tsukaima/device-node`) can authenticate against scoped plugin ingress routes without holding
 * a full-privilege administrator browser session.
 */
export const authMachineTokens = sqliteTable(
	"auth_machine_tokens",
	{
		createdAt: integer("created_at", { mode: "timestamp_ms" })
			.notNull()
			.default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`),
		createdByPluginId: text("created_by_plugin_id"),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
		id: text("id").primaryKey(),
		lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
		lastUsedIp: text("last_used_ip"),
		name: text("name").notNull(),
		revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
		scopesJson: text("scopes_json").notNull().default("[]"),
		tokenHash: text("token_hash").notNull(),
		tokenPrefix: text("token_prefix").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => authUser.id, { onDelete: "cascade" }),
	},
	(table) => [
		uniqueIndex("auth_machine_tokens_token_hash_unique").on(table.tokenHash),
		index("auth_machine_tokens_user_id_idx").on(table.userId, table.revokedAt),
	],
);
