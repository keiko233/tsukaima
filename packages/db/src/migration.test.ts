import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDomainDatabase, openDomainDatabase } from "./index.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

test("backfills legacy conversations into stable chat objects and receiving sessions", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = new Database(join(directory, "domain.sqlite"), { create: true });
	const migrations = join(import.meta.dir, "../drizzle");
	database.exec(await Bun.file(join(migrations, "0000_robust_jack_flag.sql")).text());
	database.exec(await Bun.file(join(migrations, "0001_short_scarlet_spider.sql")).text());
	database
		.query(
			`INSERT INTO conversations (
			id, durable_conversation_id, kind, channel_id, platform_conversation_id, title, status
		) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.run("legacy-session", "7", "private", "onebot", "user-42", "Legacy chat", "active");
	database
		.query(
			`INSERT INTO messages (
			id, conversation_id, platform_message_id, direction, kind, occurred_at
		) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"legacy-message",
			"legacy-session",
			"platform-1",
			"inbound",
			"onebot-v11",
			"2026-01-01T00:00:00.000Z",
		);

	database.exec(await Bun.file(join(migrations, "0002_redundant_corsair.sql")).text());

	const chat = database
		.query("SELECT id, title, platform_conversation_id FROM chat_objects")
		.get() as { id: string; platform_conversation_id: string; title: string };
	expect(chat).toEqual({
		id: "chat_legacy-session",
		platform_conversation_id: "user-42",
		title: "Legacy chat",
	});
	const session = database
		.query("SELECT chat_object_id, is_receiving FROM conversations WHERE id = ?")
		.get("legacy-session") as { chat_object_id: string; is_receiving: number };
	expect(session).toEqual({ chat_object_id: "chat_legacy-session", is_receiving: 1 });
	const message = database
		.query("SELECT chat_object_id FROM messages WHERE id = ?")
		.get("legacy-message") as { chat_object_id: string };
	expect(message.chat_object_id).toBe("chat_legacy-session");
	database.close();
});

test("creates conversation run tables, timeline columns, and their indexes", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		const tables = raw
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'conversation%' ORDER BY name",
			)
			.all() as { name: string }[];
		expect(tables.map((table) => table.name)).toEqual(
			expect.arrayContaining(["conversation_run_segments", "conversation_runs"]),
		);
		const indexes = raw
			.query(
				`SELECT name FROM sqlite_master WHERE type = 'index' AND (
					name LIKE 'conversation_run%' OR name LIKE 'messages_%seq%' OR name LIKE 'messages_run%'
				) ORDER BY name`,
			)
			.all() as { name: string }[];
		expect(indexes.map((index) => index.name)).toEqual([
			"conversation_run_segments_conversation_seq_idx",
			"conversation_run_segments_run_index_unique",
			"conversation_runs_conversation_seq_idx",
			"conversation_runs_durable_key_idx",
			"messages_conversation_seq_idx",
			"messages_run_idx",
		]);
		const messageColumns = (
			raw.query("PRAGMA table_info(messages)").all() as { name: string }[]
		).map((column) => column.name);
		expect(messageColumns).toEqual(
			expect.arrayContaining(["delivery_mode", "run_id", "segment_index", "seq"]),
		);
		const conversationColumns = (
			raw.query("PRAGMA table_info(conversations)").all() as { name: string }[]
		).map((column) => column.name);
		expect(conversationColumns).toContain("next_seq");
	} finally {
		raw.close();
	}
});

test("creates durable schedules and occurrence uniqueness indexes", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		const tables = raw
			.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all() as { name: string }[];
		expect(tables.map((table) => table.name)).toEqual(
			expect.arrayContaining(["schedule_occurrences", "schedules"]),
		);
		const indexes = raw
			.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'schedule%'")
			.all() as { name: string }[];
		expect(indexes.map((index) => index.name)).toEqual(
			expect.arrayContaining([
				"schedule_occurrences_key_unique",
				"schedule_occurrences_scheduled_unique",
				"schedules_dedupe_unique",
			]),
		);
		const scheduleColumns = (
			raw.query("PRAGMA table_info(schedules)").all() as { name: string }[]
		).map((column) => column.name);
		expect(scheduleColumns).toContain("owner_is_admin");
		expect(raw.query("SELECT COUNT(*) AS count FROM schedules").get() as { count: number }).toEqual(
			{ count: 0 },
		);
	} finally {
		raw.close();
	}
});

