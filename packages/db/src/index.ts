import { Database } from "bun:sqlite";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema.ts";

export * from "./schema.ts";

export type TsukaimaDatabase = ReturnType<typeof drizzle<typeof schema>>;

export type DomainDbTempStore = "DEFAULT" | "FILE" | "MEMORY";

export interface DomainDatabasePragmaConfig {
	/** SQLite page cache size in KiB (applied as `PRAGMA cache_size = -<kb>`). */
	readonly cacheSizeKb: number;
	/** SQLite memory-mapped I/O cap in bytes for file databases (`0` disables mmap). */
	readonly mmapSizeBytes: number;
	/** SQLite `PRAGMA temp_store` mode (`DEFAULT` | `FILE` | `MEMORY`). */
	readonly tempStore: DomainDbTempStore;
}

export interface OpenDomainDatabaseOptions {
	readonly pragmas?: Partial<DomainDatabasePragmaConfig>;
}

/**
 * Modest SQLite memory defaults for small/medium deployments:
 * - `cache_size = -16384` (16 MiB, previously 64 MiB; clamped to `[2 MiB, 2 GiB]` so 32-bit
 *   signed `PRAGMA cache_size = -<kb>` never overflows to `0`)
 * - `mmap_size = 33554432` (32 MiB, previously 128 MiB; clamped to `[0, SQLITE_MAX_MMAP_SIZE]`)
 * - `temp_store = DEFAULT` (spills large temporary B-trees/sorts to disk instead of pinning RAM)
 *
 * All three can be overridden via `TSUKAIMA_DB_CACHE_SIZE_KB`, `TSUKAIMA_DB_MMAP_SIZE_BYTES`,
 * and `TSUKAIMA_DB_TEMP_STORE` (or programmatically via `openDomainDatabase(path, { pragmas })`).
 */
export const DEFAULT_DB_CACHE_SIZE_KB = 16_384;
export const MIN_DB_CACHE_SIZE_KB = 2_048;
export const MAX_DB_CACHE_SIZE_KB = 2_097_152;
export const DEFAULT_DB_MMAP_SIZE_BYTES = 33_554_432;
export const MIN_DB_MMAP_SIZE_BYTES = 0;
export const MAX_DB_MMAP_SIZE_BYTES = 2_147_418_112;
export const DEFAULT_DB_TEMP_STORE: DomainDbTempStore = "DEFAULT";

const VALID_TEMP_STORES = new Set<DomainDbTempStore>(["DEFAULT", "FILE", "MEMORY"]);

const MIGRATIONS_FOLDER = new URL("../drizzle", import.meta.url).pathname;

interface MigrationWatermark {
	readonly count: number;
	readonly maxCreatedAt: number;
}

interface MigratedTemplateSnapshot {
	readonly bytes: Uint8Array;
	readonly watermark: MigrationWatermark;
}

let cachedTemplateSnapshot: MigratedTemplateSnapshot | undefined;

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function parseBoundedInt(
	raw: string | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	if (raw === undefined) return fallback;
	const trimmed = raw.trim();
	if (trimmed.length === 0 || !/^\d+$/u.test(trimmed)) return fallback;
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isFinite(parsed)) return fallback;
	return clampInt(parsed, min, max);
}

function normalizeBoundedInt(
	value: number | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
	return clampInt(Math.floor(value), min, max);
}

function parseTempStore(raw: string | undefined, fallback: DomainDbTempStore): DomainDbTempStore {
	if (raw === undefined) return fallback;
	const normalized = raw.trim().toUpperCase() as DomainDbTempStore;
	return VALID_TEMP_STORES.has(normalized) ? normalized : fallback;
}

export function resolveDomainPragmaConfig(
	overrides?: Partial<DomainDatabasePragmaConfig>,
	env: Readonly<Record<string, string | undefined>> = process.env,
): DomainDatabasePragmaConfig {
	const envCacheSizeKb = parseBoundedInt(
		env.TSUKAIMA_DB_CACHE_SIZE_KB,
		DEFAULT_DB_CACHE_SIZE_KB,
		MIN_DB_CACHE_SIZE_KB,
		MAX_DB_CACHE_SIZE_KB,
	);
	const envMmapSizeBytes = parseBoundedInt(
		env.TSUKAIMA_DB_MMAP_SIZE_BYTES,
		DEFAULT_DB_MMAP_SIZE_BYTES,
		MIN_DB_MMAP_SIZE_BYTES,
		MAX_DB_MMAP_SIZE_BYTES,
	);
	const envTempStore = parseTempStore(env.TSUKAIMA_DB_TEMP_STORE, DEFAULT_DB_TEMP_STORE);

	return {
		cacheSizeKb: normalizeBoundedInt(
			overrides?.cacheSizeKb,
			envCacheSizeKb,
			MIN_DB_CACHE_SIZE_KB,
			MAX_DB_CACHE_SIZE_KB,
		),
		mmapSizeBytes: normalizeBoundedInt(
			overrides?.mmapSizeBytes,
			envMmapSizeBytes,
			MIN_DB_MMAP_SIZE_BYTES,
			MAX_DB_MMAP_SIZE_BYTES,
		),
		tempStore:
			overrides?.tempStore !== undefined && VALID_TEMP_STORES.has(overrides.tempStore)
				? overrides.tempStore
				: envTempStore,
	};
}

