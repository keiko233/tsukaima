import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import {
	LogConflictError,
	LogTruncatedError,
	NO_OWNER_EPOCH,
	OwnershipLostError,
	type LogRecord,
} from "@tanstack/ai-persistence";
import { createHarnessHost, defineHarness, logIdOf } from "@tanstack/ai-harness";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import { z } from "zod";
import { TSUKAIMA_CHAT_HARNESS_NAME, filterToolsForSurface } from "../harness/index.ts";
import {
	createDrizzleHarnessPersistence,
	createDrizzleLogStore,
	createDrizzleMetadataStore,
	createDrizzleSessionIndexStore,
} from "./index.ts";

const LIVE_MS = 10_000;
const SHORT_MS = 300;
const waitPastShort = () => new Promise((resolve) => setTimeout(resolve, SHORT_MS + 150));

const directories: string[] = [];
const openDatabases: TsukaimaDatabase[] = [];

afterEach(async () => {
	for (const database of openDatabases.splice(0)) database.$client.close();
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

/** A real migrated SQLite file, so foreign keys, cascade deletes, and WAL are in effect. */
async function openFixture(): Promise<{
	database: TsukaimaDatabase;
	directory: string;
	path: string;
}> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-harness-"));
	directories.push(directory);
	const path = join(directory, "domain.sqlite");
	const database = await openDomainDatabase(path);
	openDatabases.push(database);
	migrateDomainDatabase(database);
	return { database, directory, path };
}

/** A second connection to the same file: a twin store, as a second process would see it. */
async function openTwin(path: string): Promise<TsukaimaDatabase> {
	const database = await openDomainDatabase(path);
	openDatabases.push(database);
	return database;
}

const typesOf = async (store: ReturnType<typeof createDrizzleLogStore>, logId: string) =>
	(await store.read({ logId })).map((entry) => [entry.seq, entry.record.type]);

const recordsOf = (count: number) =>
	Array.from({ length: count }, (_, index) => ({ type: `r${index + 1}` }));

/** The `delta` of a `TEXT_MESSAGE_CONTENT` event record, else `undefined`. */
function loggedEventTextDelta(record: LogRecord): string | undefined {
	if (record.type !== "harness.event") return undefined;
	const event = record.event as { delta?: unknown; type?: unknown } | undefined;
	return event?.type === "TEXT_MESSAGE_CONTENT" && typeof event.delta === "string"
		? event.delta
		: undefined;
}

describe("DrizzleLogStore", () => {
	test("writes batches at consecutive positions and reads them in order", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.append({
			logId: "log-1",
			seq: 1,
			epoch: NO_OWNER_EPOCH,
			records: [
				{ type: "a", n: 1 },
				{ type: "b", n: 2 },
			],
		});
		await store.append({
			logId: "log-1",
			seq: 3,
			epoch: NO_OWNER_EPOCH,
			records: [{ nested: { deep: [1] }, type: "c" }],
		});
		expect(await store.read({ logId: "log-1" })).toEqual([
			{ record: { n: 1, type: "a" }, seq: 1 },
			{ record: { n: 2, type: "b" }, seq: 2 },
			{ record: { nested: { deep: [1] }, type: "c" }, seq: 3 },
		]);
	});

	test("rejects a taken position or a gap with LogConflictError and writes nothing", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.append({ logId: "log-1", seq: 1, epoch: 0, records: [{ type: "first" }] });
		await expect(
			store.append({ logId: "log-1", seq: 1, epoch: 0, records: [{ type: "late" }] }),
		).rejects.toBeInstanceOf(LogConflictError);
		await expect(
			store.append({ logId: "log-1", seq: 3, epoch: 0, records: [{ type: "gap" }] }),
		).rejects.toMatchObject({ logId: "log-1", name: "LogConflictError", seq: 3 });
		expect(await typesOf(store, "log-1")).toEqual([[1, "first"]]);
	});

	test("lets one of two concurrent appends at one position win", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const results = await Promise.allSettled([
			store.append({ logId: "log-1", seq: 1, epoch: 0, records: [{ type: "left" }] }),
			store.append({
				logId: "log-1",
				seq: 1,
				epoch: 0,
				records: [{ type: "right-1" }, { type: "right-2" }],
			}),
		]);
		const won = results.filter((result) => result.status === "fulfilled");
		const lost = results.filter((result) => result.status === "rejected");
		expect(won).toHaveLength(1);
		expect(lost).toHaveLength(1);
		if (lost[0]?.status === "rejected") {
			expect(lost[0].reason).toBeInstanceOf(LogConflictError);
		}
		const winner = results[0]?.status === "fulfilled" ? "left" : "right";
		expect(await typesOf(store, "log-1")).toEqual(
			winner === "left"
				? [[1, "left"]]
				: [
						[1, "right-1"],
						[2, "right-2"],
					],
		);
	});

	test("writes nothing for an empty batch and reads after a position with a limit", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.append({ logId: "log-1", seq: 1, epoch: 0, records: [] });
		expect(await store.read({ logId: "log-1" })).toEqual([]);
		await store.append({
			logId: "log-1",
			seq: 1,
			epoch: 0,
			records: recordsOf(4),
		});
		expect((await store.read({ logId: "log-1", after: 1, limit: 2 })).map((e) => e.seq)).toEqual([
			2, 3,
		]);
		expect((await store.read({ logId: "log-1", after: 3 })).map((e) => e.seq)).toEqual([4]);
		expect(await store.read({ logId: "log-1", after: 4 })).toEqual([]);
		expect(await store.read({ logId: "log-1", limit: 0 })).toEqual([]);
		expect(await store.read({ logId: "unknown" })).toEqual([]);
	});

	test("does not share record objects with the caller", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const written = { list: [1], type: "shared" };
		await store.append({ logId: "log-1", seq: 1, epoch: 0, records: [written] });
		written.list.push(2);
		const [first] = await store.read({ logId: "log-1" });
		if (first === undefined) throw new Error("expected the first log entry");
		first.record.type = "changed";
		expect(await store.read({ logId: "log-1" })).toEqual([
			{ record: { list: [1], type: "shared" }, seq: 1 },
		]);
	});

	test("refuses an epoch other than NO_OWNER_EPOCH on a log that no host acquired", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await expect(
			store.append({ logId: "log-1", seq: 1, epoch: 1, records: [{ type: "fenced" }] }),
		).rejects.toMatchObject({ epoch: 1, logId: "log-1", name: "OwnershipLostError" });
		expect(await store.read({ logId: "log-1" })).toEqual([]);
	});
});

