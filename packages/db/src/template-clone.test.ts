import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrateDomainDatabase, openDomainDatabase, users } from "./index.ts";
import * as schema from "./schema.ts";

const CLONE_LIMIT_MS = 40;

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

describe("domain database template snapshot cloning", () => {
	test("clones fresh file databases in WAL mode without mutating shared snapshot state", async () => {
		const dirA = await fs.mkdtemp(join(tmpdir(), "tsukaima-db-clone-a-"));
		const dirB = await fs.mkdtemp(join(tmpdir(), "tsukaima-db-clone-b-"));
		directories.push(dirA, dirB);

		const dbA = await openDomainDatabase(join(dirA, "domain.sqlite"));
		try {
			migrateDomainDatabase(dbA);
			const mode = dbA.$client.query("PRAGMA journal_mode").get() as { journal_mode: string };
			expect(mode.journal_mode.toLowerCase()).toBe("wal");
			await dbA.insert(users).values({ displayName: "Alpha", id: "u-alpha", kind: "human" });
		} finally {
			dbA.$client.close();
		}

		// Running every migration is slow on each attempt, while a busy machine only slows some
		// clones, so the fastest of a few clones tells the two apart.
		let fastestCloneMs = Number.POSITIVE_INFINITY;
		for (let attempt = 0; attempt < 5 && fastestCloneMs >= CLONE_LIMIT_MS; attempt += 1) {
			const startedAt = performance.now();
			const clone = await openDomainDatabase(join(dirB, `clone-${attempt}.sqlite`));
			try {
				migrateDomainDatabase(clone);
				fastestCloneMs = Math.min(fastestCloneMs, performance.now() - startedAt);
			} finally {
				clone.$client.close();
			}
		}
		expect(fastestCloneMs).toBeLessThan(CLONE_LIMIT_MS);

		const dbB = await openDomainDatabase(join(dirB, "domain.sqlite"));
		try {
			migrateDomainDatabase(dbB);
			const rows = await dbB.select().from(users);
			expect(rows).toEqual([]);
			const integrity = dbB.$client.query("PRAGMA integrity_check").get() as {
				integrity_check: string;
			};
			expect(integrity.integrity_check).toBe("ok");
		} finally {
			dbB.$client.close();
		}
	});

	test("isolates :memory: clones and still migrates pre-existing unmigrated SQLite files", async () => {
		const memA = await openDomainDatabase(":memory:");
		const memB = await openDomainDatabase(":memory:");
		try {
			migrateDomainDatabase(memA);
			migrateDomainDatabase(memB);
			await memA.insert(users).values({ displayName: "MemOnly", id: "u-mem", kind: "human" });
			expect(await memB.select().from(users)).toEqual([]);
		} finally {
			memA.$client.close();
			memB.$client.close();
		}

		const legacyDir = await fs.mkdtemp(join(tmpdir(), "tsukaima-db-existing-"));
		directories.push(legacyDir);
		const existingPath = join(legacyDir, "existing.sqlite");
		const raw = new Database(existingPath, { create: true });
		raw.close();

		const reopened = await openDomainDatabase(existingPath);
		try {
			migrateDomainDatabase(reopened);
			const count = reopened.$client
				.query('SELECT COUNT(*) AS count FROM "__drizzle_migrations"')
				.get() as { count: number };
			expect(count.count).toBeGreaterThanOrEqual(35);
		} finally {
			reopened.$client.close();
		}

		const directRaw = new Database(":memory:");
		try {
			const directDrizzle = drizzle(directRaw, { schema });
			migrateDomainDatabase(directDrizzle);
			expect(await directDrizzle.select().from(users)).toEqual([]);
		} finally {
			directRaw.close();
		}
	});
});
