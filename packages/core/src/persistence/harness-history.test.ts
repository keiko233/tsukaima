import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	compactHarnessHistory,
	DEFAULT_HARNESS_HISTORY_LEASE_EXPIRY_GRACE_MS,
	inspectHarnessHistory,
	stripInlineMediaData,
	stripSnapshotStateInlineMedia,
} from "./harness-history.ts";

function makeImgPart(value: string) {
	return {
		source: { mimeType: "image/png", type: "data", value },
		type: "image",
	};
}

const BIG_BASE64 = "A".repeat(4096);

const mediaEntry = (mediaId: string): string =>
	JSON.stringify({
		kind: "harness.transcript",
		payload: {
			add: [
				{
					content: [
						{ content: `Frame stored: [image mediaId=${mediaId}]`, type: "text" },
						{
							source: { mimeType: "image/png", type: "data", value: BIG_BASE64 },
							type: "image",
						},
					],
					role: "tool",
				},
			],
		},
	});

function snapshotJson(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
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
		...overrides,
	});
}

function createHarnessDb(
	options: { readonly expiresAtColumn?: boolean; readonly offersTable?: boolean } = {},
): Database {
	const db = new Database(":memory:");
	const expiresCol = options.expiresAtColumn === true ? "expires_at INTEGER," : "";
	db.exec(`
		CREATE TABLE harness_logs (
			log_id TEXT PRIMARY KEY NOT NULL,
			first_seq INTEGER DEFAULT 1 NOT NULL,
			head_seq INTEGER DEFAULT 0 NOT NULL,
			deleted INTEGER DEFAULT 0 NOT NULL,
			released INTEGER DEFAULT 1 NOT NULL,
			${expiresCol}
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
	if (options.offersTable === false) db.exec("DROP TABLE harness_log_offers");
	return db;
}

function insertLog(
	db: Database,
	input: {
		readonly expiresAt?: number | null;
		readonly firstSeq?: number;
		readonly headSeq: number;
		readonly logId: string;
		readonly released?: number;
		readonly snapshotSeq?: number | null;
		readonly snapshotStateJson?: string | null;
		readonly snapshotVersion?: string | null;
		readonly wakeAt?: number | null;
	},
): void {
	if (input.expiresAt !== undefined) {
		db.query(
			`INSERT INTO harness_logs
			 (log_id, first_seq, head_seq, released, expires_at, wake_at, snapshot_seq, snapshot_version, snapshot_state_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			input.logId,
			input.firstSeq ?? 1,
			input.headSeq,
			input.released ?? 1,
			input.expiresAt,
			input.wakeAt ?? null,
			input.snapshotSeq ?? null,
			input.snapshotVersion ?? null,
			input.snapshotStateJson ?? null,
			1,
		);
		return;
	}
	db.query(
		`INSERT INTO harness_logs
		 (log_id, first_seq, head_seq, released, wake_at, snapshot_seq, snapshot_version, snapshot_state_json, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		input.logId,
		input.firstSeq ?? 1,
		input.headSeq,
		input.released ?? 1,
		input.wakeAt ?? null,
		input.snapshotSeq ?? null,
		input.snapshotVersion ?? null,
		input.snapshotStateJson ?? null,
		1,
	);
}

function insertEntry(db: Database, logId: string, seq: number, recordJson: string): void {
	db.query(`INSERT INTO harness_log_entries (log_id, seq, record_json) VALUES (?, ?, ?)`).run(
		logId,
		seq,
		recordJson,
	);
}

describe("stripInlineMediaData & stripSnapshotStateInlineMedia", () => {
	test("replaces oversized data-source media while keeping adjacent text and copy-on-write references", () => {
		const untouchedBranch = { nested: [{ text: "untouched" }] };
		const input = {
			keep: untouchedBranch,
			record: JSON.parse(mediaEntry("m_1")),
		};
		const stripped = stripInlineMediaData(input, 512);
		expect(stripped.changed).toBe(true);
		expect(stripped.replacedCount).toBe(1);
		expect((stripped.value as { keep: unknown }).keep).toBe(untouchedBranch);

		const unchanged = stripInlineMediaData(untouchedBranch, 512);
		expect(unchanged.changed).toBe(false);
		expect(unchanged.value).toBe(untouchedBranch);

		const serialized = JSON.stringify(stripped.value);
		expect(serialized).toContain("[image mediaId=m_1]");
		expect(serialized).toContain("omitted during history compaction");
		expect(serialized).not.toContain(BIG_BASE64);
	});

	test("replaces legacy inline data fields", () => {
		const stripped = stripInlineMediaData(
			{ content: [{ data: BIG_BASE64, mimeType: "image/png", type: "image" }] },
			512,
		);
		expect(stripped.changed).toBe(true);
		expect(JSON.stringify(stripped.value)).not.toContain(BIG_BASE64);
	});

	test("preserves pending, applied, and joined active-turn media in snapshots while stripping settled history", () => {
		const settledImg = "S".repeat(1024);
		const activeAppliedImg = "P".repeat(1024);
		const activeJoinedImg = "J".repeat(1024);
		const activePendingImg = "Q".repeat(1024);
		const toolImg = "T".repeat(1024);

		const state = {
			reduced: { messages: [{ content: [makeImgPart(settledImg)], id: "m-settled" }] },
			sessions: [
				[
					"chat:conv-1",
					{
						inputs: [
							{
								input: { content: [makeImgPart(settledImg)] },
								inputId: "in-settled",
								status: "done",
							},
							{
								appliedAt: 1,
								input: { content: [makeImgPart(activeAppliedImg)] },
								inputId: "in-applied",
								status: "applied",
							},
							{
								input: { content: [makeImgPart(activeJoinedImg)] },
								inputId: "in-joined",
								into: "in-applied",
								status: "joined",
							},
							{
								input: { content: [makeImgPart(activePendingImg)] },
								inputId: "in-pending",
								status: "pending",
							},
						],
						messages: [
							{ content: [makeImgPart(settledImg)], id: "user-in-settled", role: "user" },
							{ content: [makeImgPart(activeAppliedImg)], id: "user-in-applied", role: "user" },
							{ content: [makeImgPart(toolImg)], role: "tool" },
						],
						modelStart: 0,
						toolResults: { call_1: [makeImgPart(toolImg)] },
						transcript: [
							{ content: [makeImgPart(settledImg)], id: "user-in-settled", role: "user" },
							{ content: [makeImgPart(activeAppliedImg)], id: "user-in-applied", role: "user" },
							{ content: [makeImgPart(toolImg)], role: "tool" },
						],
					},
				],
			],
		};

		const stripped = stripSnapshotStateInlineMedia(state, 512);
		expect(stripped.changed).toBe(true);
		const json = JSON.stringify(stripped.value);
		expect(json).not.toContain(settledImg);
		expect(json).toContain(activeAppliedImg);
		expect(json).toContain(activeJoinedImg);
		expect(json).toContain(activePendingImg);
		expect(json).toContain(toolImg);
	});
});

describe("snapshot validation", () => {
	test("accepts production chat-like and workspace-like snapshots without top-level seq", async () => {
		const db = createHarnessDb();
		try {
			insertLog(db, {
				headSeq: 3,
				logId: "chat-like",
				snapshotSeq: 2,
				snapshotStateJson: snapshotJson({ reduceVersion: "2", version: "2" }),
				snapshotVersion: "7",
			});
			insertLog(db, {
				headSeq: 3,
				logId: "workspace-like",
				snapshotSeq: 2,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertEntry(db, "chat-like", 1, mediaEntry("1"));
			insertEntry(db, "chat-like", 2, mediaEntry("2"));
			insertEntry(db, "chat-like", 3, mediaEntry("3"));
			insertEntry(db, "workspace-like", 1, mediaEntry("4"));
			insertEntry(db, "workspace-like", 2, mediaEntry("5"));
			insertEntry(db, "workspace-like", 3, mediaEntry("6"));

			const report = inspectHarnessHistory(db, { minImageBytes: 512 });
			expect(report.totalSupersededEntryCount).toBe(4);

			const result = await compactHarnessHistory(db, {
				minImageBytes: 512,
				requireSnapshot: true,
				skipActive: true,
			});
			expect(result.entriesPruned).toBe(4);
			expect(result.logsSkipped).toBe(0);
			const remaining = db
				.query(`SELECT log_id, seq FROM harness_log_entries ORDER BY log_id, seq`)
				.all() as Array<{ readonly log_id: string; readonly seq: number }>;
			expect(remaining).toEqual([
				{ log_id: "chat-like", seq: 3 },
				{ log_id: "workspace-like", seq: 3 },
			]);
		} finally {
			db.close();
		}
	});

	test("rejects snapshots with unsupported version or out-of-range seq", async () => {
		const db = createHarnessDb();
		try {
			insertLog(db, {
				headSeq: 3,
				logId: "bad-version",
				snapshotSeq: 2,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "99",
			});
			insertLog(db, {
				headSeq: 3,
				logId: "seq-after-head",
				snapshotSeq: 9,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertLog(db, {
				firstSeq: 3,
				headSeq: 3,
				logId: "seq-before-truncation",
				snapshotSeq: 1,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertLog(db, {
				headSeq: 3,
				logId: "not-json",
				snapshotSeq: 2,
				snapshotStateJson: "not json",
				snapshotVersion: "7",
			});
			for (const logId of ["bad-version", "seq-after-head", "seq-before-truncation", "not-json"]) {
				insertEntry(db, logId, 1, mediaEntry(logId));
				insertEntry(db, logId, 2, mediaEntry(logId));
				insertEntry(db, logId, 3, mediaEntry(logId));
			}

			const before = inspectHarnessHistory(db, { minImageBytes: 512 });
			expect(before.totalSupersededEntryCount).toBe(0);
			const result = await compactHarnessHistory(db, {
				minImageBytes: 512,
				pruneBeforeSnapshot: true,
				requireSnapshot: true,
			});
			expect(result.entriesPruned).toBe(0);
			expect(result.snapshotsUpdated).toBe(0);
			expect(result.logsSkipped).toBe(4);
			const count = db.query(`SELECT COUNT(*) AS count FROM harness_log_entries`).get() as {
				readonly count: number;
			};
			expect(count.count).toBe(12);
		} finally {
			db.close();
		}
	});
});

describe("compactHarnessHistory", () => {
	test("prunes superseded entries, rewrites first_seq, and strips inline media after the snapshot", async () => {
		const db = createHarnessDb();
		try {
			insertLog(db, {
				headSeq: 3,
				logId: "chat:conv-1",
				snapshotSeq: 2,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertEntry(db, "chat:conv-1", 1, mediaEntry("1"));
			insertEntry(db, "chat:conv-1", 2, mediaEntry("2"));
			insertEntry(db, "chat:conv-1", 3, mediaEntry("3"));

			const before = inspectHarnessHistory(db, { minImageBytes: 512 });
			expect(before.totalEntryCount).toBe(3);
			expect(before.totalSupersededEntryCount).toBe(2);

			const result = await compactHarnessHistory(db, {
				minImageBytes: 512,
				vacuum: false,
			});
			expect(result.snapshotsUpdated).toBe(1);
			expect(result.entriesPruned).toBe(2);
			expect(result.entriesUpdated).toBe(1);
			expect(result.inlineMediaReplaced).toBe(2);
			expect(result.reclaimedJsonBytes).toBeGreaterThan(10_000);

			const logRow = db
				.query(`SELECT first_seq, snapshot_state_json FROM harness_logs WHERE log_id = ?`)
				.get("chat:conv-1") as { readonly first_seq: number; readonly snapshot_state_json: string };
			expect(logRow.first_seq).toBe(3);
			expect(logRow.snapshot_state_json).not.toContain(BIG_BASE64);
			const remaining = db
				.query(`SELECT seq, record_json FROM harness_log_entries WHERE log_id = ?`)
				.all("chat:conv-1") as Array<{ readonly record_json: string; readonly seq: number }>;
			expect(remaining).toHaveLength(1);
			expect(remaining[0]?.seq).toBe(3);
			expect(remaining[0]?.record_json).not.toContain(BIG_BASE64);
		} finally {
			db.close();
		}
	});

	test("skipActive skips leased, woken, and offered logs, and honors expires_at + leaseExpiryGraceMs", async () => {
		const db = createHarnessDb({ expiresAtColumn: true });
		try {
			const nowMs = 1_000_000;
			for (const [logId, options] of [
				["released", { expiresAt: null }],
				["leased-live", { expiresAt: nowMs + 30_000, released: 0 }],
				["leased-within-grace", { expiresAt: nowMs - 10_000, released: 0 }],
				[
					"leased-abandoned",
					{
						expiresAt: nowMs - DEFAULT_HARNESS_HISTORY_LEASE_EXPIRY_GRACE_MS,
						released: 0,
					},
				],
				["woken", { expiresAt: null, wakeAt: 123 }],
			] as const) {
				insertLog(db, {
					headSeq: 2,
					logId,
					snapshotSeq: 1,
					snapshotStateJson: snapshotJson(),
					snapshotVersion: "7",
					...options,
				});
				insertEntry(db, logId, 1, mediaEntry("1"));
				insertEntry(db, logId, 2, mediaEntry("2"));
			}
			insertLog(db, {
				expiresAt: null,
				headSeq: 2,
				logId: "offered",
				snapshotSeq: 1,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertEntry(db, "offered", 1, mediaEntry("1"));
			insertEntry(db, "offered", 2, mediaEntry("2"));
			db.query(`INSERT INTO harness_log_offers (log_id, input_id, consumed) VALUES (?, ?, 0)`).run(
				"offered",
				"input-1",
			);

			const result = await compactHarnessHistory(db, {
				minImageBytes: 512,
				now: () => nowMs,
				requireSnapshot: true,
				skipActive: true,
			});
			expect(result.logsSkipped).toBe(4);
			expect(result.totalProcessed).toBe(2);
			expect(result.entriesPruned).toBe(2);
		} finally {
			db.close();
		}
	});

	test("bounds pruneLog at archived snapshot_seq when snapshot advances during async archival", async () => {
		const db = createHarnessDb();
		try {
			insertLog(db, {
				headSeq: 3,
				logId: "chat:race",
				snapshotSeq: 1,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertEntry(db, "chat:race", 1, mediaEntry("1"));
			insertEntry(db, "chat:race", 2, mediaEntry("2"));
			insertEntry(db, "chat:race", 3, mediaEntry("3"));

			const archivedSeqs: number[] = [];
			const result = await compactHarnessHistory(db, {
				episodeArchiver: {
					async archiveBeforePrune({ entries }) {
						for (const e of entries) archivedSeqs.push(e.seq);
						db.query(`UPDATE harness_logs SET snapshot_seq = 2 WHERE log_id = ?`).run("chat:race");
						return entries.length;
					},
				},
				minImageBytes: 512,
				requireSnapshot: true,
				skipActive: true,
			});

			expect(archivedSeqs).toEqual([1]);
			expect(result.entriesPruned).toBe(1);
			const remaining = db
				.query(`SELECT seq FROM harness_log_entries WHERE log_id = ? ORDER BY seq`)
				.all("chat:race") as Array<{ readonly seq: number }>;
			expect(remaining.map((r) => r.seq)).toEqual([2, 3]);
		} finally {
			db.close();
		}
	});

	test("works when the offers table is absent", async () => {
		const db = createHarnessDb({ offersTable: false });
		try {
			insertLog(db, {
				headSeq: 2,
				logId: "legacy",
				snapshotSeq: 1,
				snapshotStateJson: snapshotJson(),
				snapshotVersion: "7",
			});
			insertEntry(db, "legacy", 1, mediaEntry("1"));
			insertEntry(db, "legacy", 2, mediaEntry("2"));
			const result = await compactHarnessHistory(db, {
				minImageBytes: 512,
				requireSnapshot: true,
				skipActive: true,
			});
			expect(result.entriesPruned).toBe(1);
		} finally {
			db.close();
		}
	});

	test("processes entries in pages without skipping rows", async () => {
		const db = createHarnessDb();
		try {
			insertLog(db, {
				headSeq: 5,
				logId: "paged",
				snapshotSeq: 1,
				snapshotStateJson: "{}",
				snapshotVersion: "7",
			});
			for (let seq = 1; seq <= 5; seq += 1) {
				insertEntry(db, "paged", seq, mediaEntry(`m-${seq}`));
			}
			const result = await compactHarnessHistory(db, {
				batchSize: 2,
				minImageBytes: 512,
				pruneBeforeSnapshot: false,
				requireSnapshot: false,
			});
			expect(result.entriesUpdated).toBe(5);
			const rows = db
				.query(`SELECT record_json FROM harness_log_entries WHERE log_id = ?`)
				.all("paged") as Array<{ readonly record_json: string }>;
			expect(rows.every((row) => !row.record_json.includes(BIG_BASE64))).toBe(true);
		} finally {
			db.close();
		}
	});
});