const claimOf = (logId: string, ownerId: string, ttlMs = LIVE_MS) => ({
	logId,
	harness: "h",
	ownerId,
	ttlMs,
});

const offerOf = (logId: string, inputId: string, text = "hi", harness = "h") => ({
	harness,
	inputId,
	logId,
	record: { text, type: "input" },
});

const pendingIds = async (store: ReturnType<typeof createDrizzleLogStore>, logId: string) =>
	(await store.listOfferedInputs({ logId })).map((offer) => offer.inputId);

const seqsAfter = async (
	store: ReturnType<typeof createDrizzleLogStore>,
	logId: string,
	after: number,
) => (await store.read({ logId, after })).map((entry) => entry.seq);

const entryOf = (
	threadId: string,
	updatedAt: number,
	extra: Partial<Parameters<ReturnType<typeof createDrizzleSessionIndexStore>["upsert"]>[0]> = {},
) => ({ createdAt: 1, members: [], threadId, updatedAt, ...extra });

function echoHarness(fake: ReturnType<typeof fakeText>) {
	const echoTool = toolDefinition({
		description: "Echo a synthetic note",
		inputSchema: z.object({ text: z.string() }),
		name: "echo_note",
	}).server(async ({ text }) => ({ echoed: text }));
	return defineHarness({
		adapter: fake,
		name: TSUKAIMA_CHAT_HARNESS_NAME,
		systemPrompts: ["Synthetic test persona."],
		tools: filterToolsForSurface([{ name: "echo_note", surface: "chat", tool: echoTool }], "chat"),
	});
}

describe("DrizzleLogStore ownership", () => {
	test("gives the first acquire epoch 1, refuses a second owner, and extends the same owner", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		expect(await store.acquireOwnership(claimOf("log-1", "a"))).toEqual({ epoch: 1 });
		expect(await store.acquireOwnership(claimOf("log-1", "a"))).toEqual({ epoch: 1 });
		expect(await store.acquireOwnership(claimOf("log-1", "b"))).toBeNull();
	});

	test("hands a log to a new owner after expiry with a higher epoch and fences the old one", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.acquireOwnership(claimOf("log-1", "a", SHORT_MS));
		await waitPastShort();
		expect(await store.acquireOwnership(claimOf("log-1", "b"))).toEqual({
			epoch: 2,
			expired: true,
		});
		await expect(
			store.append({ logId: "log-1", seq: 1, epoch: 1, records: [{ type: "old" }] }),
		).rejects.toBeInstanceOf(OwnershipLostError);
		await store.append({ logId: "log-1", seq: 1, epoch: 2, records: [{ type: "new" }] });
		expect(await typesOf(store, "log-1")).toEqual([[1, "new"]]);
	});

	test("refuses NO_OWNER_EPOCH and a released epoch once a log was acquired", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.acquireOwnership(claimOf("log-1", "a"));
		await store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1 });
		await expect(
			store.append({ logId: "log-1", seq: 1, epoch: 0, records: [{ type: "unowned" }] }),
		).rejects.toBeInstanceOf(OwnershipLostError);
		await expect(
			store.append({ logId: "log-1", seq: 1, epoch: 1, records: [{ type: "released" }] }),
		).rejects.toBeInstanceOf(OwnershipLostError);
		expect(await store.read({ logId: "log-1" })).toEqual([]);
	});

	test("renews only with the current epoch and owner, also after an expiry nobody took", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.acquireOwnership(claimOf("log-1", "a", SHORT_MS));
		await waitPastShort();
		expect(
			await store.renewOwnership({ logId: "log-1", ownerId: "a", epoch: 1, ttlMs: LIVE_MS }),
		).toBe(true);
		expect(await store.acquireOwnership(claimOf("log-1", "b"))).toBeNull();
		expect(
			await store.renewOwnership({ logId: "log-1", ownerId: "b", epoch: 1, ttlMs: LIVE_MS }),
		).toBe(false);
		expect(
			await store.renewOwnership({ logId: "log-1", ownerId: "a", epoch: 2, ttlMs: LIVE_MS }),
		).toBe(false);
	});

	test("releases with the next epoch for anyone, and ignores a stale release", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.acquireOwnership(claimOf("log-1", "a"));
		await store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1 });
		expect(
			await store.renewOwnership({ logId: "log-1", ownerId: "a", epoch: 1, ttlMs: LIVE_MS }),
		).toBe(false);
		expect(await store.acquireOwnership(claimOf("log-1", "b"))).toEqual({ epoch: 2 });
		await store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1 });
		await store.releaseOwnership({ logId: "log-1", ownerId: "b", epoch: 2 });
		await store.releaseOwnership({ logId: "log-1", ownerId: "b", epoch: 2 });
		expect(await store.acquireOwnership(claimOf("log-1", "c"))).toEqual({ epoch: 3 });
	});

	test("rejects a ttlMs that is not positive, or a negative wakeInMs", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await expect(store.acquireOwnership(claimOf("log-1", "a", 0))).rejects.toBeInstanceOf(
			RangeError,
		);
		expect(await store.acquireOwnership(claimOf("log-1", "a"))).toEqual({ epoch: 1 });
		await expect(
			store.renewOwnership({ logId: "log-1", ownerId: "a", epoch: 1, ttlMs: -1 }),
		).rejects.toBeInstanceOf(RangeError);
		await expect(
			store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1, wakeInMs: -1 }),
		).rejects.toBeInstanceOf(RangeError);
		await expect(store.markHostAlive({ hostId: "host-1", ttlMs: 0 })).rejects.toBeInstanceOf(
			RangeError,
		);
		expect(await store.acquireOwnership(claimOf("log-1", "b"))).toBeNull();
	});

	test("lists orphans by due time and keeps strict reason priority on one log", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const harness = "tsukaima/chat";
		// Due first: a pending offer with no owner, and a released log whose wake is due.
		await store.offerInput({ logId: "offered", harness, inputId: "i1", record: { type: "in" } });
		await store.acquireOwnership({ ...claimOf("wake", "a"), harness });
		await store.releaseOwnership({ logId: "wake", ownerId: "a", epoch: 1, wakeInMs: 0 });
		// Due later: its ownership expires after `SHORT_MS`.
		await store.acquireOwnership({ ...claimOf("expired", "a", SHORT_MS), harness });
		await waitPastShort();
		const listed = await store.listLogsWithoutOwner({ harnesses: [harness], limit: 10 });
		expect(listed.map((orphan) => orphan.logId).toSorted()).toEqual(["expired", "offered", "wake"]);
		// The expired log is due last, because it only became due when its TTL lapsed.
		expect(listed.at(-1)).toEqual({ harness, logId: "expired", reason: "expired" });
		expect(
			listed
				.filter((orphan) => orphan.logId !== "expired")
				.map((orphan) => orphan.reason)
				.toSorted(),
		).toEqual(["offered", "wake"]);
		expect(await store.listLogsWithoutOwner({ limit: 0 })).toEqual([]);
		// A log that is both expired and has a pending offer is listed once, as `expired`.
		const both = "both";
		await store.acquireOwnership({ ...claimOf(both, "a", SHORT_MS), harness });
		await store.offerInput({ logId: both, harness, inputId: "i2", record: { type: "in" } });
		await waitPastShort();
		expect(
			(await store.listLogsWithoutOwner({ harnesses: [harness], limit: 10 })).find(
				(orphan) => orphan.logId === both,
			),
		).toEqual({ harness, logId: both, reason: "expired" });
	});

	test("filters orphans by harness and keeps a pinned log away from other live affinities", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.markHostAlive({ hostId: "host-1", ttlMs: LIVE_MS });
		await store.acquireOwnership({ ...claimOf("log-1", "a"), harness: "h" });
		await store.pinToWorkers({ logId: "log-1", epoch: 1, affinity: "host-1" });
		await store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1, wakeInMs: 0 });
		expect(await store.listLogsWithoutOwner({ harnesses: ["other"], limit: 10 })).toEqual([]);
		expect(
			await store.listLogsWithoutOwner({ affinity: "host-2", harnesses: ["h"], limit: 10 }),
		).toEqual([]);
		expect(
			await store.listLogsWithoutOwner({ affinity: "host-1", harnesses: ["h"], limit: 10 }),
		).toEqual([{ harness: "h", logId: "log-1", reason: "wake" }]);
		expect(
			await store.acquireOwnership({ ...claimOf("log-1", "b"), affinity: "host-2" }),
		).toBeNull();
		expect(await store.acquireOwnership({ ...claimOf("log-1", "b"), affinity: "host-1" })).toEqual({
			epoch: 2,
		});
	});

	test("lets other hosts take a pinned log once its heartbeat expired, and fences pinToWorkers", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.markHostAlive({ hostId: "host-1", ttlMs: SHORT_MS });
		await store.acquireOwnership({ ...claimOf("log-1", "a"), affinity: "host-1" });
		await store.pinToWorkers({ logId: "log-1", epoch: 1, affinity: "host-1" });
		await store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1 });
		await waitPastShort();
		expect(await store.acquireOwnership({ ...claimOf("log-1", "b"), affinity: "host-2" })).toEqual({
			epoch: 2,
		});
		await store.releaseOwnership({ logId: "log-1", ownerId: "b", epoch: 2 });
		await expect(
			store.pinToWorkers({ logId: "log-1", epoch: 2, affinity: "host-1" }),
		).rejects.toBeInstanceOf(OwnershipLostError);
		await expect(
			store.pinToWorkers({ logId: "unowned", epoch: 0, affinity: "host-1" }),
		).rejects.toBeInstanceOf(OwnershipLostError);
	});
});