function readMigrationWatermark(raw: Database): MigrationWatermark | undefined {
	try {
		const row = raw
			.query(
				'SELECT COUNT(*) AS count, COALESCE(MAX(created_at), 0) AS maxCreatedAt FROM "__drizzle_migrations"',
			)
			.get() as { count?: number; maxCreatedAt?: number } | null;
		if (row === null || typeof row.count !== "number" || row.count <= 0) {
			return undefined;
		}
		return {
			count: row.count,
			maxCreatedAt: typeof row.maxCreatedAt === "number" ? row.maxCreatedAt : 0,
		};
	} catch {
		return undefined;
	}
}

function getMigratedTemplateSnapshot(): MigratedTemplateSnapshot {
	if (cachedTemplateSnapshot !== undefined) return cachedTemplateSnapshot;
	const templateDb = new Database(":memory:");
	try {
		migrate(drizzle(templateDb, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
		const watermark = readMigrationWatermark(templateDb);
		if (watermark === undefined) {
			throw new Error("Failed to read Drizzle migration watermark from template database");
		}
		const serialized = templateDb.serialize();
		cachedTemplateSnapshot = {
			bytes: new Uint8Array(serialized),
			watermark,
		};
		return cachedTemplateSnapshot;
	} finally {
		templateDb.close();
	}
}

function isTemplateCloneEnabled(): boolean {
	return process.env.TSUKAIMA_DB_TEMPLATE_CLONE !== "0";
}

function configureDomainPragmas(
	database: Database,
	inMemory: boolean,
	config: DomainDatabasePragmaConfig,
): void {
	if (!inMemory) {
		database.run("PRAGMA journal_mode = WAL");
	}
	database.run("PRAGMA synchronous = NORMAL");
	database.run("PRAGMA busy_timeout = 5000");
	database.run("PRAGMA foreign_keys = ON");
	database.run(`PRAGMA cache_size = -${config.cacheSizeKb}`);
	database.run(`PRAGMA temp_store = ${config.tempStore}`);
	if (!inMemory) {
		database.run(`PRAGMA mmap_size = ${config.mmapSizeBytes}`);
	}
}

export async function openDomainDatabase(
	path: string,
	options: OpenDomainDatabaseOptions = {},
): Promise<TsukaimaDatabase> {
	const cloneEnabled = isTemplateCloneEnabled();
	const pragmaConfig = resolveDomainPragmaConfig(options.pragmas);
	if (path === ":memory:") {
		const database = cloneEnabled
			? Database.deserialize(new Uint8Array(getMigratedTemplateSnapshot().bytes))
			: new Database(":memory:");
		configureDomainPragmas(database, true, pragmaConfig);
		return drizzle(database, { schema });
	}

	if (cloneEnabled && path.length > 0 && !path.startsWith("file:")) {
		const existing = await fs.stat(path).catch(() => undefined);
		if (existing === undefined) {
			await fs.mkdir(dirname(path), { recursive: true });
			await fs.writeFile(path, getMigratedTemplateSnapshot().bytes);
		}
	}

	const database = new Database(path, { create: true });
	configureDomainPragmas(database, false, pragmaConfig);
	return drizzle(database, { schema });
}

export function migrateDomainDatabase(database: TsukaimaDatabase): void {
	if (cachedTemplateSnapshot !== undefined) {
		const current = readMigrationWatermark(database.$client);
		const target = cachedTemplateSnapshot.watermark;
		if (
			current !== undefined &&
			current.count === target.count &&
			current.maxCreatedAt === target.maxCreatedAt
		) {
			return;
		}
	}
	migrate(database, { migrationsFolder: MIGRATIONS_FOLDER });
}
