import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	compactHarnessHistory,
	inspectHarnessHistory,
	parseCliArgs,
	stripInlineMediaData,
} from "./compact-harness-history.ts";

const BIG_BASE64 = "A".repeat(4096);

function createTestHarnessDb(): Database {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE harness_logs (
			log_id TEXT PRIMARY KEY NOT NULL,
			first_seq INTEGER DEFAULT 1 NOT NULL,
			head_seq INTEGER DEFAULT 0 NOT NULL,
			deleted INTEGER DEFAULT 0 NOT NULL,
			released INTEGER DEFAULT 1 NOT NULL,
			wake_at INTEGER,
			snapshot_seq INTEGER,
			snapshot_version TEXT,
			snapshot_state_json TEXT,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE harness_log_entries (
			log_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			record_json TEXT NOT NULL,
			PRIMARY KEY(log_id, seq)
		);
		CREATE TABLE harness_log_offers (
			log_id TEXT NOT NULL,
			input_id TEXT NOT NULL,
			consumed INTEGER DEFAULT 0 NOT NULL,
			PRIMARY KEY(log_id, input_id)
		);
	`);
	return db;
}

describe("compact-harness-history CLI", () => {
	test("stripInlineMediaData replaces oversized inline data media parts while keeping text", () => {
		const input = {
			messages: [
				{
					content: [
						{ content: "Frame stored: [image mediaId=m_1]", type: "text" },
						{
							source: { mimeType: "image/png", type: "data", value: BIG_BASE64 },
							type: "image",
						},
					],
					role: "tool",
				},
			],
		};

		const stripped = stripInlineMediaData(input, 512);
		expect(stripped.changed).toBe(true);
		expect(stripped.replacedCount).toBe(1);
		expect(stripped.savedBytes).toBeGreaterThan(1500);
		const serialized = JSON.stringify(stripped.value);
		expect(serialized).toContain("[image mediaId=m_1]");
		expect(serialized).toContain("omitted during history compaction");
		expect(serialized).not.toContain(BIG_BASE64);
	});

	test("inspect and compact handle production snapshot shape and prune superseded entries", async () => {
		const db = createTestHarnessDb();
		try {
			const snapshotState = JSON.stringify({
				recordTypes: ["harness.transcript"],
				sessions: [
					[
						"chat:conv-1",
						{
							messages: [
								{
									content: [
										{ content: "Target: desktop", type: "text" },
										{
											source: { mimeType: "image/jpeg", type: "data", value: BIG_BASE64 },
											type: "image",
										},
									],
									role: "tool",
								},
							],
						},
					],
				],
			});
			const oldEntry = JSON.stringify({
				kind: "harness.transcript",
				payload: {
					add: [{ content: [{ data: BIG_BASE64, mimeType: "image/png", type: "image" }] }],
				},
			});
			const recentEntry = JSON.stringify({
				kind: "harness.transcript",
				payload: {
					add: [
						{
							content: [
								{ content: "keep me", type: "text" },
								{
									source: { mimeType: "image/png", type: "data", value: BIG_BASE64 },
									type: "image",
								},
							],
						},
					],
				},
			});

			db.query(
				`INSERT INTO harness_logs
				 (log_id, first_seq, head_seq, snapshot_seq, snapshot_version, snapshot_state_json, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run("chat:conv-1", 1, 3, 2, "7", snapshotState, Date.now());
			db.query(`INSERT INTO harness_log_entries (log_id, seq, record_json) VALUES (?, ?, ?)`).run(
				"chat:conv-1",
				1,
				oldEntry,
			);
			db.query(`INSERT INTO harness_log_entries (log_id, seq, record_json) VALUES (?, ?, ?)`).run(
				"chat:conv-1",
				2,
				oldEntry,
			);
			db.query(`INSERT INTO harness_log_entries (log_id, seq, record_json) VALUES (?, ?, ?)`).run(
				"chat:conv-1",
				3,
				recentEntry,
			);

			const before = inspectHarnessHistory(db, { minImageBytes: 512 });
			expect(before.totalLogs).toBe(1);
			expect(before.totalEntryCount).toBe(3);
			expect(before.totalSupersededEntryCount).toBe(2);
			expect(before.totalInlineMediaCount).toBe(2);

			const compacted = await compactHarnessHistory(db, {
				minImageBytes: 512,
				pruneBeforeSnapshot: true,
				vacuum: false,
			});
			expect(compacted.snapshotsUpdated).toBe(1);
			expect(compacted.entriesPruned).toBe(2);
			expect(compacted.entriesUpdated).toBe(1);
			expect(compacted.inlineMediaReplaced).toBe(2);
			expect(compacted.reclaimedJsonBytes).toBeGreaterThan(10_000);

			const logRow = db
				.query(`SELECT first_seq, snapshot_state_json FROM harness_logs WHERE log_id = ?`)
				.get("chat:conv-1") as { readonly first_seq: number; readonly snapshot_state_json: string };
			expect(logRow.first_seq).toBe(3);
			expect(logRow.snapshot_state_json).not.toContain(BIG_BASE64);
			expect(logRow.snapshot_state_json).toContain("Target: desktop");

			const remaining = db
				.query(`SELECT seq, record_json FROM harness_log_entries WHERE log_id = ?`)
				.all("chat:conv-1") as Array<{ readonly record_json: string; readonly seq: number }>;
			expect(remaining).toHaveLength(1);
			expect(remaining[0]?.seq).toBe(3);
			expect(remaining[0]?.record_json).toContain("keep me");
			expect(remaining[0]?.record_json).not.toContain(BIG_BASE64);
		} finally {
			db.close();
		}
	});

	test("parses apply, require-snapshot, skip-active, and vacuum flags", () => {
		const args = parseCliArgs([
			"--db",
			"/tmp/example.sqlite",
			"--apply",
			"--vacuum",
			"--require-snapshot",
			"--skip-active",
			"--min-image-bytes",
			"2048",
			"--top",
			"5",
			"--allow-in-place",
			"--json",
		]);
		expect(args).toEqual({
			allowInPlace: true,
			apply: true,
			dbPath: "/tmp/example.sqlite",
			json: true,
			minImageBytes: 2048,
			pruneBeforeSnapshot: true,
			requireSnapshot: true,
			skipActive: true,
			top: 5,
			vacuum: true,
		});
	});
});
