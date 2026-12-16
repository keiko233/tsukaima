import { Database } from "bun:sqlite";
import { resolve } from "node:path";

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

export interface CompactHarnessHistoryOptions {
	readonly minImageBytes?: number;
	readonly pruneBeforeSnapshot?: boolean;
	readonly vacuum?: boolean;
}

export interface CompactHarnessHistoryResult {
	readonly entriesPruned: number;
	readonly entriesUpdated: number;
	readonly inlineMediaReplaced: number;
	readonly reclaimedJsonBytes: number;
	readonly snapshotsUpdated: number;
	readonly vacuumed: boolean;
}

const DEFAULT_MIN_IMAGE_BYTES = 16 * 1024;
const INLINE_MEDIA_TYPES = new Set(["audio", "document", "image", "video"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatOmittedNote(kind: string, mimeType: unknown, base64Length: number): string {
	const mime =
		typeof mimeType === "string" && mimeType.length > 0 ? mimeType : "application/octet-stream";
	const approxKb = Math.max(1, Math.round((base64Length * 3) / 4 / 1024));
	return `[inline ${kind} omitted during history compaction: ${mime}, ~${approxKb}KB]`;
}

export function stripInlineMediaData(
	input: unknown,
	minBytes = DEFAULT_MIN_IMAGE_BYTES,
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
	if (!rawJson.includes('"data"') && !rawJson.includes('"image"')) {
		return { bytes: 0, count: 0 };
	}
	try {
		const parsed: unknown = JSON.parse(rawJson);
		const result = stripInlineMediaData(parsed, minBytes);
		return { bytes: result.savedBytes, count: result.replacedCount };
	} catch {
		return { bytes: 0, count: 0 };
	}
}

export function inspectHarnessHistory(
	db: Database,
	options: { readonly minImageBytes?: number; readonly top?: number } = {},
): HarnessHistoryReport {
	const minImageBytes = options.minImageBytes ?? DEFAULT_MIN_IMAGE_BYTES;
	const top = options.top ?? 20;

	const logRows = db
		.query(
			`SELECT log_id, snapshot_seq, snapshot_state_json, COALESCE(LENGTH(snapshot_state_json), 0) AS snapshot_bytes
			 FROM harness_logs`,
		)
		.all() as Array<{
		log_id: string;
		snapshot_bytes: number;
		snapshot_seq: number | null;
		snapshot_state_json: string | null;
	}>;

	const entryStmt = db.query(
		`SELECT seq, record_json, LENGTH(record_json) AS record_bytes
		 FROM harness_log_entries
		 WHERE log_id = ?`,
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

		const snapMedia = inspectJsonForInlineMedia(row.snapshot_state_json, minImageBytes);
		let inlineMediaCount = snapMedia.count;
		let inlineMediaBytes = snapMedia.bytes;

		let entryCount = 0;
		let entryBytes = 0;
		let supersededEntryCount = 0;
		let supersededEntryBytes = 0;

		const entries = entryStmt.all(row.log_id) as Array<{
			record_bytes: number;
			record_json: string;
			seq: number;
		}>;
		for (const entry of entries) {
			const bytes = Number(entry.record_bytes ?? 0);
			entryCount += 1;
			entryBytes += bytes;
			if (row.snapshot_seq !== null && entry.seq <= row.snapshot_seq) {
				supersededEntryCount += 1;
				supersededEntryBytes += bytes;
			} else {
				const media = inspectJsonForInlineMedia(entry.record_json, minImageBytes);
				inlineMediaCount += media.count;
				inlineMediaBytes += media.bytes;
			}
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
			snapshotSeq: row.snapshot_seq,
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

export function compactHarnessHistory(
	db: Database,
	options: CompactHarnessHistoryOptions = {},
): CompactHarnessHistoryResult {
	const minImageBytes = options.minImageBytes ?? DEFAULT_MIN_IMAGE_BYTES;
	const pruneBeforeSnapshot = options.pruneBeforeSnapshot ?? true;

	let snapshotsUpdated = 0;
	let entriesPruned = 0;
	let entriesUpdated = 0;
	let inlineMediaReplaced = 0;
	let reclaimedJsonBytes = 0;

	const logRows = db
		.query(`SELECT log_id, first_seq, snapshot_seq, snapshot_state_json FROM harness_logs`)
		.all() as Array<{
		first_seq: number;
		log_id: string;
		snapshot_seq: number | null;
		snapshot_state_json: string | null;
	}>;

	const updateSnapshotStmt = db.query(
		`UPDATE harness_logs SET snapshot_state_json = ? WHERE log_id = ?`,
	);
	const updateFirstSeqStmt = db.query(`UPDATE harness_logs SET first_seq = ? WHERE log_id = ?`);
	const selectSupersededStmt = db.query(
		`SELECT COALESCE(SUM(LENGTH(record_json)), 0) AS bytes, COUNT(*) AS cnt
		 FROM harness_log_entries
		 WHERE log_id = ? AND seq <= ?`,
	);
	const deleteSupersededStmt = db.query(
		`DELETE FROM harness_log_entries WHERE log_id = ? AND seq <= ?`,
	);
	const selectEntriesStmt = db.query(
		`SELECT seq, record_json FROM harness_log_entries WHERE log_id = ?`,
	);
	const updateEntryStmt = db.query(
		`UPDATE harness_log_entries SET record_json = ? WHERE log_id = ? AND seq = ?`,
	);

	const runTx = db.transaction(() => {
		for (const row of logRows) {
			if (row.snapshot_state_json !== null && row.snapshot_state_json.length >= minImageBytes) {
				try {
					const parsed: unknown = JSON.parse(row.snapshot_state_json);
					const stripped = stripInlineMediaData(parsed, minImageBytes);
					if (stripped.changed) {
						const serialized = JSON.stringify(stripped.value);
						updateSnapshotStmt.run(serialized, row.log_id);
						snapshotsUpdated += 1;
						inlineMediaReplaced += stripped.replacedCount;
						reclaimedJsonBytes += Math.max(0, row.snapshot_state_json.length - serialized.length);
					}
				} catch {
					// Preserve unparseable snapshot untouched.
				}
			}

			if (pruneBeforeSnapshot && row.snapshot_seq !== null && row.snapshot_state_json !== null) {
				const stats = selectSupersededStmt.get(row.log_id, row.snapshot_seq) as {
					bytes: number;
					cnt: number;
				} | null;
				const cnt = Number(stats?.cnt ?? 0);
				if (cnt > 0) {
					deleteSupersededStmt.run(row.log_id, row.snapshot_seq);
					const nextFirstSeq = Math.max(Number(row.first_seq ?? 1), row.snapshot_seq + 1);
					updateFirstSeqStmt.run(nextFirstSeq, row.log_id);
					entriesPruned += cnt;
					reclaimedJsonBytes += Number(stats?.bytes ?? 0);
				}
			}

			const remaining = selectEntriesStmt.all(row.log_id) as Array<{
				record_json: string;
				seq: number;
			}>;
			for (const entry of remaining) {
				if (entry.record_json.length < minImageBytes) continue;
				if (!entry.record_json.includes('"data"') && !entry.record_json.includes('"image"')) {
					continue;
				}
				try {
					const parsed: unknown = JSON.parse(entry.record_json);
					const stripped = stripInlineMediaData(parsed, minImageBytes);
					if (stripped.changed) {
						const serialized = JSON.stringify(stripped.value);
						updateEntryStmt.run(serialized, row.log_id, entry.seq);
						entriesUpdated += 1;
						inlineMediaReplaced += stripped.replacedCount;
						reclaimedJsonBytes += Math.max(0, entry.record_json.length - serialized.length);
					}
				} catch {
					// Preserve unparseable entry untouched.
				}
			}
		}
	});

	runTx();

	let vacuumed = false;
	if (options.vacuum === true) {
		db.exec("VACUUM");
		vacuumed = true;
	}

	return {
		entriesPruned,
		entriesUpdated,
		inlineMediaReplaced,
		reclaimedJsonBytes,
		snapshotsUpdated,
		vacuumed,
	};
}

function formatMiB(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function parseCliArgs(argv: readonly string[]): {
	readonly allowInPlace: boolean;
	readonly apply: boolean;
	readonly dbPath: string | undefined;
	readonly json: boolean;
	readonly minImageBytes: number;
	readonly pruneBeforeSnapshot: boolean;
	readonly top: number;
	readonly vacuum: boolean;
} {
	let dbPath: string | undefined;
	let apply = false;
	let allowInPlace = false;
	let json = false;
	let minImageBytes = DEFAULT_MIN_IMAGE_BYTES;
	let pruneBeforeSnapshot = true;
	let top = 20;
	let vacuum = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--db" && argv[i + 1] !== undefined) {
			dbPath = argv[++i];
		} else if (arg === "--apply") {
			apply = true;
		} else if (arg === "--allow-in-place") {
			allowInPlace = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--no-prune") {
			pruneBeforeSnapshot = false;
		} else if (arg === "--vacuum") {
			vacuum = true;
		} else if (arg === "--min-image-bytes" && argv[i + 1] !== undefined) {
			minImageBytes = Math.max(
				256,
				Number.parseInt(argv[++i] ?? "", 10) || DEFAULT_MIN_IMAGE_BYTES,
			);
		} else if (arg === "--top" && argv[i + 1] !== undefined) {
			top = Math.max(1, Number.parseInt(argv[++i] ?? "", 10) || 20);
		}
	}

	return { allowInPlace, apply, dbPath, json, minImageBytes, pruneBeforeSnapshot, top, vacuum };
}

if (import.meta.main) {
	const args = parseCliArgs(process.argv.slice(2));
	if (args.dbPath === undefined) {
		console.error(
			"Usage: bun tools/ops/compact-harness-history.ts --db <sqlite-copy-path> [--apply] [--vacuum] [--no-prune] [--min-image-bytes 16384] [--top 20] [--json]",
		);
		process.exit(1);
	}

	const absPath = resolve(args.dbPath);
	const protectedPaths = new Set(["/data/domain.sqlite", "/opt/tsukaima/data/domain.sqlite"]);
	if (args.apply && protectedPaths.has(absPath) && !args.allowInPlace) {
		console.error(
			`Refusing to mutate protected production path (${absPath}). Copy the DB first or pass --allow-in-place explicitly.`,
		);
		process.exit(2);
	}

	const db = new Database(absPath, args.apply ? { readwrite: true } : { readonly: true });
	try {
		const before = inspectHarnessHistory(db, {
			minImageBytes: args.minImageBytes,
			top: args.top,
		});
		if (!args.apply) {
			if (args.json) {
				console.log(JSON.stringify({ mode: "dry-run", report: before }, null, 2));
			} else {
				console.log(`Mode: dry-run (read-only) — ${absPath}`);
				console.log(
					`Logs: ${before.totalLogs} | Snapshots: ${formatMiB(before.totalSnapshotBytes)} | Entries: ${before.totalEntryCount} (${formatMiB(before.totalEntryBytes)})`,
				);
				console.log(
					`Reclaimable: superseded entries=${before.totalSupersededEntryCount} (${formatMiB(before.totalSupersededEntryBytes)}), inline media=${before.totalInlineMediaCount} (${formatMiB(before.totalInlineMediaBytes)})`,
				);
				for (const item of before.logs) {
					console.log(
						`  ${item.logId}: total=${formatMiB(item.totalBytes)} snap=${formatMiB(item.snapshotBytes)} entries=${item.entryCount} (${formatMiB(item.entryBytes)}) superseded=${item.supersededEntryCount} inlineMedia=${item.inlineMediaCount} (${formatMiB(item.inlineMediaBytes)})`,
					);
				}
			}
		} else {
			const compacted = compactHarnessHistory(db, {
				minImageBytes: args.minImageBytes,
				pruneBeforeSnapshot: args.pruneBeforeSnapshot,
				vacuum: args.vacuum,
			});
			const after = inspectHarnessHistory(db, {
				minImageBytes: args.minImageBytes,
				top: args.top,
			});
			if (args.json) {
				console.log(JSON.stringify({ after, before, compacted, mode: "apply" }, null, 2));
			} else {
				console.log(`Mode: apply — ${absPath}`);
				console.log(
					`Updated snapshots=${compacted.snapshotsUpdated}, entries=${compacted.entriesUpdated}, pruned=${compacted.entriesPruned}, inlineMediaReplaced=${compacted.inlineMediaReplaced}, reclaimedJson=${formatMiB(compacted.reclaimedJsonBytes)}, vacuumed=${compacted.vacuumed}`,
				);
				console.log(
					`After: Snapshots=${formatMiB(after.totalSnapshotBytes)}, Entries=${after.totalEntryCount} (${formatMiB(after.totalEntryBytes)})`,
				);
			}
		}
	} finally {
		db.close();
	}
}
