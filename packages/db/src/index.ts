import { Database } from "bun:sqlite";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema.ts";

export * from "./schema.ts";

export type TsukaimaDatabase = ReturnType<typeof drizzle<typeof schema>>;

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

function configureDomainPragmas(database: Database, inMemory: boolean): void {
	if (!inMemory) {
		database.run("PRAGMA journal_mode = WAL");
	}
	database.run("PRAGMA synchronous = NORMAL");
	database.run("PRAGMA busy_timeout = 5000");
	database.run("PRAGMA foreign_keys = ON");
	database.run("PRAGMA cache_size = -65536");
	database.run("PRAGMA temp_store = MEMORY");
	if (!inMemory) {
		database.run("PRAGMA mmap_size = 134217728");
	}
}

export async function openDomainDatabase(path: string): Promise<TsukaimaDatabase> {
	const cloneEnabled = isTemplateCloneEnabled();
	if (path === ":memory:") {
		const database = cloneEnabled
			? Database.deserialize(new Uint8Array(getMigratedTemplateSnapshot().bytes))
			: new Database(":memory:");
		configureDomainPragmas(database, true);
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
	configureDomainPragmas(database, false);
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
