import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	auditLog,
	media as mediaTable,
	meta,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { MediaRetentionService } from "../src/services/media-retention.ts";
import { MediaService } from "../src/services/media-service.ts";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

async function createFixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-media-retention-"));
	const pluginDatabaseDir = join(directory, "plugins");
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	cleanups.push(async () => {
		database.$client.close();
		await fs.rm(directory, { force: true, recursive: true });
	});
	migrateDomainDatabase(database);
	const media = new MediaService({
		blobsDir: join(directory, "blobs"),
		database: () => database,
	});
	const audits: AuditEntry[] = [];
	const retention = new MediaRetentionService({
		audit: (entry) => {
			audits.push(entry);
		},
		database: () => database,
		logger: createLogger({ level: "error", sink: () => {} }),
		media: () => media,
		pluginDatabaseDir,
	});
	const store = async (content: string, expiresAt?: string) =>
		await media.store({
			bytes: Buffer.from(content),
			...(expiresAt === undefined ? {} : { expiresAt }),
			kind: "file",
			source: "generated",
		});
	const blobExists = async (sha256: string) => await Bun.file(media.blobPath(sha256)).exists();
	return { audits, blobExists, database, media, pluginDatabaseDir, retention, store };
}

describe("media retention", () => {
	test("deletes only expired media, with its blob, and audits the deletion", async () => {
		const { audits, blobExists, media, retention, store } = await createFixture();
		const expired = await store("expired", PAST);
		const pending = await store("pending", FUTURE);
		const permanent = await store("permanent");

		expect(await retention.runNow()).toEqual({ deleted: 1, freedBytes: 7, kept: 0 });
		expect(await media.findById(expired.id)).toBeUndefined();
		expect(await blobExists(expired.sha256)).toBe(false);
		for (const kept of [pending, permanent]) {
			expect(await media.findById(kept.id)).toBeDefined();
			expect(await blobExists(kept.sha256)).toBe(true);
		}
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({ action: "media.expire", payload: { deleted: 1 } });

		expect(await retention.runNow()).toEqual({ deleted: 0, freedBytes: 0, kept: 0 });
		expect(audits).toHaveLength(1);
	});

	test("keeps expired media that a domain record or a plugin database uses", async () => {
		const { database, media, pluginDatabaseDir, retention, store } = await createFixture();
		const byDomain = await store("domain", PAST);
		const byPluginId = await store("plugin id", PAST);
		const byPluginHash = await store("plugin hash", PAST);
		const onlyLogged = await store("only logged", PAST);
		await database
			.insert(meta)
			.values({ key: "synthetic", value: JSON.stringify({ avatar: byDomain.id }) });
		await database.insert(auditLog).values({
			action: "synthetic",
			actorKind: "agent",
			id: "synthetic-audit",
			occurredAt: PAST,
			payloadJson: JSON.stringify({ mediaId: onlyLogged.id }),
			result: "ok",
			targetKind: "media",
		});
		await fs.mkdir(pluginDatabaseDir);
		const plugin = new Database(join(pluginDatabaseDir, "synthetic.sqlite"), { create: true });
		plugin.run("CREATE TABLE items (id INTEGER PRIMARY KEY, media_id TEXT, raw BLOB)");
		plugin.run("CREATE TABLE hashes (sha TEXT PRIMARY KEY) WITHOUT ROWID");
		plugin.run("INSERT INTO items VALUES (-5, ?, x'00ff')", [byPluginId.id]);
		plugin.run("INSERT INTO hashes VALUES (?)", [byPluginHash.sha256]);
		plugin.close();

		expect(await retention.runNow()).toMatchObject({ deleted: 1, kept: 3 });
		expect(await media.findById(onlyLogged.id)).toBeUndefined();
		for (const used of [byDomain, byPluginId, byPluginHash]) {
			// Used media becomes permanent, so later passes do not scan for it again.
			expect((await media.findById(used.id))?.expiresAt).toBeNull();
		}
	});

	test("deletes nothing when a database cannot be scanned", async () => {
		const { media, pluginDatabaseDir, retention, store } = await createFixture();
		const expired = await store("expired", PAST);
		await fs.mkdir(pluginDatabaseDir);
		await fs.writeFile(join(pluginDatabaseDir, "broken.sqlite"), "not a database".repeat(100));
		expect(await retention.runNow()).toBeUndefined();
		expect(await media.findById(expired.id)).toBeDefined();
	});

	test("storing the same bytes again extends or removes the expiry, never shortens it", async () => {
		const { blobExists, media, store } = await createFixture();
		const first = await store("same", PAST);
		const second = await store("same", FUTURE);
		expect(second).toMatchObject({ expiresAt: FUTURE, id: first.id });
		expect((await store("same", PAST)).expiresAt).toBe(FUTURE);
		// The row was read before it was stored again, so this deletion is stale.
		expect(await media.deleteExpired(first)).toBe(false);
		expect((await store("same")).expiresAt).toBeNull();
		expect((await store("same", PAST)).expiresAt).toBeNull();
		expect(await blobExists(first.sha256)).toBe(true);
	});

	test("bytes stored while their expired row is deleted keep their blob", async () => {
		const { blobExists, media, store } = await createFixture();
		const expired = await store("racing", PAST);
		const [, restored] = await Promise.all([media.deleteExpired(expired), store("racing")]);
		expect(await media.findById(restored.id)).toBeDefined();
		expect(await blobExists(restored.sha256)).toBe(true);
	});

	test("never expires favorite media and preserves expiresAt for when it is unfavorited", async () => {
		const { blobExists, database, media, retention, store } = await createFixture();
		const fav = await store("favorite-bytes", PAST);
		await database.update(mediaTable).set({ favorite: 1 }).where(eq(mediaTable.id, fav.id));

		expect(await media.listExpired(Date.now())).toEqual([]);
		expect(await retention.runNow()).toEqual({ deleted: 0, freedBytes: 0, kept: 0 });
		expect(await media.findById(fav.id)).toMatchObject({
			expiresAt: PAST,
			favorite: true,
		});
		expect(await blobExists(fav.sha256)).toBe(true);

		// Un-favoriting restores normal retention because expiresAt was untouched.
		await database.update(mediaTable).set({ favorite: 0 }).where(eq(mediaTable.id, fav.id));
		expect(await retention.runNow()).toMatchObject({ deleted: 1, kept: 0 });
		expect(await media.findById(fav.id)).toBeUndefined();
		expect(await blobExists(fav.sha256)).toBe(false);
	});

	test("skips deletion when a row is favorited between listing and deleting", async () => {
		const { blobExists, database, media, store } = await createFixture();
		const item = await store("race-favorite", PAST);
		const [listed] = await media.listExpired(Date.now());
		expect(listed?.id).toBe(item.id);

		await database.update(mediaTable).set({ favorite: 1 }).where(eq(mediaTable.id, item.id));
		expect(await media.deleteExpired(listed!)).toBe(false);
		expect(await media.findById(item.id)).toMatchObject({
			expiresAt: PAST,
			favorite: true,
		});
		expect(await blobExists(item.sha256)).toBe(true);
	});
});
