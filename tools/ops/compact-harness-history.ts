import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import {
	compactHarnessHistory,
	DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
	inspectHarnessHistory,
	stripInlineMediaData,
} from "@tsukaima/core";

export { compactHarnessHistory, inspectHarnessHistory, stripInlineMediaData };

function formatMiB(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function parseCliArgs(argv: readonly string[]): {
	readonly allowInPlace: boolean;
	readonly apply: boolean;
	readonly dbPath: string | undefined;
	readonly json: boolean;
	readonly minImageBytes: number;
	readonly pruneBeforeSnapshot: boolean;
	readonly requireSnapshot: boolean;
	readonly skipActive: boolean;
	readonly top: number;
	readonly vacuum: boolean;
} {
	let dbPath: string | undefined;
	let apply = false;
	let allowInPlace = false;
	let json = false;
	let minImageBytes = DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES;
	let pruneBeforeSnapshot = true;
	let requireSnapshot = false;
	let skipActive = false;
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
		} else if (arg === "--require-snapshot") {
			requireSnapshot = true;
		} else if (arg === "--skip-active") {
			skipActive = true;
		} else if (arg === "--vacuum") {
			vacuum = true;
		} else if (arg === "--min-image-bytes" && argv[i + 1] !== undefined) {
			minImageBytes = Math.max(
				256,
				Number.parseInt(argv[++i] ?? "", 10) || DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
			);
		} else if (arg === "--top" && argv[i + 1] !== undefined) {
			top = Math.max(1, Number.parseInt(argv[++i] ?? "", 10) || 20);
		}
	}

	return {
		allowInPlace,
		apply,
		dbPath,
		json,
		minImageBytes,
		pruneBeforeSnapshot,
		requireSnapshot,
		skipActive,
		top,
		vacuum,
	};
}

const USAGE =
	"Usage: bun tools/ops/compact-harness-history.ts --db <sqlite-copy-path> [--apply] [--vacuum] [--no-prune] [--require-snapshot] [--skip-active] [--min-image-bytes 16384] [--top 20] [--json]";

async function main(argv: readonly string[]): Promise<number> {
	const args = parseCliArgs(argv);
	if (args.dbPath === undefined) {
		console.error(USAGE);
		return 1;
	}

	const absPath = resolve(args.dbPath);
	const protectedPaths = new Set(["/data/domain.sqlite", "/opt/tsukaima/data/domain.sqlite"]);
	if (args.apply && protectedPaths.has(absPath) && !args.allowInPlace) {
		console.error(
			`Refusing to mutate protected production path (${absPath}). Copy the DB first or pass --allow-in-place explicitly.`,
		);
		return 2;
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
			return 0;
		}

		const compacted = await compactHarnessHistory(db, {
			minImageBytes: args.minImageBytes,
			pruneBeforeSnapshot: args.pruneBeforeSnapshot,
			requireSnapshot: args.requireSnapshot,
			skipActive: args.skipActive,
			vacuum: args.vacuum,
		});
		if (args.vacuum) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		const after = inspectHarnessHistory(db, {
			minImageBytes: args.minImageBytes,
			top: args.top,
		});
		if (args.json) {
			console.log(JSON.stringify({ after, before, compacted, mode: "apply" }, null, 2));
		} else {
			console.log(`Mode: apply — ${absPath}`);
			console.log(
				`Updated snapshots=${compacted.snapshotsUpdated}, entries=${compacted.entriesUpdated}, pruned=${compacted.entriesPruned}, inlineMediaReplaced=${compacted.inlineMediaReplaced}, skipped=${compacted.logsSkipped}, reclaimedJson=${formatMiB(compacted.reclaimedJsonBytes)}, vacuumed=${compacted.vacuumed}`,
			);
			console.log(
				`After: Snapshots=${formatMiB(after.totalSnapshotBytes)}, Entries=${after.totalEntryCount} (${formatMiB(after.totalEntryBytes)})`,
			);
		}
		return 0;
	} finally {
		db.close();
	}
}

if (import.meta.main) {
	process.exit(await main(process.argv.slice(2)));
}
