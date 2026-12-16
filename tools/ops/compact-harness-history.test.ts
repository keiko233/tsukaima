import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	compactHarnessHistory,
	inspectHarnessHistory,
	stripInlineMediaData,
} from "./compact-harness-history.ts";

function createTestHarnessDb(): Database {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE harness_logs (
			log_id TEXT PRIMARY KEY NOT NULL,
			first_seq INTEGER DEFAULT 1 NOT NULL,
			head_seq INTEGER DEFAULT 0 NOT NULL,
			snapshot_seq INTEGER,
			snapshot_state_json TEXT,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE harness_log_entries (
			log_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			record_json TEXT NOT NULL,
			PRIMARY KEY(log_id, seq)
		);
	`);
	return db;
}

describe("compact-harness-history", () => {
	test("stripInlineMediaData replaces oversized inline data media parts while keeping text", () => {
		const bigBase64 = "A".repeat(2048);
		const input = {
			messages: [
				{
					content: [
						{ content: "Frame stored: [image mediaId=m_1]", type: "text" },
						{
							source: { mimeType: "image/png", type: "data", value: bigBase64 },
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
		expect(serialized).not.toContain(bigBase64);
	});

	test("inspectHarnessHistory reports bloat read-only and compactHarnessHistory compacts snapshot and prunes superseded entries", () => {
		const db = createTestHarnessDb();
		try {
			const bigBase64 = "B".repeat(4096);
			const snapshotState = JSON.stringify({
				transcript: [
					{
						content: [
							{ content: "Target: desktop", type: "text" },
							{
								source: { mimeType: "image/jpeg", type: "data", value: bigBase64 },
								type: "image",
							},
						],
						role: "tool",
					},
				],
			});
			const oldEntry = JSON.stringify({
				kind: "harness.transcript",
				payload: {
					add: [{ content: [{ data: bigBase64, mimeType: "image/png", type: "image" }] }],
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
									source: { mimeType: "image/png", type: "data", value: bigBase64 },
									type: "image",
								},
							],
						},
					],
				},
			});

			db.query(
				`INSERT INTO harness_logs (log_id, first_seq, head_seq, snapshot_seq, snapshot_state_json, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			).run("chat:conv-1", 1, 3, 2, snapshotState, Date.now());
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

			const compacted = compactHarnessHistory(db, {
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
				.get("chat:conv-1") as { first_seq: number; snapshot_state_json: string };
			expect(logRow.first_seq).toBe(3);
			expect(logRow.snapshot_state_json).not.toContain(bigBase64);
			expect(logRow.snapshot_state_json).toContain("Target: desktop");

			const remaining = db
				.query(`SELECT seq, record_json FROM harness_log_entries WHERE log_id = ?`)
				.all("chat:conv-1") as Array<{ record_json: string; seq: number }>;
			expect(remaining).toHaveLength(1);
			expect(remaining[0]?.seq).toBe(3);
			expect(remaining[0]?.record_json).toContain("keep me");
			expect(remaining[0]?.record_json).not.toContain(bigBase64);
		} finally {
			db.close();
		}
	});
});