describe("DrizzleLogStore input lane", () => {
	test("offers once, reports duplicate or conflict for a known id, and lists in offer order", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		expect(await store.offerInput(offerOf("log-1", "i2", "first"))).toBe("offered");
		expect(await store.offerInput(offerOf("log-1", "i3", "second"))).toBe("offered");
		expect(await store.offerInput(offerOf("log-1", "i1", "third"))).toBe("offered");
		expect(await store.offerInput(offerOf("log-1", "i2", "first"))).toBe("duplicate");
		expect(await store.offerInput(offerOf("log-1", "i2", "changed"))).toBe("conflict");
		expect(await pendingIds(store, "log-1")).toEqual(["i2", "i3", "i1"]);
		const [first] = await store.listOfferedInputs({ logId: "log-1" });
		expect(first).toMatchObject({ inputId: "i2", record: { text: "first", type: "input" } });
		expect(typeof first?.offeredAt).toBe("number");
	});

	test("keeps offers apart per log and rejects an offer that cannot become JSON", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		expect(await store.offerInput(offerOf("log-1", "i1"))).toBe("offered");
		expect(await store.offerInput(offerOf("log-2", "i1"))).toBe("offered");
		await expect(
			store.offerInput({
				harness: "h",
				inputId: "bad",
				logId: "log-1",
				record: { count: BigInt(1), type: "input" } as unknown as { type: string },
			}),
		).rejects.toThrow();
		expect(await pendingIds(store, "log-1")).toEqual(["i1"]);
	});

	test("consumes offers in the same write as the records, and only pending ones", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.offerInput(offerOf("log-1", "i1", "one"));
		await store.offerInput(offerOf("log-1", "i2", "two"));
		await store.append({
			logId: "log-1",
			seq: 1,
			epoch: 0,
			records: [{ text: "one", type: "input" }],
			consumes: ["i1"],
		});
		expect(await pendingIds(store, "log-1")).toEqual(["i2"]);
		expect(await store.offerInput(offerOf("log-1", "i1", "one"))).toBe("duplicate");
		await expect(
			store.append({
				logId: "log-1",
				seq: 2,
				epoch: 0,
				records: [{ text: "again", type: "input" }],
				consumes: ["i1"],
			}),
		).rejects.toBeInstanceOf(TypeError);
		expect(await store.read({ logId: "log-1", after: 1 })).toEqual([]);
		// A consumed-or-missing id leaves the records unwritten, and a bad position is reported first.
		await expect(
			store.append({
				logId: "log-1",
				seq: 9,
				epoch: 0,
				records: [{ text: "x", type: "input" }],
				consumes: ["missing"],
			}),
		).rejects.toBeInstanceOf(LogConflictError);
		await expect(
			store.append({
				logId: "log-1",
				seq: 2,
				epoch: 0,
				records: [{ text: "x", type: "input" }],
				consumes: ["i2", "missing"],
			}),
		).rejects.toBeInstanceOf(TypeError);
		expect(await store.read({ logId: "log-1", after: 1 })).toEqual([]);
		expect(await pendingIds(store, "log-1")).toEqual(["i2"]);
	});

	test("writes nothing when a consuming batch cannot become JSON", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.offerInput(offerOf("log-1", "i1"));
		await expect(
			store.append({
				logId: "log-1",
				seq: 1,
				epoch: 0,
				records: [{ count: BigInt(1), type: "input" } as unknown as { type: string }],
				consumes: ["i1"],
			}),
		).rejects.toThrow();
		expect(await store.read({ logId: "log-1" })).toEqual([]);
		expect(await pendingIds(store, "log-1")).toEqual(["i1"]);
		await store.append({
			logId: "log-1",
			seq: 1,
			epoch: 0,
			records: [{ count: "1", type: "input" }],
			consumes: ["i1"],
		});
		expect(await pendingIds(store, "log-1")).toEqual([]);
	});

	test("lists a log with pending offers and no live owner as orphaned", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const harness = "tsukaima/chat";
		const orphans = async () => store.listLogsWithoutOwner({ harnesses: [harness], limit: 10 });
		await store.offerInput(offerOf("log-1", "i1", "hi", harness));
		expect(await orphans()).toEqual([{ harness, logId: "log-1", reason: "offered" }]);
		await store.acquireOwnership({ logId: "log-1", harness, ownerId: "a", ttlMs: LIVE_MS });
		expect(await orphans()).toEqual([]);
		await store.releaseOwnership({ logId: "log-1", ownerId: "a", epoch: 1, wakeInMs: 0 });
		expect(await orphans()).toEqual([{ harness, logId: "log-1", reason: "offered" }]);
	});

	test("keeps the harness of the owner, else of the first offer", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		await store.offerInput(offerOf("offered", "i1", "hi", "first"));
		await store.offerInput(offerOf("offered", "i2", "hi", "other"));
		expect(await store.listLogsWithoutOwner({ harnesses: ["first"], limit: 10 })).toEqual([
			{ harness: "first", logId: "offered", reason: "offered" },
		]);
		expect(await store.listLogsWithoutOwner({ harnesses: ["other"], limit: 10 })).toEqual([]);
		await store.acquireOwnership({
			logId: "owned",
			harness: "first",
			ownerId: "a",
			ttlMs: LIVE_MS,
		});
		await store.releaseOwnership({ logId: "owned", ownerId: "a", epoch: 1 });
		await store.offerInput(offerOf("owned", "i1", "hi", "other"));
		expect(await store.listLogsWithoutOwner({ harnesses: ["other"], limit: 10 })).toEqual([]);
		expect(
			(await store.listLogsWithoutOwner({ harnesses: ["first"], limit: 10 })).map(
				(orphan) => orphan.logId,
			),
		).toContain("owned");
	});
});

