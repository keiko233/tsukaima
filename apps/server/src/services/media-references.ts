import { Database } from "bun:sqlite";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

/** Longest uninterrupted stretch of synchronous scanning, so chat turns stay responsive. */
const SCAN_SLICE_MS = 20;
/** Shortest text that can hold a media id (a UUID). */
const MIN_REFERENCE_LENGTH = 36;
const REFERENCE_PATTERN =
	/[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

/**
 * Domain tables that repeat tool results or describe the media itself. An id that only appears
 * here is history, not a use of the media. Every other table counts as a use, so a table added
 * later keeps its media until it is listed here on purpose.
 */
const HISTORY_TABLES: ReadonlySet<string> = new Set([
	"audit_log",
	"conversation_run_segments",
	"harness_log_entries",
	"harness_log_offers",
	"harness_logs",
	"harness_metadata",
	"harness_session_index",
	"media",
	"media_origins",
	"memory_episodes",
]);

/**
 * Columns that name media without using it. Plugins key per-media caches by media id, and a
 * cached analysis must not keep the bytes it describes. The stored values still count.
 */
const IGNORED_COLUMNS: ReadonlySet<string> = new Set(["plugin_kv_storage.key"]);

export interface MediaReferenceCandidate {
	readonly id: string;
	readonly sha256: string;
}

const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

async function scanTable(
	connection: Database,
	table: { readonly name: string; readonly wr: number },
	visit: (text: string) => void,
	signal: AbortSignal | undefined,
): Promise<void> {
	const columns = (
		connection.query("SELECT name, type FROM pragma_table_info(?)").all(table.name) as {
			readonly name: string;
			readonly type: string;
		}[]
	)
		.filter(
			(column) =>
				!/INT|REAL|FLOA|DOUB|NUM|BLOB/iu.test(column.type) &&
				!IGNORED_COLUMNS.has(`${table.name}.${column.name}`),
		)
		.map((column) => quote(column.name));
	if (columns.length === 0) return;
	const texts = columns.map(
		(name) =>
			`CASE WHEN typeof(${name}) = 'text' AND length(${name}) >= ${MIN_REFERENCE_LENGTH} THEN ${name} END`,
	);
	const source = `json_array(${texts.join(", ")}) AS scan_text FROM ${quote(table.name)}`;
	if (table.wr === 1) {
		// Without a rowid there is no cheap way to resume, so these small tables are read at once.
		for (const row of connection.query(`SELECT ${source}`).iterate() as Iterable<{
			readonly scan_text: string;
		}>) {
			visit(row.scan_text);
		}
		return;
	}
	const statement = connection.query(
		`SELECT rowid AS scan_rowid, ${source} WHERE rowid > ? ORDER BY rowid`,
	);
	let lastRowId = Number.MIN_SAFE_INTEGER;
	for (let finished = false; !finished;) {
		signal?.throwIfAborted();
		finished = true;
		const sliceEndsAt = performance.now() + SCAN_SLICE_MS;
		for (const row of statement.iterate(lastRowId) as Iterable<{
			readonly scan_rowid: number;
			readonly scan_text: string;
		}>) {
			lastRowId = row.scan_rowid;
			visit(row.scan_text);
			if (performance.now() >= sliceEndsAt) {
				finished = false;
				break;
			}
		}
		await yieldToEventLoop();
	}
}

export interface MediaReferenceLocation {
	readonly source: "domain" | "plugin";
	readonly table: string;
}

export async function findReferencedMedia(input: {
	readonly candidates: readonly MediaReferenceCandidate[];
	readonly domain: Database;
	readonly onLocation?: (mediaId: string, location: MediaReferenceLocation) => void;
	readonly pluginDatabaseDir: string;
	readonly signal?: AbortSignal;
}): Promise<ReadonlySet<string>> {
	const idByNeedle = new Map<string, string>();
	for (const { id, sha256 } of input.candidates) {
		idByNeedle.set(id, id);
		idByNeedle.set(sha256, id);
	}
	const referenced = new Set<string>();
	const scanWithLocation = async (
		connection: Database,
		excluded: ReadonlySet<string>,
		source: "domain" | "plugin",
		prefix: string,
	): Promise<void> => {
		const tables = connection
			.query(
				"SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
			)
			.all() as { readonly name: string; readonly wr: number }[];
		for (const table of tables) {
			if (excluded.has(table.name)) continue;
			const tableLabel = prefix.length > 0 ? `${prefix}:${table.name}` : table.name;
			await scanTable(
				connection,
				table,
				(text) => {
					for (const [needle] of text.matchAll(REFERENCE_PATTERN)) {
						const id = idByNeedle.get(needle);
						if (id !== undefined) {
							referenced.add(id);
							input.onLocation?.(id, { source, table: tableLabel });
						}
					}
				},
				input.signal,
			);
		}
	};
	await scanWithLocation(input.domain, HISTORY_TABLES, "domain", "");
	const files = await readdir(input.pluginDatabaseDir).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	});
	for (const file of files.filter((name) => name.endsWith(".sqlite"))) {
		const connection = new Database(join(input.pluginDatabaseDir, file), { readonly: true });
		try {
			const pluginName = file.replace(/\.sqlite$/u, "");
			await scanWithLocation(connection, new Set(), "plugin", pluginName);
		} finally {
			connection.close();
		}
	}
	return referenced;
}
