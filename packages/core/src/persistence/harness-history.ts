import type { Database } from "bun:sqlite";

export interface StripInlineMediaResult {
	readonly changed: boolean;
	readonly replacedCount: number;
	readonly savedBytes: number;
	readonly value: unknown;
}

export interface LogHistoryReport {
	readonly entryBytes: number;
	readonly entryCount: number;
	readonly inlineMediaBytes: number;
	readonly inlineMediaCount: number;
	readonly logId: string;
	readonly snapshotBytes: number;
	readonly snapshotSeq: number | null;
	readonly supersededEntryBytes: number;
	readonly supersededEntryCount: number;
	readonly totalBytes: number;
}

export interface HarnessHistoryReport {
	readonly logs: readonly LogHistoryReport[];
	readonly totalEntryBytes: number;
	readonly totalEntryCount: number;
	readonly totalInlineMediaBytes: number;
	readonly totalInlineMediaCount: number;
	readonly totalLogs: number;
	readonly totalSnapshotBytes: number;
	readonly totalSupersededEntryBytes: number;
	readonly totalSupersededEntryCount: number;
}

export interface EpisodeArchiverEntry {
	readonly recordJson: string;
	readonly seq: number;
}

export interface EpisodeArchiverPort {
	archiveBeforePrune(input: {
		readonly entries: readonly EpisodeArchiverEntry[];
		readonly logId: string;
	}): Promise<number>;
}

export interface CompactHarnessHistoryOptions {
	readonly batchSize?: number;
	readonly episodeArchiver?: EpisodeArchiverPort;
	readonly minImageBytes?: number;
	readonly pruneBeforeSnapshot?: boolean;
	readonly requireSnapshot?: boolean;
	readonly skipActive?: boolean;
	readonly vacuum?: boolean;
}

export interface CompactHarnessHistoryResult {
	readonly entriesPruned: number;
	readonly entriesUpdated: number;
	readonly inlineMediaReplaced: number;
	readonly logsSkipped: number;
	readonly reclaimedJsonBytes: number;
	readonly snapshotsUpdated: number;
	readonly totalProcessed: number;
	readonly vacuumed: boolean;
}

export type HarnessHistoryDatabase = Database | { readonly $client: Database };

export const DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES = 16 * 1024;
const DEFAULT_BATCH_SIZE = 200;
const INLINE_MEDIA_TYPES = new Set(["audio", "document", "image", "video"]);
const SUPPORTED_SNAPSHOT_VERSIONS = new Set(["5", "6", "7"]);
const MEDIA_MARKERS = ['"data"', '"image"', '"audio"', '"video"', '"document"'];