describe("DrizzleLogStore snapshots, truncation, and deletion", () => {
	const EPOCH = 1;

	/** An owned log with `count` records. */
	const logWith = async (store: ReturnType<typeof createDrizzleLogStore>, count: number) => {
		const logId = crypto.randomUUID();
		await store.acquireOwnership({ logId, harness: "h", ownerId: "a", ttlMs: LIVE_MS });
		await store.append({ logId, seq: 1, epoch: EPOCH, records: recordsOf(count) });
		return logId;
	};
	const snapshotAt = (logId: string, seq: number, version = "v1") => ({
		epoch: EPOCH,
		logId,
		seq,
		state: { list: [seq], nested: { upTo: seq } },
		version,
	});

	test("stores the latest snapshot as a copy", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const logId = await logWith(store, 2);
		expect(await store.getSnapshot({ logId })).toBeNull();
		await store.putSnapshot(snapshotAt(logId, 1));
		const latest = snapshotAt(logId, 2);
		await store.putSnapshot(latest);
		latest.state.list.push(99);
		const read = await store.getSnapshot({ logId });
		if (read === null) throw new Error("expected a snapshot");
		(read.state as { list: number[] }).list.push(7);
		expect(await store.getSnapshot({ logId })).toEqual({
			seq: 2,
			state: { list: [2], nested: { upTo: 2 } },
			version: "v1",
		});
	});

	test("fences putSnapshot and truncate, also on a log that no host acquired", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const logId = crypto.randomUUID();
		await store.append({ logId, seq: 1, epoch: 0, records: recordsOf(2) });
		await expect(store.putSnapshot(snapshotAt(logId, 1, "v1"))).rejects.toBeInstanceOf(
			OwnershipLostError,
		);
		await expect(store.truncate({ logId, epoch: 0, beforeSeq: 1 })).rejects.toBeInstanceOf(
			OwnershipLostError,
		);
		expect(await store.getSnapshot({ logId })).toBeNull();
		await store.acquireOwnership({ logId, harness: "h", ownerId: "a", ttlMs: LIVE_MS });
		await store.releaseOwnership({ logId, ownerId: "a", epoch: 1 });
		await store.acquireOwnership({ logId, harness: "h", ownerId: "b", ttlMs: LIVE_MS });
		await store.putSnapshot({ ...snapshotAt(logId, 1), epoch: 2 });
		await expect(store.putSnapshot(snapshotAt(logId, 2))).rejects.toBeInstanceOf(
			OwnershipLostError,
		);
		await expect(store.truncate({ logId, epoch: 1, beforeSeq: 2 })).rejects.toBeInstanceOf(
			OwnershipLostError,
		);
		expect(await store.getSnapshot({ logId })).toMatchObject({ seq: 1 });
		expect(await seqsAfter(store, logId, 0)).toEqual([1, 2]);
	});

	test("refuses a snapshot past the head or before the truncation point", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const logId = await logWith(store, 2);
		await expect(store.putSnapshot(snapshotAt(logId, 3))).rejects.toBeInstanceOf(RangeError);
		await expect(store.putSnapshot(snapshotAt(logId, 5))).rejects.toBeInstanceOf(RangeError);
		expect(await store.getSnapshot({ logId })).toBeNull();
	});

	test("refuses to truncate past the snapshot or without one", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const withSnapshot = await logWith(store, 4);
		await store.putSnapshot(snapshotAt(withSnapshot, 3));
		const bare = await logWith(store, 2);
		await expect(
			store.truncate({ logId: withSnapshot, epoch: EPOCH, beforeSeq: 5 }),
		).rejects.toBeInstanceOf(RangeError);
		await expect(
			store.truncate({ logId: bare, epoch: EPOCH, beforeSeq: 2 }),
		).rejects.toBeInstanceOf(RangeError);
		expect(await seqsAfter(store, withSnapshot, 0)).toEqual([1, 2, 3, 4]);
		expect(await seqsAfter(store, bare, 0)).toEqual([1, 2]);
	});

	test("truncates before a snapshot, keeps counting positions, and signals a truncated read", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const logId = await logWith(store, 4);
		await store.putSnapshot(snapshotAt(logId, 3));
		await store.truncate({ logId, epoch: EPOCH, beforeSeq: 4 });
		expect(await store.read({ logId, after: 3 })).toEqual([{ record: { type: "r4" }, seq: 4 }]);
		await store.append({ logId, seq: 5, epoch: EPOCH, records: [{ type: "r5" }] });
		expect(await seqsAfter(store, logId, 3)).toEqual([4, 5]);
		const read = store.read({ logId, after: 0 });
		await expect(read).rejects.toBeInstanceOf(LogTruncatedError);
		await expect(read).rejects.toMatchObject({ firstSeq: 4, logId });
		await expect(store.read({ logId, after: 2 })).rejects.toBeInstanceOf(LogTruncatedError);
		// A snapshot at exactly `firstSeq - 1` is the lowest allowed position.
		await expect(store.putSnapshot(snapshotAt(logId, 2))).rejects.toBeInstanceOf(RangeError);
		await store.putSnapshot(snapshotAt(logId, 3, "v2"));
		expect(await store.getSnapshot({ logId })).toMatchObject({ seq: 3, version: "v2" });
		// The host truncates right after its snapshot; with nothing to drop that is a no-op.
		await store.truncate({ logId, epoch: EPOCH, beforeSeq: 4 });
		expect(await seqsAfter(store, logId, 3)).toEqual([4, 5]);
	});

	test("recovers a truncated log from its snapshot and the records after it", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const logId = await logWith(store, 6);
		await store.putSnapshot({ ...snapshotAt(logId, 4), state: { upto: 4 } });
		await store.truncate({ logId, epoch: EPOCH, beforeSeq: 5 });
		let resumedAfter = 0;
		try {
			await store.read({ logId, after: 0 });
			throw new Error("expected a truncated read");
		} catch (error) {
			if (!(error instanceof LogTruncatedError)) throw error;
			const snapshot = await store.getSnapshot({ logId });
			expect(snapshot).toMatchObject({ seq: 4 });
			resumedAfter = error.firstSeq - 1;
		}
		expect(resumedAfter).toBe(4);
		expect((await store.read({ logId, after: resumedAfter })).map((entry) => entry.seq)).toEqual([
			5, 6,
		]);
	});

	test("deletes a log, keeps its epoch counter, and reopens it on the next acquire", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		const harness = "tsukaima/chat";
		const logId = await logWith(store, 2);
		await store.markHostAlive({ hostId: "host-1", ttlMs: LIVE_MS });
		await store.pinToWorkers({ logId, epoch: EPOCH, affinity: "host-1" });
		await store.putSnapshot(snapshotAt(logId, 1));
		await store.truncate({ logId, epoch: EPOCH, beforeSeq: 2 });
		await store.offerInput({ harness, inputId: "i1", logId, record: { type: "in" } });
		await store.deleteLog({ logId });
		expect(await store.read({ logId })).toEqual([]);
		expect(await store.listOfferedInputs({ logId })).toEqual([]);
		expect(await store.getSnapshot({ logId })).toBeNull();
		for (const epoch of [EPOCH, NO_OWNER_EPOCH]) {
			await expect(
				store.append({ logId, seq: 1, epoch, records: [{ type: "late" }] }),
			).rejects.toBeInstanceOf(OwnershipLostError);
		}
		await expect(store.putSnapshot(snapshotAt(logId, 0))).rejects.toBeInstanceOf(
			OwnershipLostError,
		);
		expect(await store.offerInput({ harness, inputId: "i1", logId, record: { type: "in" } })).toBe(
			"deleted",
		);
		expect(await store.listLogsWithoutOwner({ harnesses: [harness], limit: 10 })).toEqual([]);
		const row = database.$client
			.query(
				"SELECT epoch, deleted, released, wake_at, affinity, first_seq, head_seq FROM harness_logs WHERE log_id = ?",
			)
			.get(logId);
		expect(row).toEqual({
			affinity: null,
			deleted: 1,
			epoch: EPOCH,
			first_seq: 1,
			head_seq: 0,
			released: 1,
			wake_at: null,
		});
		// The epoch never goes down: the next acquire is one past the deleted log's epoch.
		expect(await store.acquireOwnership({ logId, harness, ownerId: "b", ttlMs: LIVE_MS })).toEqual({
			epoch: 2,
		});
		await store.append({ logId, seq: 1, epoch: 2, records: [{ type: "again" }] });
		expect(await seqsAfter(store, logId, 0)).toEqual([1]);
		expect(await store.offerInput({ harness, inputId: "i1", logId, record: { type: "in" } })).toBe(
			"offered",
		);
	});

	test("notifies subscribers after append, offer, and delete, and stops after unsubscribe", async () => {
		const { database } = await openFixture();
		const store = createDrizzleLogStore(database);
		let calls = 0;
		const stop = store.subscribe({ logId: "log-1", listener: () => void calls++ });
		await store.append({ logId: "log-1", seq: 1, epoch: 0, records: [{ type: "one" }] });
		await store.offerInput({ harness: "h", inputId: "i1", logId: "log-1", record: { type: "in" } });
		await store.offerInput({ harness: "h", inputId: "i1", logId: "log-1", record: { type: "in" } });
		await store.deleteLog({ logId: "log-1" });
		expect(calls).toBe(3);
		stop();
		await store.acquireOwnership({ logId: "log-1", harness: "h", ownerId: "a", ttlMs: LIVE_MS });
		await store.append({ logId: "log-1", seq: 1, epoch: 1, records: [{ type: "two" }] });
		expect(calls).toBe(3);
	});
});