test("deduplicates multi-version personas to keep only the active or latest row", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = new Database(join(directory, "domain.sqlite"), { create: true });
	const migrations = join(import.meta.dir, "../drizzle");
	try {
		database.exec(`
			CREATE TABLE personas (
				aliases_json text DEFAULT '[]' NOT NULL,
				behavior_json text NOT NULL,
				created_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
				created_by text,
				id text NOT NULL,
				is_active integer DEFAULT 0 NOT NULL,
				model_policy_id text,
				name text NOT NULL,
				prompt_json text NOT NULL,
				summary text NOT NULL,
				version integer NOT NULL,
				PRIMARY KEY(id, version)
			);
		`);
		const insert = database.query(
			`INSERT INTO personas (
				aliases_json, behavior_json, created_at, created_by, id, is_active, name, prompt_json, summary, version
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		insert.run(
			"[]",
			"{}",
			"2026-01-01T00:00:00.000Z",
			"admin",
			"persona-a",
			0,
			"Old A",
			'"old prompt"',
			"old",
			1,
		);
		insert.run(
			'["A"]',
			'{"complete":true}',
			"2026-01-02T00:00:00.000Z",
			"admin",
			"persona-a",
			1,
			"Active A",
			'"active prompt"',
			"active",
			2,
		);
		insert.run(
			"[]",
			"{}",
			"2026-01-03T00:00:00.000Z",
			"admin",
			"persona-a",
			0,
			"Draft A",
			'"draft prompt"',
			"draft",
			3,
		);
		insert.run(
			"[]",
			"{}",
			"2026-01-01T00:00:00.000Z",
			"admin",
			"persona-b",
			0,
			"Old B",
			'"old b"',
			"old",
			1,
		);
		insert.run(
			"[]",
			"{}",
			"2026-01-02T00:00:00.000Z",
			"admin",
			"persona-b",
			0,
			"Latest B",
			'"latest b"',
			"latest",
			2,
		);

		database.exec(await Bun.file(join(migrations, "0025_bright_turbo.sql")).text());

		const columns = (database.query("PRAGMA table_info(personas)").all() as { name: string }[]).map(
			(column) => column.name,
		);
		expect(columns).not.toContain("version");
		const rows = database
			.query("SELECT id, name, prompt_json, is_active FROM personas ORDER BY id")
			.all() as { id: string; is_active: number; name: string; prompt_json: string }[];
		expect(rows).toEqual([
			{
				id: "persona-a",
				is_active: 1,
				name: "Active A",
				prompt_json: '"active prompt"',
			},
			{
				id: "persona-b",
				is_active: 0,
				name: "Latest B",
				prompt_json: '"latest b"',
			},
		]);
	} finally {
		database.close();
	}
});

test("creates TanStack AI harness persistence tables and indexes", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		const tables = raw
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'harness_%' ORDER BY name",
			)
			.all() as { name: string }[];
		expect(tables.map((table) => table.name)).toEqual([
			"harness_hosts",
			"harness_log_entries",
			"harness_log_offers",
			"harness_logs",
			"harness_metadata",
			"harness_session_index",
		]);
		const indexes = raw
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'harness_%' ORDER BY name",
			)
			.all() as { name: string }[];
		expect(indexes.map((index) => index.name)).toEqual([
			"harness_log_offers_pending_idx",
			"harness_log_offers_unconsumed_idx",
			"harness_logs_harness_idx",
			"harness_logs_owner_expiry_idx",
			"harness_logs_wake_idx",
			"harness_session_index_harness_idx",
			"harness_session_index_order_idx",
			"harness_session_index_parent_idx",
		]);
		const logColumns = (
			raw.query("PRAGMA table_info(harness_logs)").all() as { name: string }[]
		).map((column) => column.name);
		expect(logColumns).toEqual(
			expect.arrayContaining([
				"log_id",
				"epoch",
				"first_seq",
				"head_seq",
				"deleted",
				"released",
				"wake_at",
				"next_offer_order",
				"snapshot_seq",
			]),
		);
	} finally {
		raw.close();
	}
});

test("creates Scoped Memory VFS tables, FTS5 trigram indexes, triggers, and backfills legacy memories", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const dbPath = join(directory, "domain.sqlite");
	const rawSetup = new Database(dbPath, { create: true });
	const migrations = join(import.meta.dir, "../drizzle");
	const journal = JSON.parse(await Bun.file(join(migrations, "meta/_journal.json")).text()) as {
		entries: { idx: number; tag: string }[];
	};
	for (const entry of journal.entries) {
		if (entry.idx >= 28) continue;
		const sqlText = await Bun.file(join(migrations, `${entry.tag}.sql`)).text();
		for (const statement of sqlText.split("--> statement-breakpoint")) {
			if (statement.trim()) rawSetup.exec(statement);
		}
	}
	rawSetup
		.query("INSERT INTO users (id, display_name, kind) VALUES (?, ?, ?)")
		.run("user-keiko", "Keiko", "human");
	rawSetup
		.query("INSERT INTO chat_objects (id, kind, title) VALUES (?, ?, ?)")
		.run("chat-arknights", "group", "Arknights PVE");
	rawSetup
		.query(
			"INSERT INTO conversations (id, durable_conversation_id, chat_object_id, kind, status) VALUES (?, ?, ?, ?, ?)",
		)
		.run("conv-day-1", "101", "chat-arknights", "group", "active");
	rawSetup
		.query(
			`INSERT INTO memories (
				id, scope, subject_user_id, kind, status, summary, content, created_by
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"mem-user-pref-1",
			"user",
			"user-keiko",
			"preference",
			"active",
			"明日方舟干员部署偏好",
			"优先在右侧高台部署逻各斯与艾雅法拉，先锋使用投锋体系。",
			"user",
		);
	rawSetup
		.query(
			`INSERT INTO memories (
				id, scope, conversation_id, dedupe_key, kind, status, summary, content, created_by
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"mem-warm-1",
			"conversation",
			"conv-day-1",
			"warm:chat:chat-arknights",
			"summary",
			"active",
			"促融共竞 PVE 阶段状态",
			"已完成第一波高压精英怪防守，等待队友部署决战技。",
			"task",
		);

	const vfsSql = await Bun.file(join(migrations, "0028_scoped_memory_vfs.sql")).text();
	for (const statement of vfsSql.split("--> statement-breakpoint")) {
		if (statement.trim()) rawSetup.exec(statement);
	}

	try {
		const nodes = rawSetup
			.query(
				"SELECT id, scope, owner_id, vfs_path, legacy_memory_id FROM memory_vfs_nodes ORDER BY id",
			)
			.all() as {
			id: string;
			legacy_memory_id: string;
			owner_id: string;
			scope: string;
			vfs_path: string;
		}[];
		expect(nodes).toEqual([
			{
				id: "vfs_mem-user-pref-1",
				legacy_memory_id: "mem-user-pref-1",
				owner_id: "user-keiko",
				scope: "user",
				vfs_path: "preference/mem-user-pref-1.md",
			},
			{
				id: "vfs_mem-warm-1",
				legacy_memory_id: "mem-warm-1",
				owner_id: "chat:chat-arknights",
				scope: "conversation",
				vfs_path: "state/warm-state.md",
			},
		]);

		const vfsCjkHits = rawSetup
			.query(
				"SELECT n.id FROM memory_vfs_fts f JOIN memory_vfs_nodes n ON n.rowid = f.rowid WHERE memory_vfs_fts MATCH ?",
			)
			.all('"艾雅法拉"') as { id: string }[];
		expect(vfsCjkHits).toEqual([{ id: "vfs_mem-user-pref-1" }]);

		const memCjkHits = rawSetup
			.query(
				"SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH ?",
			)
			.all('"促融共竞"') as { id: string }[];
		expect(memCjkHits).toEqual([{ id: "mem-warm-1" }]);

		rawSetup
			.query("UPDATE memory_vfs_nodes SET markdown_body = ? WHERE id = ?")
			.run("# 干员部署偏好\n\n改用维什戴尔与黍守住中路蓝门。", "vfs_mem-user-pref-1");
		const staleHits = rawSetup
			.query("SELECT rowid FROM memory_vfs_fts WHERE memory_vfs_fts MATCH ?")
			.all('"艾雅法拉"');
		expect(staleHits).toHaveLength(0);
		const updatedHits = rawSetup
			.query("SELECT rowid FROM memory_vfs_fts WHERE memory_vfs_fts MATCH ?")
			.all('"维什戴尔"');
		expect(updatedHits).toHaveLength(1);

		const integrity = rawSetup.query("PRAGMA integrity_check").get() as {
			integrity_check: string;
		};
		expect(integrity.integrity_check).toBe("ok");
	} finally {
		rawSetup.close();
	}
});

test("creates auth_machine_tokens with cascade delete from auth_user and unique hash index", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		raw
			.query(
				"INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run("admin-u1", "keiko", "admin@tsukaima.invalid", 1, 1700000000000, 1700000000000);
		raw
			.query(
				"INSERT INTO auth_machine_tokens (id, user_id, name, token_prefix, token_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"mtok_1",
				"admin-u1",
				"Desktop Node",
				"tsk_m_12345678",
				"sha256_deadbeef",
				'["ingress:device-control"]',
				1700000000000,
			);
		expect(() =>
			raw
				.query(
					"INSERT INTO auth_machine_tokens (id, user_id, name, token_prefix, token_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"mtok_2",
					"admin-u1",
					"Duplicate Hash",
					"tsk_m_12345678",
					"sha256_deadbeef",
					"[]",
					1700000000000,
				),
		).toThrow();
		raw.query("DELETE FROM auth_user WHERE id = ?").run("admin-u1");
		const remaining = raw.query("SELECT id FROM auth_machine_tokens").all();
		expect(remaining).toHaveLength(0);
	} finally {
		raw.close();
	}
});

test("creates memory_episodes L2 archive with dual trigram/porter FTS5 and tombstone eviction", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		raw
			.query(
				"INSERT INTO conversations (id, durable_conversation_id, kind, status) VALUES (?, ?, ?, ?)",
			)
			.run("conv-ep-1", "durable-ep-1", "private", "active");
		raw
			.query(
				"INSERT INTO memory_episodes (id, conversation_id, harness_log_id, seq_start, seq_end, surface, scope, owner_id, role_summary, tool_name, content_text, content_sha256, char_count, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"ep-1",
				"conv-ep-1",
				"log-ep-1",
				1,
				2,
				"chat",
				"conversation",
				"conv-ep-1",
				"tool:web_fetch",
				"web_fetch",
				"已确认明日备份与容灾演练 automated backups verified",
				"sha256-ep-1",
				38,
				"2026-12-21T01:00:00.000Z",
			);

		const trigramHits = raw
			.query(
				"SELECT e.id FROM memory_episodes_fts_trigram f JOIN memory_episodes e ON e.rowid = f.rowid WHERE memory_episodes_fts_trigram MATCH ?",
			)
			.all('"容灾演练"') as { id: string }[];
		expect(trigramHits).toEqual([{ id: "ep-1" }]);

		const porterHits = raw
			.query(
				"SELECT e.id FROM memory_episodes_fts_porter f JOIN memory_episodes e ON e.rowid = f.rowid WHERE memory_episodes_fts_porter MATCH ?",
			)
			.all('"backup"') as { id: string }[];
		expect(porterHits).toEqual([{ id: "ep-1" }]);

		raw
			.query("UPDATE memory_episodes SET status = 'tombstoned', revoked_at = ? WHERE id = ?")
			.run("2026-12-21T02:00:00.000Z", "ep-1");
		expect(
			raw
				.query(
					"SELECT rowid FROM memory_episodes_fts_trigram WHERE memory_episodes_fts_trigram MATCH ?",
				)
				.all('"容灾演练"'),
		).toHaveLength(0);
		expect(
			raw
				.query(
					"SELECT rowid FROM memory_episodes_fts_porter WHERE memory_episodes_fts_porter MATCH ?",
				)
				.all('"backup"'),
		).toHaveLength(0);

		const integrity = raw.query("PRAGMA integrity_check").get() as { integrity_check: string };
		expect(integrity.integrity_check).toBe("ok");
	} finally {
		raw.close();
	}
});

test("adds bi-temporal VFS metadata columns and cascading memory_vfs_chunks Float32 blob storage", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		raw
			.query(
				"INSERT INTO memory_vfs_nodes (id, scope, owner_id, vfs_path, title, summary, markdown_body, created_by, valid_from, source_episode_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"vfs-bt-1",
				"global",
				"_",
				"ops/backup.md",
				"Backup Policy",
				"Daily WAL snapshot",
				"# Backup Policy\n\nDaily WAL snapshot",
				"system",
				"2026-12-21T00:00:00.000Z",
				'["ep-1"]',
			);
		const vec = new Float32Array([0.25, -0.5, 0.75]);
		raw
			.query(
				"INSERT INTO memory_vfs_chunks (id, node_id, chunk_index, heading_path, chunk_text, content_sha256, embedding_model, embedding_dim, embedding_blob) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"chk-1",
				"vfs-bt-1",
				0,
				"Backup Policy",
				"Daily WAL snapshot",
				"sha-chk-1",
				"test-embed-1",
				3,
				new Uint8Array(vec.buffer),
			);
		const loaded = raw
			.query("SELECT embedding_dim, embedding_blob FROM memory_vfs_chunks WHERE id = ?")
			.get("chk-1") as { embedding_blob: Uint8Array; embedding_dim: number };
		expect(loaded.embedding_dim).toBe(3);
		expect(loaded.embedding_blob.byteLength).toBe(12);

		raw.query("DELETE FROM memory_vfs_nodes WHERE id = ?").run("vfs-bt-1");
		expect(raw.query("SELECT id FROM memory_vfs_chunks").all()).toHaveLength(0);
	} finally {
		raw.close();
	}
});

test("creates agent_tasks and agent_task_events with canonical session FKs, idempotency uniqueness, and cascade delete", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	const raw = database.$client;
	try {
		migrateDomainDatabase(database);
		raw
			.query("INSERT INTO chat_objects (id, kind, title) VALUES (?, ?, ?)")
			.run("chat-task-1", "webui", "Task Chat");
		raw
			.query(
				"INSERT INTO conversations (id, chat_object_id, durable_conversation_id, kind, is_receiving) VALUES (?, ?, ?, ?, 1)",
			)
			.run("sess-task-1", "chat-task-1", "webui:sess-task-1", "webui");

		const nowMs = Date.now();
		raw
			.query(
				`INSERT INTO agent_tasks (
					id, trace_id, root_conversation_id, owner_session_id, owner_durable_conversation_id,
					owner_surface, driver, tool_name, canonical_name, idempotency_key, side_effect,
					blocking_mode, inline_grace_ms, max_duration_ms, deadline_at_ms, heartbeat_at_ms,
					auth_chain_snapshot_json, created_at_ms, updated_at_ms
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				"tsk_0123456789ab",
				"trace-1",
				"sess-task-1",
				"sess-task-1",
				"webui:sess-task-1",
				"chat",
				"plugin_tool",
				"slow_tool",
				"plugin.slow_tool",
				"idem-1",
				"read_only",
				"auto_detach",
				5000,
				60000,
				nowMs + 60000,
				nowMs,
				"{}",
				nowMs,
				nowMs,
			);

		// Duplicate (owner_session_id, idempotency_key) must fail uniqueness constraint
		expect(() =>
			raw
				.query(
					`INSERT INTO agent_tasks (
						id, trace_id, root_conversation_id, owner_session_id, owner_durable_conversation_id,
						owner_surface, driver, tool_name, canonical_name, idempotency_key, side_effect,
						blocking_mode, inline_grace_ms, max_duration_ms, deadline_at_ms, heartbeat_at_ms,
						auth_chain_snapshot_json, created_at_ms, updated_at_ms
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					"tsk_fedcba987654",
					"trace-1",
					"sess-task-1",
					"sess-task-1",
					"webui:sess-task-1",
					"chat",
					"plugin_tool",
					"slow_tool",
					"plugin.slow_tool",
					"idem-1",
					"read_only",
					"auto_detach",
					5000,
					60000,
					nowMs + 60000,
					nowMs,
					"{}",
					nowMs,
					nowMs,
				),
		).toThrow();

		raw
			.query(
				"INSERT INTO agent_task_events (id, task_id, seq, kind, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run("tev_0123456789ab", "tsk_0123456789ab", 1, "created", "{}", nowMs);

		raw.query("DELETE FROM conversations WHERE id = ?").run("sess-task-1");
		expect(raw.query("SELECT id FROM agent_tasks").all()).toHaveLength(0);
		expect(raw.query("SELECT id FROM agent_task_events").all()).toHaveLength(0);
	} finally {
		raw.close();
	}
});

test("adds media favorite flag, indexes, and media_origins without inventing legacy provenance", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-migration-"));
	directories.push(directory);
	const dbPath = join(directory, "domain.sqlite");
	const rawSetup = new Database(dbPath, { create: true });
	const migrations = join(import.meta.dir, "../drizzle");
	const journal = JSON.parse(await Bun.file(join(migrations, "meta/_journal.json")).text()) as {
		entries: { idx: number; tag: string }[];
	};
	for (const entry of journal.entries) {
		if (entry.idx >= 36) continue;
		const sqlText = await Bun.file(join(migrations, `${entry.tag}.sql`)).text();
		for (const statement of sqlText.split("--> statement-breakpoint")) {
			if (statement.trim()) rawSetup.exec(statement);
		}
	}
	rawSetup
		.query(
			`INSERT INTO media (id, kind, mime_type, sha256, size_bytes, source, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"legacy-media-1",
			"image",
			"image/png",
			"a".repeat(64),
			128,
			"generated",
			"2026-01-01T00:00:00.000Z",
		);
	const migrationSql = await Bun.file(join(migrations, "0036_elite_arachne.sql")).text();
	for (const statement of migrationSql.split("--> statement-breakpoint")) {
		if (statement.trim()) rawSetup.exec(statement);
	}
	try {
		const legacyRow = rawSetup
			.query("SELECT id, favorite, source FROM media WHERE id = ?")
			.get("legacy-media-1") as { favorite: number; id: string; source: string };
		expect(legacyRow).toEqual({
			favorite: 0,
			id: "legacy-media-1",
			source: "generated",
		});
		expect(rawSetup.query("SELECT id FROM media_origins").all()).toHaveLength(0);

		const indexes = rawSetup
			.query(
				`SELECT name FROM sqlite_master WHERE type = 'index' AND (
					name LIKE 'media_%'
				) ORDER BY name`,
			)
			.all() as { name: string }[];
		expect(indexes.map((index) => index.name)).toEqual([
			"media_created_id_idx",
			"media_favorite_created_id_idx",
			"media_kind_created_id_idx",
			"media_origins_conversation_idx",
			"media_origins_created_media_idx",
			"media_origins_media_idx",
			"media_origins_model_idx",
			"media_origins_origin_created_idx",
			"media_sha256_idx",
		]);

		rawSetup
			.query(
				`INSERT INTO media_origins (id, media_id, origin, conversation_id, model, prompt, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				"origin-1",
				"legacy-media-1",
				"generated",
				"conv-1",
				"model-a",
				"synthetic prompt",
				"2026-02-01T00:00:00.000Z",
			);
		rawSetup.query("DELETE FROM media WHERE id = ?").run("legacy-media-1");
		expect(rawSetup.query("SELECT id FROM media_origins").all()).toHaveLength(0);
	} finally {
		rawSetup.close();
	}
});