interface LogHeaderRow {
	readonly deleted: number;
	readonly first_seq: number;
	readonly head_seq: number;
	readonly log_id: string;
	readonly released: number;
	readonly snapshot_seq: number | null;
	readonly snapshot_state_json: string | null;
	readonly snapshot_version: string | null;
	readonly wake_at: number | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveClient(database: HarnessHistoryDatabase): Database {
	return "$client" in database ? database.$client : database;
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function hasMediaMarker(json: string): boolean {
	for (const marker of MEDIA_MARKERS) {
		if (json.includes(marker)) return true;
	}
	return false;
}

function formatOmittedNote(kind: string, mimeType: unknown, base64Length: number): string {
	const mime =
		typeof mimeType === "string" && mimeType.length > 0 ? mimeType : "application/octet-stream";
	const approxKb = Math.max(1, Math.round((base64Length * 3) / 4 / 1024));
	return `[inline ${kind} omitted during history compaction: ${mime}, ~${approxKb}KB]`;
}

export function stripInlineMediaData(
	input: unknown,
	minBytes = DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
): StripInlineMediaResult {
	let replacedCount = 0;
	let savedBytes = 0;

	const walk = (node: unknown): unknown => {
		if (Array.isArray(node)) {
			let mutated = false;
			const next = node.map((item) => {
				const walked = walk(item);
				if (walked !== item) mutated = true;
				return walked;
			});
			return mutated ? next : node;
		}
		if (!isPlainRecord(node)) return node;

		const kind = typeof node.type === "string" ? node.type : undefined;
		if (kind !== undefined && INLINE_MEDIA_TYPES.has(kind)) {
			const source = node.source;
			if (
				isPlainRecord(source) &&
				source.type === "data" &&
				typeof source.value === "string" &&
				source.value.length >= minBytes
			) {
				const note = formatOmittedNote(kind, source.mimeType, source.value.length);
				replacedCount += 1;
				savedBytes += Math.max(0, source.value.length - note.length);
				return { content: note, type: "text" };
			}
			if (typeof node.data === "string" && node.data.length >= minBytes) {
				const note = formatOmittedNote(kind, node.mimeType, node.data.length);
				replacedCount += 1;
				savedBytes += Math.max(0, node.data.length - note.length);
				return { text: note, type: "text" };
			}
		}

		let mutated = false;
		const copy: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(node)) {
			const walked = walk(val);
			if (walked !== val) mutated = true;
			copy[key] = walked;
		}
		return mutated ? copy : node;
	};

	const value = walk(input);
	return {
		changed: replacedCount > 0,
		replacedCount,
		savedBytes,
		value,
	};
}

function inspectJsonForInlineMedia(
	rawJson: string | null,
	minBytes: number,
): { readonly bytes: number; readonly count: number } {
	if (rawJson === null || rawJson.length < minBytes) return { bytes: 0, count: 0 };
	if (!hasMediaMarker(rawJson)) return { bytes: 0, count: 0 };
	try {
		const parsed: unknown = JSON.parse(rawJson);
		const result = stripInlineMediaData(parsed, minBytes);
		return { bytes: result.savedBytes, count: result.replacedCount };
	} catch {
		return { bytes: 0, count: 0 };
	}
}

function validSnapshotShape(parsed: unknown, version: string | null, seq: number | null): boolean {
	if (version === null || !SUPPORTED_SNAPSHOT_VERSIONS.has(version)) return false;
	if (!isPlainRecord(parsed) || !Array.isArray(parsed.sessions)) return false;
	if (seq === null || !Number.isInteger(seq) || seq < 0) return false;
	if (parsed.version !== undefined && typeof parsed.version !== "string") return false;
	if (parsed.reduceVersion !== undefined && typeof parsed.reduceVersion !== "string") return false;
	if (parsed.recordTypes !== undefined && !Array.isArray(parsed.recordTypes)) return false;
	for (const entry of parsed.sessions) {
		if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== "string") return false;
		if (!isPlainRecord(entry[1])) return false;
	}
	return true;
}

function parseSnapshot(row: LogHeaderRow): { readonly parsed: unknown; readonly valid: boolean } {
	if (row.snapshot_state_json === null || row.snapshot_version === null) {
		return { parsed: undefined, valid: false };
	}
	const snapshotSeq = row.snapshot_seq;
	if (
		snapshotSeq === null ||
		!Number.isInteger(snapshotSeq) ||
		snapshotSeq > row.head_seq ||
		snapshotSeq < row.first_seq - 1
	) {
		return { parsed: undefined, valid: false };
	}
	try {
		const parsed: unknown = JSON.parse(row.snapshot_state_json);
		if (!validSnapshotShape(parsed, row.snapshot_version, snapshotSeq)) {
			return { parsed: undefined, valid: false };
		}
		return { parsed, valid: true };
	} catch {
		return { parsed: undefined, valid: false };
	}
}