describe("DrizzleLogStore across instances on one SQLite file", () => {
	test("notifies a subscriber on the twin, gives one owner, and deduplicates offers", async () => {
		const { database, path } = await openFixture();
		const store = createDrizzleLogStore(database);
		const twin = createDrizzleLogStore(await openTwin(path));
		const logId = crypto.randomUUID();
		let calls = 0;
		const stop = twin.subscribe({ logId, listener: () => void calls++ });
		await store.append({ logId, seq: 1, epoch: 0, records: [{ type: "from-a" }] });
		expect(calls).toBe(1);
		expect(await twin.read({ logId })).toEqual([{ record: { type: "from-a" }, seq: 1 }]);
		stop();

		const owned = crypto.randomUUID();
		expect(
			await store.acquireOwnership({ logId: owned, harness: "h", ownerId: "a", ttlMs: LIVE_MS }),
		).toEqual({ epoch: 1 });
		expect(
			await twin.acquireOwnership({ logId: owned, harness: "h", ownerId: "b", ttlMs: LIVE_MS }),
		).toBeNull();
		// The fence is the epoch: a write with any other epoch is refused on every instance.
		await expect(
			twin.append({ logId: owned, seq: 1, epoch: 2, records: [{ type: "stale" }] }),
		).rejects.toBeInstanceOf(OwnershipLostError);
		await expect(
			store.append({ logId: owned, seq: 1, epoch: NO_OWNER_EPOCH, records: [{ type: "unowned" }] }),
		).rejects.toBeInstanceOf(OwnershipLostError);

		const input = {
			harness: "h",
			inputId: "i1",
			logId: crypto.randomUUID(),
			record: { type: "in" },
		};
		expect(await store.offerInput(input)).toBe("offered");
		expect(await twin.offerInput(input)).toBe("duplicate");
	});

	test("hands ownership from one instance to the other after expiry and fences the old owner", async () => {
		const { database, path } = await openFixture();
		const first = createDrizzleLogStore(database, { now: Date.now });
		const second = createDrizzleLogStore(await openTwin(path));
		const logId = crypto.randomUUID();
		const firstClaim = await first.acquireOwnership({
			logId,
			harness: "h",
			ownerId: "host-a",
			ttlMs: SHORT_MS,
		});
		if (firstClaim === null) throw new Error("expected the first host to acquire the log");
		await waitPastShort();
		const secondClaim = await second.acquireOwnership({
			logId,
			harness: "h",
			ownerId: "host-b",
			ttlMs: LIVE_MS,
		});
		expect(secondClaim).toEqual({ epoch: 2, expired: true });
		await expect(
			first.append({ logId, seq: 1, epoch: firstClaim.epoch, records: [{ type: "stale" }] }),
		).rejects.toMatchObject({ epoch: 1, name: "OwnershipLostError" });
		await first.releaseOwnership({ logId, ownerId: "host-a", epoch: firstClaim.epoch });
		expect(
			await second.renewOwnership({ logId, ownerId: "host-b", epoch: 2, ttlMs: LIVE_MS }),
		).toBe(true);
		await second.append({ logId, seq: 1, epoch: 2, records: [{ type: "fresh" }] });
		expect((await first.read({ logId })).map((entry) => entry.record.type)).toEqual(["fresh"]);
	});
});

