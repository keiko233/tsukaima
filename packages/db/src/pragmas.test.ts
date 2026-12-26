import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DB_CACHE_SIZE_KB,
	DEFAULT_DB_MMAP_SIZE_BYTES,
	DEFAULT_DB_TEMP_STORE,
	MAX_DB_CACHE_SIZE_KB,
	MAX_DB_MMAP_SIZE_BYTES,
	MIN_DB_CACHE_SIZE_KB,
	openDomainDatabase,
	resolveDomainPragmaConfig,
} from "./index.ts";

describe("resolveDomainPragmaConfig", () => {
	test("returns modest defaults when no env vars or overrides are set", () => {
		const config = resolveDomainPragmaConfig(undefined, {});
		expect(config).toEqual({
			cacheSizeKb: DEFAULT_DB_CACHE_SIZE_KB,
			mmapSizeBytes: DEFAULT_DB_MMAP_SIZE_BYTES,
			tempStore: DEFAULT_DB_TEMP_STORE,
		});
	});

	test("reads env overrides, clamps to [min, max] preventing 32-bit overflow, and ignores invalid values", () => {
		const legacyCompatible = resolveDomainPragmaConfig(undefined, {
			TSUKAIMA_DB_CACHE_SIZE_KB: "65536",
			TSUKAIMA_DB_MMAP_SIZE_BYTES: "134217728",
			TSUKAIMA_DB_TEMP_STORE: "memory",
		});
		expect(legacyCompatible).toEqual({
			cacheSizeKb: 65_536,
			mmapSizeBytes: 134_217_728,
			tempStore: "MEMORY",
		});

		const clampedLow = resolveDomainPragmaConfig(undefined, {
			TSUKAIMA_DB_CACHE_SIZE_KB: "128",
			TSUKAIMA_DB_MMAP_SIZE_BYTES: "0",
			TSUKAIMA_DB_TEMP_STORE: "FILE",
		});
		expect(clampedLow).toEqual({
			cacheSizeKb: MIN_DB_CACHE_SIZE_KB,
			mmapSizeBytes: 0,
			tempStore: "FILE",
		});

		const clampedHigh = resolveDomainPragmaConfig(undefined, {
			TSUKAIMA_DB_CACHE_SIZE_KB: "9007199254740991",
			TSUKAIMA_DB_MMAP_SIZE_BYTES: "9007199254740991",
			TSUKAIMA_DB_TEMP_STORE: "DEFAULT",
		});
		expect(clampedHigh).toEqual({
			cacheSizeKb: MAX_DB_CACHE_SIZE_KB,
			mmapSizeBytes: MAX_DB_MMAP_SIZE_BYTES,
			tempStore: "DEFAULT",
		});

		const invalid = resolveDomainPragmaConfig(undefined, {
			TSUKAIMA_DB_CACHE_SIZE_KB: "-500",
			TSUKAIMA_DB_MMAP_SIZE_BYTES: "abc",
			TSUKAIMA_DB_TEMP_STORE: "INVALID",
		});
		expect(invalid).toEqual({
			cacheSizeKb: DEFAULT_DB_CACHE_SIZE_KB,
			mmapSizeBytes: DEFAULT_DB_MMAP_SIZE_BYTES,
			tempStore: DEFAULT_DB_TEMP_STORE,
		});
	});

	test("explicit programmatic overrides take precedence and fall back cleanly on negative values", () => {
		const config = resolveDomainPragmaConfig(
			{ cacheSizeKb: 8_192, mmapSizeBytes: 0, tempStore: "FILE" },
			{
				TSUKAIMA_DB_CACHE_SIZE_KB: "65536",
				TSUKAIMA_DB_MMAP_SIZE_BYTES: "134217728",
				TSUKAIMA_DB_TEMP_STORE: "MEMORY",
			},
		);
		expect(config).toEqual({
			cacheSizeKb: 8_192,
			mmapSizeBytes: 0,
			tempStore: "FILE",
		});

		const negativeOverride = resolveDomainPragmaConfig(
			{ cacheSizeKb: -65_536, mmapSizeBytes: -1 },
			{
				TSUKAIMA_DB_CACHE_SIZE_KB: "32768",
				TSUKAIMA_DB_MMAP_SIZE_BYTES: "67108864",
			},
		);
		expect(negativeOverride.cacheSizeKb).toBe(32_768);
		expect(negativeOverride.mmapSizeBytes).toBe(67_108_864);
	});
});

describe("openDomainDatabase PRAGMA application", () => {
	test("applies configured cache_size, temp_store, and mmap_size (including max bounds) to file databases", async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-db-pragmas-"));
		let db: Awaited<ReturnType<typeof openDomainDatabase>> | undefined;
		try {
			db = await openDomainDatabase(join(dir, "domain.sqlite"), {
				pragmas: {
					cacheSizeKb: 9_000_000_000,
					mmapSizeBytes: 16_777_216,
					tempStore: "FILE",
				},
			});
			const cacheRow = db.$client.query("PRAGMA cache_size").get() as { cache_size: number };
			const tempStoreRow = db.$client.query("PRAGMA temp_store").get() as { temp_store: number };
			const mmapRow = db.$client.query("PRAGMA mmap_size").get() as { mmap_size: number };
			expect(cacheRow.cache_size).toBe(-MAX_DB_CACHE_SIZE_KB);
			expect(tempStoreRow.temp_store).toBe(1);
			expect(mmapRow.mmap_size).toBe(16_777_216);
		} finally {
			db?.$client.close();
			await fs.rm(dir, { force: true, recursive: true });
		}
	});

	test("applies cache_size and temp_store on :memory: databases with and without template cloning", async () => {
		const previousClone = process.env.TSUKAIMA_DB_TEMPLATE_CLONE;
		try {
			for (const cloneFlag of ["1", "0"]) {
				process.env.TSUKAIMA_DB_TEMPLATE_CLONE = cloneFlag;
				const db = await openDomainDatabase(":memory:", {
					pragmas: { cacheSizeKb: 4_096, mmapSizeBytes: 33_554_432, tempStore: "MEMORY" },
				});
				try {
					const cacheRow = db.$client.query("PRAGMA cache_size").get() as { cache_size: number };
					const tempStoreRow = db.$client.query("PRAGMA temp_store").get() as {
						temp_store: number;
					};
					const mmapRow = db.$client.query("PRAGMA mmap_size").get();
					expect(cacheRow.cache_size).toBe(-4_096);
					expect(tempStoreRow.temp_store).toBe(2);
					expect(mmapRow).toBeNull();
				} finally {
					db.$client.close();
				}
			}
		} finally {
			if (previousClone === undefined) {
				delete process.env.TSUKAIMA_DB_TEMPLATE_CLONE;
			} else {
				process.env.TSUKAIMA_DB_TEMPLATE_CLONE = previousClone;
			}
		}
	});
});