function tableExists(db: Database, name: string): boolean {
	const row = db
		.query("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(name) as { found: number } | null;
	return row !== null;
}

export function inspectHarnessHistory(
	database: HarnessHistoryDatabase,
	options: {
		readonly batchSize?: number;
		readonly minImageBytes?: number;
		readonly top?: number;
	} = {},
): HarnessHistoryReport {
	const db = resolveClient(database);
	const minImageBytes = options.minImageBytes ?? DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES;
	const top = options.top ?? 20;

	const logRows = db
		.query(
			`SELECT log_id, deleted, released, wake_at, first_seq, head_seq, snapshot_seq,
				snapshot_version, snapshot_state_json, COALESCE(LENGTH(snapshot_state_json), 0) AS snapshot_bytes
			 FROM harness_logs
			 ORDER BY log_id`,
		)
		.all() as Array<LogHeaderRow & { readonly snapshot_bytes: number }>;
	const totalsRows = db
		.query(
			`SELECT log_id, COUNT(*) AS entry_count, COALESCE(SUM(LENGTH(record_json)), 0) AS entry_bytes
			 FROM harness_log_entries GROUP BY log_id`,
		)
		.all() as Array<{
		readonly entry_bytes: number;
		readonly entry_count: number;
		readonly log_id: string;
	}>;
	const totalsByLog = new Map(totalsRows.map((row) => [row.log_id, row]));
	const supersededStmt = db.query(
		`SELECT COUNT(*) AS entry_count, COALESCE(SUM(LENGTH(record_json)), 0) AS entry_bytes
		 FROM harness_log_entries WHERE log_id = ? AND seq <= ?`,
	);
	const mediaEntryStmt = db.query(
		`SELECT record_json FROM harness_log_entries
		 WHERE log_id = ? AND seq > ? AND LENGTH(record_json) >= ?
		 ORDER BY seq LIMIT ? OFFSET ?`,
	);

	let totalSnapshotBytes = 0;
	let totalEntryCount = 0;
	let totalEntryBytes = 0;
	let totalSupersededEntryCount = 0;
	let totalSupersededEntryBytes = 0;
	let totalInlineMediaCount = 0;
	let totalInlineMediaBytes = 0;

	const reports: LogHistoryReport[] = [];

	for (const row of logRows) {
		const snapshotBytes = Number(row.snapshot_bytes ?? 0);
		totalSnapshotBytes += snapshotBytes;

		const snapshot = parseSnapshot(row);
		const snapMedia =
			snapshot.valid && row.snapshot_state_json !== null
				? inspectJsonForInlineMedia(row.snapshot_state_json, minImageBytes)
				: { bytes: 0, count: 0 };
		let inlineMediaCount = snapMedia.count;
		let inlineMediaBytes = snapMedia.bytes;

		const totals = totalsByLog.get(row.log_id);
		const entryCount = Number(totals?.entry_count ?? 0);
		const entryBytes = Number(totals?.entry_bytes ?? 0);
		let supersededEntryCount = 0;
		let supersededEntryBytes = 0;

		if (snapshot.valid && row.snapshot_seq !== null) {
			const superseded = supersededStmt.get(row.log_id, row.snapshot_seq) as {
				readonly entry_bytes: number;
				readonly entry_count: number;
			};
			supersededEntryCount = Number(superseded.entry_count ?? 0);
			supersededEntryBytes = Number(superseded.entry_bytes ?? 0);
		}

		const minSeq = snapshot.valid && row.snapshot_seq !== null ? row.snapshot_seq : 0;
		const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
		let offset = 0;
		for (;;) {
			const batch = mediaEntryStmt.all(
				row.log_id,
				minSeq,
				minImageBytes,
				batchSize,
				offset,
			) as Array<{
				readonly record_json: string;
			}>;
			if (batch.length === 0) break;
			for (const entry of batch) {
				const media = inspectJsonForInlineMedia(entry.record_json, minImageBytes);
				inlineMediaCount += media.count;
				inlineMediaBytes += media.bytes;
			}
			if (batch.length < batchSize) break;
			offset += batch.length;
		}

		totalEntryCount += entryCount;
		totalEntryBytes += entryBytes;
		totalSupersededEntryCount += supersededEntryCount;
		totalSupersededEntryBytes += supersededEntryBytes;
		totalInlineMediaCount += inlineMediaCount;
		totalInlineMediaBytes += inlineMediaBytes;

		reports.push({
			entryBytes,
			entryCount,
			inlineMediaBytes,
			inlineMediaCount,
			logId: row.log_id,
			snapshotBytes,
			snapshotSeq: snapshot.valid ? row.snapshot_seq : null,
			supersededEntryBytes,
			supersededEntryCount,
			totalBytes: snapshotBytes + entryBytes,
		});
	}

	reports.sort((a, b) => b.totalBytes - a.totalBytes);

	return {
		logs: top > 0 ? reports.slice(0, top) : reports,
		totalEntryBytes,
		totalEntryCount,
		totalInlineMediaBytes,
		totalInlineMediaCount,
		totalLogs: logRows.length,
		totalSnapshotBytes,
		totalSupersededEntryBytes,
		totalSupersededEntryCount,
	};
}

export async function compactHarnessHistory(
	database: HarnessHistoryDatabase,
	options: CompactHarnessHistoryOptions = {},
): Promise<CompactHarnessHistoryResult> {
	const db = resolveClient(database);
	const minImageBytes = options.minImageBytes ?? DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES;
	const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
	const pruneBeforeSnapshot = options.pruneBeforeSnapshot ?? true;
	const requireSnapshot = options.requireSnapshot ?? false;
	const skipActive = options.skipActive ?? false;

	let snapshotsUpdated = 0;
	let entriesPruned = 0;
	let entriesUpdated = 0;
	let inlineMediaReplaced = 0;
	let logsSkipped = 0;
	let reclaimedJsonBytes = 0;
	let totalProcessed = 0;

	const hasOffers = tableExists(db, "harness_log_offers");
	const logIds = db.query(`SELECT log_id FROM harness_logs ORDER BY log_id`).all() as Array<{
		readonly log_id: string;
	}>;

	const selectHeaderStmt = db.query(
		`SELECT log_id, deleted, released, wake_at, first_seq, head_seq, snapshot_seq,
			snapshot_version, snapshot_state_json
		 FROM harness_logs WHERE log_id = ?`,
	);
	const pendingOfferStmt = hasOffers
		? db.query(
				`SELECT 1 AS found FROM harness_log_offers WHERE log_id = ? AND consumed = 0 LIMIT 1`,
			)
		: undefined;
	const updateSnapshotStmt = db.query(
		`UPDATE harness_logs SET snapshot_state_json = ? WHERE log_id = ?`,
	);
	const updateFirstSeqStmt = db.query(
		`UPDATE harness_logs SET first_seq = MAX(first_seq, ?) WHERE log_id = ?`,
	);
	const supersededStatsStmt = db.query(
		`SELECT COUNT(*) AS entry_count, COALESCE(SUM(LENGTH(record_json)), 0) AS entry_bytes
		 FROM harness_log_entries WHERE log_id = ? AND seq <= ?`,
	);
	const selectSupersededStmt = db.query(
		`SELECT seq, record_json FROM harness_log_entries WHERE log_id = ? AND seq <= ? ORDER BY seq`,
	);
	const deleteSupersededStmt = db.query(
		`DELETE FROM harness_log_entries WHERE log_id = ? AND seq <= ?`,
	);
	const selectEntriesStmt = db.query(
		`SELECT seq, record_json FROM harness_log_entries
		 WHERE log_id = ? AND seq > ? ORDER BY seq LIMIT ? OFFSET ?`,
	);
	const updateEntryStmt = db.query(
		`UPDATE harness_log_entries SET record_json = ? WHERE log_id = ? AND seq = ?`,
	);

	const isActiveLog = (row: LogHeaderRow): boolean =>
		row.deleted !== 0 ||
		row.released === 0 ||
		row.wake_at !== null ||
		(pendingOfferStmt?.get(row.log_id) ?? null) !== null;

	const pruneLog = db.transaction(
		(logId: string): { readonly pruned: number; readonly bytes: number } => {
			const row = selectHeaderStmt.get(logId) as LogHeaderRow | null;
			if (row === null) return { pruned: 0, bytes: 0 };
			if (skipActive && isActiveLog(row)) return { pruned: 0, bytes: 0 };
			const snapshot = parseSnapshot(row);
			if (!snapshot.valid || row.snapshot_seq === null || !pruneBeforeSnapshot) {
				return { pruned: 0, bytes: 0 };
			}
			const stats = supersededStatsStmt.get(logId, row.snapshot_seq) as {
				readonly entry_bytes: number;
				readonly entry_count: number;
			};
			const pruned = Number(stats.entry_count ?? 0);
			if (pruned === 0) return { pruned: 0, bytes: 0 };
			deleteSupersededStmt.run(logId, row.snapshot_seq);
			updateFirstSeqStmt.run(row.snapshot_seq + 1, logId);
			return { pruned, bytes: Number(stats.entry_bytes ?? 0) };
		},
	);

	const maybeCompactSnapshot = db.transaction(
		(
			logId: string,
		): {
			readonly replaced: number;
			readonly savedBytes: number;
			readonly updated: boolean;
		} => {
			const row = selectHeaderStmt.get(logId) as LogHeaderRow | null;
			if (row === null || row.snapshot_state_json === null) {
				return { replaced: 0, savedBytes: 0, updated: false };
			}
			if (skipActive && isActiveLog(row)) {
				return { replaced: 0, savedBytes: 0, updated: false };
			}
			const snapshot = parseSnapshot(row);
			if (!snapshot.valid || row.snapshot_state_json.length < minImageBytes) {
				return { replaced: 0, savedBytes: 0, updated: false };
			}
			const stripped = stripInlineMediaData(snapshot.parsed, minImageBytes);
			if (!stripped.changed) return { replaced: 0, savedBytes: 0, updated: false };
			const serialized = JSON.stringify(stripped.value);
			if (serialized.length >= row.snapshot_state_json.length) {
				return { replaced: 0, savedBytes: 0, updated: false };
			}
			updateSnapshotStmt.run(serialized, logId);
			return {
				replaced: stripped.replacedCount,
				savedBytes: row.snapshot_state_json.length - serialized.length,
				updated: true,
			};
		},
	);

	const updateEntry = db.transaction(
		(
			logId: string,
			seq: number,
		): {
			readonly replaced: number;
			readonly savedBytes: number;
			readonly updated: boolean;
		} => {
			const current = db
				.query(`SELECT record_json FROM harness_log_entries WHERE log_id = ? AND seq = ?`)
				.get(logId, seq) as { readonly record_json: string } | null;
			if (current === null || current.record_json.length < minImageBytes) {
				return { replaced: 0, savedBytes: 0, updated: false };
			}
			const stripped = stripInlineMediaData(JSON.parse(current.record_json), minImageBytes);
			if (!stripped.changed) return { replaced: 0, savedBytes: 0, updated: false };
			const serialized = JSON.stringify(stripped.value);
			if (serialized.length >= current.record_json.length) {
				return { replaced: 0, savedBytes: 0, updated: false };
			}
			updateEntryStmt.run(serialized, logId, seq);
			return {
				replaced: stripped.replacedCount,
				savedBytes: current.record_json.length - serialized.length,
				updated: true,
			};
		},
	);

	for (const { log_id: logId } of logIds) {
		const row = selectHeaderStmt.get(logId) as LogHeaderRow | null;
		if (row === null) continue;
		if (skipActive && isActiveLog(row)) {
			logsSkipped += 1;
			continue;
		}
		const snapshot = parseSnapshot(row);
		if (requireSnapshot && !snapshot.valid) {
			logsSkipped += 1;
			continue;
		}
		totalProcessed += 1;

		const compactedSnap = maybeCompactSnapshot(logId);
		if (compactedSnap.updated) {
			snapshotsUpdated += 1;
			inlineMediaReplaced += compactedSnap.replaced;
			reclaimedJsonBytes += compactedSnap.savedBytes;
		}

		if (
			options.episodeArchiver !== undefined &&
			pruneBeforeSnapshot &&
			snapshot.valid &&
			row.snapshot_seq !== null
		) {
			const supersededRows = selectSupersededStmt.all(logId, row.snapshot_seq) as Array<{
				readonly record_json: string;
				readonly seq: number;
			}>;
			if (supersededRows.length > 0) {
				await options.episodeArchiver.archiveBeforePrune({
					entries: supersededRows.map((entry) => ({
						recordJson: entry.record_json,
						seq: entry.seq,
					})),
					logId,
				});
			}
		}
		const pruned = pruneLog(logId);
		if (pruned.pruned > 0) {
			entriesPruned += pruned.pruned;
			reclaimedJsonBytes += pruned.bytes;
		}
		await yieldToEventLoop();

		const minSeq = snapshot.valid && row.snapshot_seq !== null ? row.snapshot_seq : 0;
		let offset = 0;
		for (;;) {
			const batch = selectEntriesStmt.all(logId, minSeq, batchSize, offset) as Array<{
				readonly record_json: string;
				readonly seq: number;
			}>;
			if (batch.length === 0) break;
			for (const entry of batch) {
				if (entry.record_json.length < minImageBytes) continue;
				if (!hasMediaMarker(entry.record_json)) continue;
				const updated = updateEntry(logId, entry.seq);
				if (updated.updated) {
					entriesUpdated += 1;
					inlineMediaReplaced += updated.replaced;
					reclaimedJsonBytes += updated.savedBytes;
				}
			}
			if (batch.length < batchSize) break;
			// Re-scan from the same offset when entries are updated in place (row count is stable).
			offset += batch.length;
			await yieldToEventLoop();
		}
	}

	let vacuumed = false;
	if (options.vacuum === true) {
		db.exec("VACUUM");
		vacuumed = true;
	}

	return {
		entriesPruned,
		entriesUpdated,
		inlineMediaReplaced,
		logsSkipped,
		reclaimedJsonBytes,
		snapshotsUpdated,
		totalProcessed,
		vacuumed,
	};
}