describe("DrizzleSessionIndexStore", () => {
	test("gets every field of an upserted entry, and undefined for an unknown thread", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		const written = {
			archived: true,
			createdAt: 1,
			harness: "coder",
			members: [
				{ role: "owner" as const, userId: "user-1" },
				{ role: "viewer" as const, userId: "user-2" },
			],
			metadata: { model: "m-1" },
			parentThreadId: "parent",
			parentToolCallId: "call-1",
			pinned: true,
			tenantId: "tenant-1",
			threadId: "thread",
			title: "Fix the build",
			updatedAt: 2,
			usage: {
				cacheWriteTokens: 1,
				cachedTokens: 4,
				completionTokens: 5,
				cost: 0.25,
				promptTokens: 10,
				totalTokens: 15,
				turns: 2,
			},
		};
		await store.upsert(written);
		expect(await store.get({ tenantId: "tenant-1", threadId: "thread" })).toEqual(written);
		expect(await store.getVersioned({ tenantId: "tenant-1", threadId: "thread" })).toMatchObject({
			entry: written,
		});
		expect(await store.get({ tenantId: "tenant-1", threadId: "unknown" })).toBeUndefined();
	});

	test("keeps one thread id in two tenants as two entries, and only the default tenant without tenantId", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		await store.upsert(entryOf("thread", 10, { tenantId: "tenant-1", title: "a" }));
		await store.upsert(entryOf("thread", 20, { title: "b" }));
		expect(await store.get({ tenantId: "tenant-1", threadId: "thread" })).toEqual(
			entryOf("thread", 10, { tenantId: "tenant-1", title: "a" }),
		);
		expect(await store.get({ threadId: "thread" })).toEqual(entryOf("thread", 20, { title: "b" }));
		expect((await store.list({ tenantId: "tenant-1" })).entries).toEqual([
			entryOf("thread", 10, { tenantId: "tenant-1", title: "a" }),
		]);
		expect((await store.list()).entries.some((entry) => entry.tenantId !== undefined)).toBe(false);
		await store.delete({ tenantId: "tenant-1", threadId: "thread" });
		expect(await store.get({ tenantId: "tenant-1", threadId: "thread" })).toBeUndefined();
		expect(await store.get({ threadId: "thread" })).toBeDefined();
	});

	test("replaces the whole entry on a second upsert", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		await store.upsert(entryOf("thread", 2, { pinned: true, title: "old" }));
		await store.upsert(entryOf("thread", 3, { title: "new" }));
		expect(await store.get({ threadId: "thread" })).toEqual(entryOf("thread", 3, { title: "new" }));
	});

	test("lists newest first with a cursor, in threadId order on equal updatedAt", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		await store.upsert(entryOf("c", 20, { tenantId: "t" }));
		await store.upsert(entryOf("a", 30, { tenantId: "t" }));
		await store.upsert(entryOf("b", 20, { tenantId: "t" }));
		const ids = (page: Awaited<ReturnType<typeof store.list>>) =>
			page.entries.map((entry) => entry.threadId);
		expect(ids(await store.list({ tenantId: "t" }))).toEqual(["a", "b", "c"]);
		const first = await store.list({ tenantId: "t", limit: 2 });
		expect(ids(first)).toEqual(["a", "b"]);
		expect(first.truncated).toBe(true);
		expect(first.cursor).toBeDefined();
		const second = await store.list({
			...(first.cursor === undefined ? {} : { cursor: first.cursor }),
			limit: 2,
			tenantId: "t",
		});
		expect(ids(second)).toEqual(["c"]);
		expect(second.truncated).toBeFalsy();
		expect(second.cursor).toBeUndefined();
		await expect(store.list({ cursor: "bogus", tenantId: "t" })).rejects.toThrow("cursor");
	});

	test("applies every list filter, combined with AND", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		const bob = { role: "owner" as const, userId: "bob" };
		await store.upsert(entryOf("owned", 10, { members: [{ role: "owner", userId: "alice" }] }));
		await store.upsert(
			entryOf("member", 20, { members: [bob, { role: "member", userId: "alice" }] }),
		);
		await store.upsert(entryOf("child", 50, { parentThreadId: "owned" }));
		await store.upsert(entryOf("archived", 20, { archived: true, title: "build archived" }));
		await store.upsert(entryOf("active", 30, { title: "build active" }));
		await store.upsert(
			entryOf("match", 40, {
				harness: "coder",
				metadata: { project: "p-1" },
				title: "Fix the build",
			}),
		);
		await store.upsert(
			entryOf("wrong", 35, {
				harness: "writer",
				metadata: { project: "p-1" },
				title: "Fix the build",
			}),
		);
		const ids = async (options: Parameters<typeof store.list>[0]) =>
			(await store.list(options)).entries.map((entry) => entry.threadId);
		expect(await ids({ memberId: "alice" })).toEqual(["member", "owned"]);
		expect(await ids({ parentThreadId: "owned" })).toEqual(["child"]);
		expect(await ids({ parentThreadId: null })).toEqual([
			"match",
			"wrong",
			"active",
			"member",
			"owned",
		]);
		expect(await ids({ search: "BUILD" })).toEqual(["match", "wrong", "active"]);
		expect(await ids({ harness: "coder" })).toEqual(["match"]);
		expect(await ids({ metadata: { project: "p-1" } })).toEqual(["match", "wrong"]);
		expect(await ids({ metadata: { project: "p-1" }, search: "build" })).toEqual([
			"match",
			"wrong",
		]);
		expect(await ids({ harness: "coder", metadata: { project: "p-1" }, search: "build" })).toEqual([
			"match",
		]);
		expect(await ids({})).toEqual(["child", "match", "wrong", "active", "member", "owned"]);
		expect(await ids({ withArchived: true })).toEqual([
			"child",
			"match",
			"wrong",
			"active",
			"archived",
			"member",
			"owned",
		]);
	});

	test("pages past filtered-out entries without returning an empty page", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		await store.upsert(entryOf("a", 50, { tenantId: "t" }));
		await store.upsert(entryOf("hidden-1", 40, { archived: true, tenantId: "t" }));
		await store.upsert(entryOf("hidden-2", 30, { archived: true, tenantId: "t" }));
		await store.upsert(entryOf("b", 20, { tenantId: "t" }));
		const page = await store.list({ limit: 2, tenantId: "t" });
		expect(page.entries.map((entry) => entry.threadId)).toEqual(["a", "b"]);
		expect(page.truncated).toBeFalsy();
	});

	test("writes with upsertIf only at the expected revision, and never reuses a revision", async () => {
		const { database } = await openFixture();
		const store = createDrizzleSessionIndexStore(database);
		const key = { threadId: "thread" };
		expect(await store.getVersioned(key)).toBeUndefined();
		const created = await store.upsertIf({ entry: entryOf("thread", 9), revision: null });
		if (!created.ok) throw new Error("expected the first upsertIf to succeed");
		// The key exists now, so a second "only when absent" write conflicts.
		expect(await store.upsertIf({ entry: entryOf("thread", 8), revision: null })).toEqual({
			ok: false,
			reason: "conflict",
		});
		const initial = await store.getVersioned(key);
		expect(initial?.entry.updatedAt).toBe(9);
		const changed = await store.upsertIf({
			entry: entryOf("thread", 2, { title: "new" }),
			revision: initial?.revision ?? "",
		});
		expect(changed).toMatchObject({ ok: true });
		if (!changed.ok) throw new Error("expected the versioned write to succeed");
		expect(changed.revision).not.toBe(initial?.revision);
		expect(await store.upsertIf({ entry: entryOf("thread", 3), revision: "stale" })).toEqual({
			ok: false,
			reason: "conflict",
		});
		// A plain upsert changes the revision too.
		await store.upsert(entryOf("thread", 4));
		expect(
			await store.upsertIf({ entry: entryOf("thread", 5), revision: changed.revision }),
		).toEqual({
			ok: false,
			reason: "conflict",
		});
		// Delete then recreate: the new entry gets a revision that was never used before.
		const before = await store.getVersioned(key);
		await store.delete(key);
		await store.delete({ threadId: "unknown" });
		expect(await store.getVersioned(key)).toBeUndefined();
		const recreated = await store.upsertIf({ entry: entryOf("thread", 6), revision: null });
		if (!recreated.ok) throw new Error("expected the recreated entry to be written");
		expect(recreated.revision).not.toBe(before?.revision);
		expect(recreated.revision).not.toBe(changed.revision);
		expect(await store.get(key)).toEqual(entryOf("thread", 6));
	});
});

