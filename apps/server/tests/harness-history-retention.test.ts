import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	harnessLogEntries,
	harnessLogs,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { HarnessHistoryRetentionService } from "../src/services/harness-history-retention.ts";

const BIG_BASE64 = "A".repeat(4096);
const directories: string[] = [];
const logger = createLogger({ level: "error", target: "tsukaima::test" });

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

function snapshotJson(): string {
	return JSON.stringify({
		sessions: [
			[
				"chat:conv-1",
				{
					messages: [
						{
							content: [
								{ content: "kept text", type: "text" },
								{
									source: { mimeType: "image/png", type: "data", value: BIG_BASE64 },
									type: "image",
								},
							],
						},
					],
				},
			],
		],
	});
}

function entryJson(marker: string): string {
	return JSON.stringify({
		payload: {
			add: [
				{
					content: [
						{ content: marker, type: "text" },
						{
							source: { mimeType: "image/png", type: "data", value: BIG_BASE64 },
							type: "image",
						},
					],
				},
			],
		},
	});
}

async function setup() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-harness-retention-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	await database.insert(harnessLogs).values({
		firstSeq: 1,
		headSeq: 3,
		logId: "chat:conv-1",
		snapshotSeq: 2,
		snapshotStateJson: snapshotJson(),
		snapshotVersion: "7",
		updatedAt: 1,
	});
	await database.insert(harnessLogEntries).values([
		{ logId: "chat:conv-1", recordJson: entryJson("old-1"), seq: 1 },
		{ logId: "chat:conv-1", recordJson: entryJson("old-2"), seq: 2 },
		{ logId: "chat:conv-1", recordJson: entryJson("recent"), seq: 3 },
	]);
	return { database, directory };
}

describe("HarnessHistoryRetentionService", () => {
	test("compacts released logs with valid snapshots", async () => {
		const { database } = await setup();
		try {
			const service = new HarnessHistoryRetentionService({
				database: () => database,
				initialDelayMs: 0,
				intervalMs: 0,
				logger,
				minImageBytes: 512,
			});
			expect(service.enabled).toBe(false);
			const result = await service.runNow();
			expect(result?.entriesPruned).toBe(2);
			expect(result?.entriesUpdated).toBe(1);
			const rows = await database.select().from(harnessLogEntries);
			expect(rows.map((row) => row.seq)).toEqual([3]);
			expect(rows[0]?.recordJson).not.toContain(BIG_BASE64);
			const [log] = await database.select().from(harnessLogs);
			expect(log?.firstSeq).toBe(3);
		} finally {
			database.$client.close();
		}
	});

	test("skips logs with pending offers and does not overlap runs", async () => {
		const { database } = await setup();
		try {
			database.$client
				.query(
					`INSERT INTO harness_log_offers (log_id, input_id, consumed, offer_order, offered_at, record_json)
					 VALUES (?, ?, 0, 1, 1, '{}')`,
				)
				.run("chat:conv-1", "input-1");
			const service = new HarnessHistoryRetentionService({
				database: () => database,
				intervalMs: 0,
				logger,
				minImageBytes: 512,
			});
			const [first, second] = await Promise.all([service.runNow(), service.runNow()]);
			expect([first, second].filter((result) => result !== undefined)).toHaveLength(1);
			expect(first?.logsSkipped ?? second?.logsSkipped).toBe(1);
			const rows = await database.select().from(harnessLogEntries);
			expect(rows).toHaveLength(3);
		} finally {
			database.$client.close();
		}
	});

	test("start/stop schedule retention and wait for an in-flight run", async () => {
		const { database } = await setup();
		try {
			const service = new HarnessHistoryRetentionService({
				database: () => database,
				initialDelayMs: 0,
				intervalMs: 60_000,
				logger,
				minImageBytes: 512,
			});
			service.start();
			expect(service.running).toBe(true);
			await service.stop();
			expect(service.running).toBe(false);
			expect(service.lastResult?.entriesPruned).toBe(2);
		} finally {
			database.$client.close();
		}
	});
});

test("migrated domain schema keeps harness tables compactable", async () => {
	const { database } = await setup();
	try {
		const tables = database.$client
			.query(`SELECT name FROM sqlite_master WHERE type = 'table'`)
			.all() as Array<{ readonly name: string }>;
		expect(tables.map((table) => table.name)).toEqual(
			expect.arrayContaining(["harness_logs", "harness_log_entries", "harness_log_offers"]),
		);
	} finally {
		database.$client.close();
	}
});
