import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_OWNER_EPOCH, type LogRecord } from "@tanstack/ai-persistence";
import {
	harnessLogs,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { eq } from "drizzle-orm";
import { createDrizzleLogStore } from "./drizzle-log-store.ts";

async function withTempDb<T>(run: (db: TsukaimaDatabase) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-drizzle-log-store-"));
	let db: TsukaimaDatabase | undefined;
	try {
		db = await openDomainDatabase(join(dir, "domain.sqlite"));
		migrateDomainDatabase(db);
		return await run(db);
	} finally {
		db?.$client.close();
		await fs.rm(dir, { force: true, recursive: true });
	}
}

function makeImageMessage(value: string, mediaId: string, id?: string) {
	return {
		content: [
			{ content: `[image mediaId=${mediaId}]`, type: "text" },
			{ source: { mimeType: "image/png", type: "data", value }, type: "image" },
		],
		...(id === undefined ? {} : { id }),
		role: "user",
	};
}

describe("createDrizzleLogStore single-pass JSON serialization", () => {
	test("preserves toJSON, undefined pruning, key-order-independent offerInput dedup, and mutation isolation", async () => {
		await withTempDb(async (db) => {
			const store = createDrizzleLogStore(db, { now: () => 1_000 });
			const custom = {
				dropped: undefined,
				list: [1, undefined, 3],
				nested: { toJSON: () => ({ normalized: true }) },
				tag: "initial",
				type: "synthetic.record",
			};
			await store.append({
				epoch: NO_OWNER_EPOCH,
				logId: "log-1",
				records: [custom as unknown as LogRecord],
				seq: 1,
			});
			custom.tag = "mutated-after-append";

			const entries = await store.read({ logId: "log-1" });
			expect(entries).toHaveLength(1);
			expect(entries[0]?.record).toEqual({
				list: [1, null, 3],
				nested: { normalized: true },
				tag: "initial",
				type: "synthetic.record",
			} as unknown as LogRecord);

			const offeredPayload = {
				a: 1,
				dropped: undefined,
				nested: { toJSON: () => ({ x: 1, y: 2 }) },
				type: "synthetic.offer",
			};
			expect(
				await store.offerInput({
					harness: "chat",
					inputId: "in-1",
					logId: "log-1",
					record: offeredPayload as unknown as LogRecord,
				}),
			).toBe("offered");
			(offeredPayload as { type: string }).type = "mutated-offer";

			expect(
				await store.offerInput({
					harness: "chat",
					inputId: "in-1",
					logId: "log-1",
					record: {
						a: 1,
						nested: { x: 1, y: 2 },
						type: "synthetic.offer",
					} as unknown as LogRecord,
				}),
			).toBe("duplicate");

			expect(
				await store.offerInput({
					harness: "chat",
					inputId: "in-1",
					logId: "log-1",
					record: {
						nested: { y: 2, x: 1 },
						type: "synthetic.offer",
						a: 1,
					} as unknown as LogRecord,
				}),
			).toBe("duplicate");

			expect(
				await store.offerInput({
					harness: "chat",
					inputId: "in-1",
					logId: "log-1",
					record: {
						a: 2,
						nested: { x: 1, y: 2 },
						type: "synthetic.offer",
					} as unknown as LogRecord,
				}),
			).toBe("conflict");

			const pending = await store.listOfferedInputs({ logId: "log-1" });
			expect(pending).toHaveLength(1);
			expect(pending[0]?.record).toEqual({
				a: 1,
				nested: { x: 1, y: 2 },
				type: "synthetic.offer",
			} as unknown as LogRecord);
		});
	});

	test("throws on invalid threshold options, non-JSON values, and rolls back append atomically", async () => {
		await withTempDb(async (db) => {
			expect(() => createDrizzleLogStore(db, { stripSnapshotInlineMediaBytes: 0 })).toThrow(
				RangeError,
			);
			expect(() => createDrizzleLogStore(db, { stripSnapshotInlineMediaBytes: -128 })).toThrow(
				RangeError,
			);
			expect(() =>
				createDrizzleLogStore(db, { stripSnapshotInlineMediaBytes: Number.NaN }),
			).toThrow(RangeError);

			const store = createDrizzleLogStore(db, { now: () => 1_000 });
			const circular: Record<string, unknown> = { type: "synthetic.circular" };
			circular.self = circular;

			await expect(
				store.append({
					epoch: NO_OWNER_EPOCH,
					logId: "log-err",
					records: [
						{ type: "synthetic.ok" },
						{ count: 1n, type: "synthetic.bigint" } as unknown as LogRecord,
					],
					seq: 1,
				}),
			).rejects.toThrow();

			await expect(
				store.append({
					epoch: NO_OWNER_EPOCH,
					logId: "log-err",
					records: [circular as unknown as LogRecord],
					seq: 1,
				}),
			).rejects.toThrow();

			await expect(
				store.offerInput({
					harness: "chat",
					inputId: "bad-1",
					logId: "log-err",
					record: undefined as unknown as LogRecord,
				}),
			).rejects.toThrow();

			expect(await store.read({ logId: "log-err" })).toEqual([]);

			const owner = await store.acquireOwnership({
				harness: "chat",
				logId: "log-snap-err",
				ownerId: "host-1",
				ttlMs: 10_000,
			});
			expect(owner).not.toBeNull();
			await expect(
				store.putSnapshot({
					epoch: owner!.epoch,
					logId: "log-snap-err",
					seq: 0,
					state: undefined,
					version: "7",
				}),
			).rejects.toThrow();
			await expect(
				store.putSnapshot({
					epoch: owner!.epoch,
					logId: "log-snap-err",
					seq: 0,
					state: (() => "fn") as unknown,
					version: "7",
				}),
			).rejects.toThrow();
			await expect(
				store.putSnapshot({
					epoch: owner!.epoch,
					logId: "log-snap-err",
					seq: 0,
					state: circular,
					version: "7",
				}),
			).rejects.toThrow();
		});
	});
});

describe("createDrizzleLogStore snapshot inline media stripping", () => {
	test("strips settled 4-copy inline base64 media while preserving active unsettled turn media and live state", async () => {
		await withTempDb(async (db) => {
			const store = createDrizzleLogStore(db, {
				now: () => 2_000,
				stripSnapshotInlineMediaBytes: 512,
			});
			const owner = await store.acquireOwnership({
				harness: "chat",
				logId: "chat:media-1",
				ownerId: "host-1",
				ttlMs: 60_000,
			});
			expect(owner).not.toBeNull();

			const settledBase64 = "B".repeat(2048);
			const activeBase64 = "P".repeat(2048);
			const smallBase64 = "S".repeat(64);

			await store.append({
				epoch: owner!.epoch,
				logId: "chat:media-1",
				records: [
					{ message: makeImageMessage(settledBase64, "m_old"), type: "tsukaima.im.envelope" },
					{ message: makeImageMessage(activeBase64, "m_active"), type: "tsukaima.im.envelope" },
				],
				seq: 1,
			});

			const liveState = {
				reduced: { messages: [makeImageMessage(settledBase64, "m_old", "m_old")] },
				sessions: [
					[
						"chat:media-1",
						{
							inputs: [
								{
									input: { records: [{ message: makeImageMessage(settledBase64, "m_old") }] },
									inputId: "in-settled",
									status: "done",
								},
								{
									appliedAt: 2,
									input: { records: [{ message: makeImageMessage(activeBase64, "m_active") }] },
									inputId: "in-active",
									status: "applied",
								},
							],
							messages: [
								makeImageMessage(settledBase64, "m_old", "user-in-settled"),
								makeImageMessage(smallBase64, "m_small", "user-in-small"),
								makeImageMessage(activeBase64, "m_active", "user-in-active"),
							],
							modelStart: 0,
							transcript: [
								makeImageMessage(settledBase64, "m_old", "user-in-settled"),
								makeImageMessage(smallBase64, "m_small", "user-in-small"),
								makeImageMessage(activeBase64, "m_active", "user-in-active"),
							],
						},
					],
				],
			};

			await store.putSnapshot({
				epoch: owner!.epoch,
				logId: "chat:media-1",
				seq: 2,
				state: liveState,
				version: "7",
			});
			await store.truncate({
				beforeSeq: 3,
				epoch: owner!.epoch,
				logId: "chat:media-1",
			});

			expect(JSON.stringify(liveState)).toContain(settledBase64);
			expect(JSON.stringify(liveState)).toContain(activeBase64);

			const [row] = await db
				.select({ snapshotStateJson: harnessLogs.snapshotStateJson })
				.from(harnessLogs)
				.where(eq(harnessLogs.logId, "chat:media-1"));
			expect(row?.snapshotStateJson).toBeTruthy();
			expect(row?.snapshotStateJson).not.toContain(settledBase64);
			expect(row?.snapshotStateJson).toContain("[image mediaId=m_old]");
			expect(row?.snapshotStateJson).toContain(smallBase64);
			expect(row?.snapshotStateJson).toContain(activeBase64);

			const loaded = await store.getSnapshot({ logId: "chat:media-1" });
			expect(loaded?.seq).toBe(2);
			expect(JSON.stringify(loaded?.state)).toContain(activeBase64);
		});
	});

	test("allows opting out of snapshot media stripping via stripSnapshotInlineMediaBytes: false", async () => {
		await withTempDb(async (db) => {
			const store = createDrizzleLogStore(db, {
				now: () => 2_000,
				stripSnapshotInlineMediaBytes: false,
			});
			const owner = await store.acquireOwnership({
				harness: "chat",
				logId: "chat:media-optout",
				ownerId: "host-1",
				ttlMs: 60_000,
			});
			const bigBase64 = "C".repeat(20_000);
			await store.putSnapshot({
				epoch: owner!.epoch,
				logId: "chat:media-optout",
				seq: 0,
				state: {
					sessions: [
						[
							"chat:media-optout",
							{
								messages: [makeImageMessage(bigBase64, "m_keep", "user-settled")],
							},
						],
					],
				},
				version: "7",
			});
			const loaded = await store.getSnapshot({ logId: "chat:media-optout" });
			expect(JSON.stringify(loaded?.state)).toContain(bigBase64);
		});
	});
});