describe("DrizzleMetadataStore", () => {
	test("round-trips values and isolates namespaces", async () => {
		const { database } = await openFixture();
		const store = createDrizzleMetadataStore(database);
		const getVersioned = store.getVersioned!;
		expect(await store.get("rules", "a")).toBeNull();
		await store.set("rules", "a", { allow: ["read"] });
		await store.set("other", "a", "separate");
		expect(await store.get("rules", "a")).toEqual({ allow: ["read"] });
		expect(await store.get("other", "a")).toBe("separate");
		expect(await getVersioned("rules", "a")).toMatchObject({ value: { allow: ["read"] } });
		await store.set("rules", "a", { allow: [] });
		expect(await store.get("rules", "a")).toEqual({ allow: [] });
	});

	test("setIf writes only at the expected revision and never reuses a revision", async () => {
		const { database } = await openFixture();
		const store = createDrizzleMetadataStore(database);
		const getVersioned = store.getVersioned!;
		const setIf = store.setIf!;
		expect(await setIf("rules", "a", { v: 1 }, "not-yet")).toEqual({
			ok: false,
			reason: "conflict",
		});
		const created = await setIf("rules", "a", { v: 1 }, null);
		if (!created.ok) throw new Error("expected the first setIf to succeed");
		expect(await setIf("rules", "a", { v: 2 }, null)).toEqual({ ok: false, reason: "conflict" });
		expect(await getVersioned("rules", "a")).toEqual({
			revision: created.revision,
			value: { v: 1 },
		});
		const changed = await setIf("rules", "a", { v: 2 }, created.revision);
		if (!changed.ok) throw new Error("expected the versioned setIf to succeed");
		expect(changed.revision).not.toBe(created.revision);
		expect(await setIf("rules", "a", { v: 3 }, created.revision)).toEqual({
			ok: false,
			reason: "conflict",
		});
		await store.set("rules", "a", { v: 4 });
		expect(await setIf("rules", "a", { v: 5 }, changed.revision)).toEqual({
			ok: false,
			reason: "conflict",
		});
		await store.delete("rules", "a");
		await store.delete("rules", "missing");
		expect(await getVersioned("rules", "a")).toBeNull();
		const recreated = await setIf("rules", "a", { v: 6 }, null);
		if (!recreated.ok) throw new Error("expected the recreated key to be written");
		expect(recreated.revision).not.toBe(created.revision);
		expect(recreated.revision).not.toBe(changed.revision);
	});
});

describe("createDrizzleHarnessPersistence with a real HarnessHost", () => {
	test("runs a tool turn and records the session in the index", async () => {
		const { database } = await openFixture();
		const fake = fakeText({ model: "fake-drizzle-1" });
		fake.setResponses([
			{ text: "Running echo.", toolCalls: [{ input: { text: "alpha" }, name: "echo_note" }] },
			{ text: "Done: alpha" },
		]);
		const harness = echoHarness(fake);
		const host = createHarnessHost({
			harnesses: [harness],
			persistence: createDrizzleHarnessPersistence(database).persistence,
		});
		try {
			const session = await host.open(harness, { threadId: "synthetic-thread-1" });
			try {
				const result = await session.send("Ping alpha", { inputId: "input-1" });
				expect(result.text).toContain("Done: alpha");
				// A tool turn checkpoints the transcript before and after each tool phase, so the
				// post-tool text streams into the run's existing assistant message id and is durable
				// as `TEXT_MESSAGE_*` events rather than as a fourth transcript message.
				await session.whenIdle();
				expect((await session.transcript()).map((message) => message.role)).toEqual([
					"user",
					"assistant",
					"tool",
				]);
				const records = await createDrizzleLogStore(database).read({
					logId: logIdOf({ logId: "synthetic-thread-1" }),
				});
				expect(records.some((entry) => loggedEventTextDelta(entry.record) === "Done: alpha")).toBe(
					true,
				);
				expect(records.some((entry) => entry.record.type === "harness.input.settled")).toBe(true);
			} finally {
				await session.close();
			}
			expect(await host.sessions.get({ threadId: "synthetic-thread-1" })).toMatchObject({
				harness: TSUKAIMA_CHAT_HARNESS_NAME,
				threadId: "synthetic-thread-1",
			});
			expect(
				(
					await createDrizzleLogStore(database).read({
						logId: logIdOf({ logId: "synthetic-thread-1" }),
					})
				).length,
			).toBeGreaterThan(0);
		} finally {
			await host.close();
		}
	});

	test("a recoverable close leaves the log for a second host to resume and finish", async () => {
		const { database, path } = await openFixture();
		// Host A: the tool call blocks, so the turn is still in flight at shutdown. The tool is
		// `replay: "never"`, so recovery must close the interrupted call instead of running it twice.
		let releaseTool: (() => void) | undefined;
		const toolGate = new Promise<void>((resolve) => {
			releaseTool = resolve;
		});
		let sawAbortSignal = false;
		const holdTool = toolDefinition({
			description: "Hold until the synthetic gate opens",
			inputSchema: z.object({ text: z.string() }),
			name: "hold_note",
			replay: "never",
		}).server<{ abortSignal?: AbortSignal }>(async ({ text }, context) => {
			const abortSignal = context?.abortSignal;
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => {
					sawAbortSignal = true;
					reject(new Error("synthetic-hold-aborted"));
				};
				if (abortSignal?.aborted) onAbort();
				else abortSignal?.addEventListener("abort", onAbort, { once: true });
				toolGate.then(resolve, reject);
			});
			return { held: text };
		});
		const holdHarness = (fake: ReturnType<typeof fakeText>) =>
			defineHarness({
				adapter: fake,
				name: TSUKAIMA_CHAT_HARNESS_NAME,
				systemPrompts: ["Synthetic test persona."],
				tools: filterToolsForSurface(
					[{ name: "hold_note", surface: "chat", tool: holdTool }],
					"chat",
				),
			});
		const fakeA = fakeText({ model: "fake-drizzle-2" });
		fakeA.setResponses([
			{ text: "Working.", toolCalls: [{ input: { text: "hold" }, name: "hold_note" }] },
		]);
		const harnessA = holdHarness(fakeA);
		const hostA = createHarnessHost({
			harnesses: [harnessA],
			ownership: { expiresAfterMs: 1_000, hostId: "host-a", renewEveryMs: 300 },
			persistence: createDrizzleHarnessPersistence(database).persistence,
		});
		const sessionA = await hostA.open(harnessA, { threadId: "synthetic-thread-restart" });
		const inFlight = Promise.resolve(
			sessionA.send("Survive the restart", { inputId: "input-1" }),
		).catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 150));
		await hostA.close({ recoverable: true });
		if (releaseTool === undefined) throw new Error("expected the tool gate to be armed");
		releaseTool();
		await inFlight;
		// The recoverable close aborted the in-flight turn instead of writing a terminal settlement.
		expect(sawAbortSignal).toBe(true);

		// The log is now orphaned with a due wake, so another host can take it.
		const threadId = "synthetic-thread-restart";
		const orphans = await createDrizzleLogStore(database).listLogsWithoutOwner({
			harnesses: [TSUKAIMA_CHAT_HARNESS_NAME],
			limit: 10,
		});
		expect(orphans).toEqual([
			{ harness: TSUKAIMA_CHAT_HARNESS_NAME, logId: logIdOf({ logId: threadId }), reason: "wake" },
		]);

		// Host B: a new process on the same file resumes the pending turn with a fresh model.
		const second = await openTwin(path);
		const fakeB = fakeText({ model: "fake-drizzle-3" });
		fakeB.setResponses([{ text: "Done after restart" }]);
		const harnessB = holdHarness(fakeB);
		const hostB = createHarnessHost({
			harnesses: [harnessB],
			persistence: createDrizzleHarnessPersistence(second).persistence,
		});
		try {
			const resumed = await hostB.resumePending({ harnesses: [harnessB] });
			expect(resumed).toEqual([{ harness: TSUKAIMA_CHAT_HARNESS_NAME, threadId }]);
			const session = await hostB.open(harnessB, { threadId });
			try {
				const settled = await session.settled({ inputId: "input-1" });
				expect(settled?.outcome).toBe("completed");
				const transcript = await session.transcript();
				// Recovery closed the interrupted `replay: "never"` call with an interrupted tool
				// result, then the resumed model call finished the turn.
				expect(transcript.map((message) => message.role)).toEqual([
					"user",
					"assistant",
					"tool",
					"assistant",
				]);
				expect(JSON.stringify(transcript[2]?.content)).toContain("interrupted");
				expect(transcript.at(-1)?.content).toContain("Done after restart");
			} finally {
				await session.close();
			}
			expect(
				await createDrizzleLogStore(second).listLogsWithoutOwner({
					harnesses: [TSUKAIMA_CHAT_HARNESS_NAME],
					limit: 10,
				}),
			).toEqual([]);
		} finally {
			await hostB.close();
		}
	});
});
