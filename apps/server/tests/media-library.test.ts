import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
	auditLog,
	chatObjects,
	conversations,
	media,
	mediaOrigins,
	messages,
	meta,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createApp } from "../src/app.ts";
import { parseSingleByteRange } from "../src/http/media-route.ts";
import { MediaLibraryService } from "../src/services/media-library-service.ts";
import { MediaService } from "../src/services/media-service.ts";
import { signIn as signInViaBetterAuth } from "./test-auth.ts";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function createServiceFixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-media-lib-"));
	const pluginDatabaseDir = join(directory, "plugins");
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const audits: AuditEntry[] = [];
	const mediaService = new MediaService({
		blobsDir: join(directory, "blobs"),
		database: () => database,
	});
	const library = new MediaLibraryService({
		audit: (entry) => {
			audits.push(entry);
		},
		database: () => database,
		media: () => mediaService,
		pluginDatabaseDir,
	});
	cleanups.push(async () => {
		database.$client.close();
		await fs.rm(directory, { force: true, recursive: true });
	});
	return { audits, database, directory, library, mediaService, pluginDatabaseDir };
}

async function createAppFixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-media-http-"));
	const { app, auth, lifecycle } = createApp({
		TSUKAIMA_ADMIN_PASSWORD: "correct-horse",
		TSUKAIMA_ADMIN_USERNAME: "tsukaima",
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7420",
	});
	await lifecycle.start();
	cleanups.push(async () => {
		auth.stop();
		await lifecycle.stop();
		await fs.rm(directory, { force: true, recursive: true });
	});
	return { app, directory, lifecycle };
}

async function callRpc<T>(
	app: ReturnType<typeof createApp>["app"],
	path: string,
	input: unknown,
	cookie?: string,
): Promise<{ readonly body: T; readonly status: number }> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (cookie !== undefined) headers.cookie = cookie;
	const response = await app.handle(
		new Request(`http://localhost/rpc/${path}`, {
			body: JSON.stringify({ json: input }),
			headers,
			method: "POST",
		}),
	);
	const parsed = (await response.json()) as T;
	return { body: parsed, status: response.status };
}

describe("media provenance and dedupe", () => {
	test("records every origin when identical bytes are stored again and strips secrets", async () => {
		const { library, mediaService } = await createServiceFixture();
		const bytes = Uint8Array.from([1, 2, 3, 4, 5]);
		const first = await mediaService.store({
			bytes,
			kind: "image",
			origin: {
				conversationId: "conv-a",
				createdAt: "2026-01-01T00:00:00.000Z",
				model: "img-v1",
				origin: "generated",
				parameters: {
					apiKey: "should-not-persist",
					height: 512,
					signedUrl: "https://cdn.example/img.png?sig=secret",
					width: 512,
				},
				prompt: "synthetic lantern",
				provider: "provider-a",
			},
			source: "generated",
		});
		const second = await mediaService.store({
			bytes,
			kind: "image",
			origin: {
				conversationId: "conv-b",
				createdAt: "2026-01-02T00:00:00.000Z",
				messageId: "msg-99",
				origin: "received",
				parameters: {
					nested: {
						downloadUrl: "https://example.invalid/file?token=abc",
						keep: true,
					},
				},
			},
			source: "channel",
		});

		expect(second.id).toBe(first.id);
		const detail = await library.get(first.id);
		expect(detail).not.toBeNull();
		expect(detail?.originCount).toBe(2);
		expect(detail?.origins).toEqual(["received", "generated"]);
		expect(detail?.originRecords).toHaveLength(2);
		expect(detail?.originRecords[0]).toMatchObject({
			conversationId: "conv-b",
			messageId: "msg-99",
			origin: "received",
			parameters: { nested: { keep: true } },
		});
		expect(detail?.originRecords[1]).toMatchObject({
			conversationId: "conv-a",
			model: "img-v1",
			origin: "generated",
			parameters: { height: 512, width: 512 },
			prompt: "synthetic lantern",
			provider: "provider-a",
		});
		expect(detail?.referenced).toBe(false);
	});
});

describe("media library pagination, filters, and facets", () => {
	test("paginates stably with equal createdAt timestamps and rejects invalid cursors", async () => {
		const { database, library, mediaService } = await createServiceFixture();
		const sharedTimestamp = "2026-06-01T12:00:00.000Z";
		const ids: string[] = [];
		for (let index = 0; index < 5; index += 1) {
			const stored = await mediaService.store({
				bytes: new TextEncoder().encode(`item-${index}`),
				kind: "image",
				source: "generated",
			});
			await database
				.update(media)
				.set({ createdAt: sharedTimestamp })
				.where(eq(media.id, stored.id));
			ids.push(stored.id);
		}
		const expectedOrder = ids.toSorted((left, right) => right.localeCompare(left));

		const collected: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 5; page += 1) {
			const result = await library.list({
				...(cursor === undefined ? {} : { cursor }),
				limit: 2,
			});
			collected.push(...result.items.map((item) => item.id));
			if (result.nextCursor === null) break;
			cursor = result.nextCursor;
		}

		expect(collected).toEqual(expectedOrder);
		await expect(library.list({ cursor: "not-a-valid-cursor" })).rejects.toThrow(
			"Invalid media pagination cursor",
		);
	});

	test("applies kind, origin, conversationId, model, favorite, and prompt query filters", async () => {
		const { library, mediaService } = await createServiceFixture();
		const imgGen = await mediaService.store({
			bytes: new TextEncoder().encode("img-gen"),
			kind: "image",
			origin: {
				conversationId: "conv-1",
				model: "flux-synthetic",
				origin: "generated",
				prompt: "Cobalt crane 100% origami",
				provider: "prov-1",
			},
			source: "generated",
		});
		const shot = await mediaService.store({
			bytes: new TextEncoder().encode("shot-1"),
			kind: "image",
			origin: {
				conversationId: "conv-2",
				origin: "device_screenshot",
			},
			source: "generated",
		});
		const voice = await mediaService.store({
			bytes: new TextEncoder().encode("voice-1"),
			kind: "audio",
			origin: {
				conversationId: "conv-1",
				model: "tts-synthetic",
				origin: "generated",
				prompt: "hello from synthetic test",
			},
			source: "generated",
		});
		await library.setFavorite({ favorite: true, mediaId: shot.id });

		expect((await library.list({ kind: "audio" })).items.map((i) => i.id)).toEqual([voice.id]);
		expect((await library.list({ origin: "device_screenshot" })).items.map((i) => i.id)).toEqual([
			shot.id,
		]);
		expect(
			(await library.list({ conversationId: "conv-1" })).items.map((i) => i.id).toSorted(),
		).toEqual([imgGen.id, voice.id].toSorted());
		expect((await library.list({ model: "flux-synthetic" })).items.map((i) => i.id)).toEqual([
			imgGen.id,
		]);
		expect((await library.list({ favorite: true })).items.map((i) => i.id)).toEqual([shot.id]);
		expect((await library.list({ query: "100% ORIGAMI" })).items.map((i) => i.id)).toEqual([
			imgGen.id,
		]);
		expect((await library.list({ query: "100_ origami" })).items).toEqual([]);

		const facets = await library.facets();
		expect(facets.totalCount).toBe(3);
		expect(facets.totalBytes).toBe(20);
		expect(facets.favoriteCount).toBe(1);
		expect(facets.byKind).toMatchObject({ audio: 1, file: 0, image: 2, sticker: 0, video: 0 });
		expect(facets.byOrigin).toMatchObject({ device_screenshot: 1, generated: 2 });
		expect(facets.models).toEqual([
			{ count: 1, model: "flux-synthetic" },
			{ count: 1, model: "tts-synthetic" },
		]);
	});

	test("toggles favorite and reports not found for unknown media id", async () => {
		const { library, mediaService } = await createServiceFixture();
		const stored = await mediaService.store({
			bytes: new TextEncoder().encode("fav-test"),
			kind: "image",
			source: "webui",
		});
		expect(await library.setFavorite({ favorite: true, mediaId: stored.id })).toEqual({
			favorite: true,
			mediaId: stored.id,
		});
		expect((await library.get(stored.id))?.favorite).toBe(true);
		expect(await library.setFavorite({ favorite: false, mediaId: stored.id })).toEqual({
			favorite: false,
			mediaId: stored.id,
		});
		await expect(library.setFavorite({ favorite: true, mediaId: "missing-id" })).rejects.toThrow(
			"Media not found",
		);
	});
});

describe("media usages, deletion, and audit", () => {
	test("keeps referenced media bytes, deletes unreferenced media and origins, and audits deletion", async () => {
		const { audits, database, library, mediaService, pluginDatabaseDir } =
			await createServiceFixture();
		const byMessage = await mediaService.store({
			bytes: new TextEncoder().encode("in-message"),
			kind: "image",
			origin: { origin: "received" },
			source: "channel",
		});
		const byPlugin = await mediaService.store({
			bytes: new TextEncoder().encode("in-plugin"),
			kind: "sticker",
			origin: { origin: "uploaded" },
			source: "webui",
		});
		const byMeta = await mediaService.store({
			bytes: new TextEncoder().encode("in-meta"),
			kind: "image",
			origin: { origin: "avatar" },
			source: "generated",
		});
		const unused = await mediaService.store({
			bytes: new TextEncoder().encode("unused-bytes"),
			kind: "image",
			origin: { origin: "generated", prompt: "deletable" },
			source: "generated",
		});

		await database.insert(chatObjects).values({ id: "chat-1", kind: "webui", title: "Synthetic" });
		await database.insert(conversations).values({
			chatObjectId: "chat-1",
			durableConversationId: "dur-1",
			id: "conv-msg-1",
			kind: "webui",
			status: "active",
		});
		await database.insert(messages).values({
			chatObjectId: "chat-1",
			contentText: "look",
			conversationId: "conv-msg-1",
			deliveryStatus: "received",
			direction: "inbound",
			id: "msg-1",
			ingestedAt: "2026-01-01T00:00:00.000Z",
			kind: "webui",
			occurredAt: "2026-01-01T00:00:00.000Z",
			partsJson: JSON.stringify([{ mediaId: byMessage.id, type: "image" }]),
			senderDisplayName: "Synthetic Sender",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		await database.insert(meta).values({ key: "avatar", value: byMeta.id });
		await fs.mkdir(pluginDatabaseDir, { recursive: true });
		const pluginDb = new Database(join(pluginDatabaseDir, "sticker-meme.sqlite"), { create: true });
		pluginDb.run("CREATE TABLE stickers (id TEXT PRIMARY KEY, media_id TEXT)");
		pluginDb.run("INSERT INTO stickers VALUES (?, ?)", ["s-1", byPlugin.id]);
		pluginDb.close();

		const msgDetail = await library.get(byMessage.id);
		expect(msgDetail?.referenced).toBe(true);
		expect(msgDetail?.usages).toContainEqual({
			conversationId: "conv-msg-1",
			kind: "message",
			label: "Synthetic Sender",
			recordId: "msg-1",
			table: "messages",
		});
		const pluginDetail = await library.get(byPlugin.id);
		expect(pluginDetail?.referenced).toBe(true);
		expect(pluginDetail?.usages).toContainEqual({
			conversationId: null,
			kind: "sticker",
			label: null,
			recordId: null,
			table: "sticker-meme:stickers",
		});

		const outcome = await library.delete(
			{ mediaIds: [byMessage.id, byPlugin.id, byMeta.id, unused.id, "missing-id"] },
			"admin:tester",
		);
		expect(outcome).toMatchObject({
			deleted: 1,
			failed: 0,
			freedBytes: 12,
			notFound: 1,
			referenced: 3,
		});
		expect(
			outcome.results.map((entry) => ({
				id: entry.mediaId,
				referenceKind: entry.referenceKind,
				status: entry.status,
			})),
		).toEqual([
			{ id: byMessage.id, referenceKind: "messages", status: "referenced" },
			{ id: byPlugin.id, referenceKind: "other", status: "referenced" },
			{ id: byMeta.id, referenceKind: "other", status: "referenced" },
			{ id: unused.id, referenceKind: null, status: "deleted" },
			{ id: "missing-id", referenceKind: null, status: "not_found" },
		]);

		expect(await Bun.file(mediaService.blobPath(byMessage.sha256)).exists()).toBe(true);
		expect(await Bun.file(mediaService.blobPath(unused.sha256)).exists()).toBe(false);
		expect(
			await database.select().from(mediaOrigins).where(eq(mediaOrigins.mediaId, unused.id)),
		).toHaveLength(0);
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			action: "media.delete",
			actorId: "admin:tester",
			payload: {
				allowMessageReferences: false,
				deleted: 1,
				freedBytes: 12,
				notFound: 1,
				referenced: 3,
			},
			result: "ok",
			targetKind: "media",
		});
	});

	test("allowMessageReferences deletes message-only media but still blocks message+sticker media", async () => {
		const { audits, database, library, mediaService, pluginDatabaseDir } =
			await createServiceFixture();
		const msgOnly = await mediaService.store({
			bytes: new TextEncoder().encode("msg-only"),
			kind: "image",
			origin: { origin: "generated", prompt: "sent once" },
			source: "generated",
		});
		const msgAndSticker = await mediaService.store({
			bytes: new TextEncoder().encode("msg-and-sticker"),
			kind: "sticker",
			origin: { origin: "received" },
			source: "channel",
		});

		await database.insert(chatObjects).values({ id: "chat-2", kind: "webui", title: "Synthetic" });
		await database.insert(conversations).values({
			chatObjectId: "chat-2",
			durableConversationId: "dur-2",
			id: "conv-msg-2",
			kind: "webui",
			status: "active",
		});
		await database.insert(messages).values([
			{
				chatObjectId: "chat-2",
				contentText: "first",
				conversationId: "conv-msg-2",
				deliveryStatus: "sent",
				direction: "outbound",
				id: "msg-2a",
				ingestedAt: "2026-01-01T00:00:00.000Z",
				kind: "webui",
				occurredAt: "2026-01-01T00:00:00.000Z",
				partsJson: JSON.stringify([{ mediaId: msgOnly.id, type: "image" }]),
				senderDisplayName: "Assistant",
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
			{
				chatObjectId: "chat-2",
				contentText: "second",
				conversationId: "conv-msg-2",
				deliveryStatus: "received",
				direction: "inbound",
				id: "msg-2b",
				ingestedAt: "2026-01-01T00:00:00.000Z",
				kind: "webui",
				occurredAt: "2026-01-01T00:00:00.000Z",
				partsJson: JSON.stringify([{ mediaId: msgAndSticker.id, type: "sticker" }]),
				senderDisplayName: "Sender",
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);
		await fs.mkdir(pluginDatabaseDir, { recursive: true });
		const pluginDb = new Database(join(pluginDatabaseDir, "sticker-meme.sqlite"), { create: true });
		pluginDb.run("CREATE TABLE stickers (id TEXT PRIMARY KEY, media_id TEXT)");
		pluginDb.run("INSERT INTO stickers VALUES (?, ?)", ["s-2", msgAndSticker.id]);
		pluginDb.close();

		// Default (allowMessageReferences omitted / false) blocks both with distinct causes.
		const blocked = await library.delete({ mediaIds: [msgOnly.id, msgAndSticker.id] });
		expect(
			blocked.results.map((entry) => ({
				id: entry.mediaId,
				referenceKind: entry.referenceKind,
				status: entry.status,
			})),
		).toEqual([
			{ id: msgOnly.id, referenceKind: "messages", status: "referenced" },
			{ id: msgAndSticker.id, referenceKind: "other", status: "referenced" },
		]);

		// With allowMessageReferences: true, message-only is deleted while message+sticker stays.
		const allowed = await library.delete(
			{ allowMessageReferences: true, mediaIds: [msgOnly.id, msgAndSticker.id] },
			"admin:tester",
		);
		expect(
			allowed.results.map((entry) => ({
				id: entry.mediaId,
				referenceKind: entry.referenceKind,
				status: entry.status,
			})),
		).toEqual([
			{ id: msgOnly.id, referenceKind: null, status: "deleted" },
			{ id: msgAndSticker.id, referenceKind: "other", status: "referenced" },
		]);
		expect(await Bun.file(mediaService.blobPath(msgOnly.sha256)).exists()).toBe(false);
		expect(await Bun.file(mediaService.blobPath(msgAndSticker.sha256)).exists()).toBe(true);
		expect(
			await database.select().from(mediaOrigins).where(eq(mediaOrigins.mediaId, msgOnly.id)),
		).toHaveLength(0);
		expect(audits.at(-1)).toMatchObject({
			action: "media.delete",
			actorId: "admin:tester",
			payload: {
				allowMessageReferences: true,
				deleted: 1,
				freedBytes: 8,
				referenced: 1,
			},
			result: "ok",
			targetKind: "media",
		});
	});
});

describe("media RPC authorization and HTTP range requests", () => {
	test("rejects unauthorized admin.media RPC calls and serves authorized ones with audit", async () => {
		const { app, lifecycle } = await createAppFixture();
		const unauth = await callRpc(app, "admin/media/list", {});
		expect(unauth.status).toBe(401);

		const stored = await lifecycle.media.store({
			bytes: new TextEncoder().encode("rpc-bytes"),
			kind: "image",
			origin: { origin: "generated", prompt: "rpc test image" },
			source: "generated",
		});
		const cookie = await signInViaBetterAuth(app, "tsukaima", "correct-horse");

		const listed = await callRpc<{ json: { items: { id: string }[]; nextCursor: string | null } }>(
			app,
			"admin/media/list",
			{ query: "rpc test" },
			cookie,
		);
		expect(listed.status).toBe(200);
		expect(listed.body.json.items.map((item) => item.id)).toEqual([stored.id]);

		const deleted = await callRpc<{ json: { deleted: number } }>(
			app,
			"admin/media/delete",
			{ mediaIds: [stored.id] },
			cookie,
		);
		expect(deleted.status).toBe(200);
		expect(deleted.body.json.deleted).toBe(1);

		const auditRows = await lifecycle
			.domainDatabase!.select()
			.from(auditLog)
			.where(eq(auditLog.action, "media.delete"));
		expect(auditRows.length).toBeGreaterThanOrEqual(1);
	});

	test("handles HTTP byte-range edge cases while preserving auth, MIME, and CSP headers", async () => {
		expect(parseSingleByteRange(null, 10)).toEqual({ kind: "none" });
		expect(parseSingleByteRange("items=0-2", 10)).toEqual({ kind: "none" });
		expect(parseSingleByteRange("bytes=0-1, 3-4", 10)).toEqual({ kind: "none" });
		expect(parseSingleByteRange("bytes=0-0", 0)).toEqual({ kind: "invalid" });
		expect(parseSingleByteRange("bytes=-0", 10)).toEqual({ kind: "invalid" });
		expect(parseSingleByteRange("bytes=5-2", 10)).toEqual({ kind: "invalid" });
		expect(parseSingleByteRange("bytes=10-", 10)).toEqual({ kind: "invalid" });
		expect(parseSingleByteRange("bytes=2-99", 10)).toEqual({ end: 9, kind: "range", start: 2 });
		expect(parseSingleByteRange("bytes=-4", 10)).toEqual({ end: 9, kind: "range", start: 6 });

		const { app, lifecycle } = await createAppFixture();
		const payload = "0123456789abcdef";
		const stored = await lifecycle.media.store({
			bytes: new TextEncoder().encode(payload),
			kind: "image",
			mimeType: "image/png",
			source: "channel",
		});
		const empty = await lifecycle.media.store({
			bytes: new Uint8Array(),
			kind: "file",
			mimeType: "application/octet-stream",
			source: "channel",
		});

		const anonymous = await app.handle(new Request(`http://localhost/media/${stored.id}`));
		expect(anonymous.status).toBe(401);

		const cookie = await signInViaBetterAuth(app, "tsukaima", "correct-horse");

		const full = await app.handle(
			new Request(`http://localhost/media/${stored.id}`, { headers: { cookie } }),
		);
		expect(full.status).toBe(200);
		expect(full.headers.get("accept-ranges")).toBe("bytes");
		expect(full.headers.get("content-length")).toBe("16");
		expect(full.headers.get("content-security-policy")).toContain("sandbox");
		expect(full.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await full.text()).toBe(payload);

		const slice = await app.handle(
			new Request(`http://localhost/media/${stored.id}`, {
				headers: { cookie, range: "bytes=2-5" },
			}),
		);
		expect(slice.status).toBe(206);
		expect(slice.headers.get("accept-ranges")).toBe("bytes");
		expect(slice.headers.get("content-range")).toBe("bytes 2-5/16");
		expect(slice.headers.get("content-length")).toBe("4");
		expect(slice.headers.get("content-security-policy")).toContain("sandbox");
		expect(await slice.text()).toBe("2345");

		const suffix = await app.handle(
			new Request(`http://localhost/media/${stored.id}`, {
				headers: { cookie, range: "bytes=-4" },
			}),
		);
		expect(suffix.status).toBe(206);
		expect(suffix.headers.get("content-range")).toBe("bytes 12-15/16");
		expect(await suffix.text()).toBe("cdef");

		const unsatisfiable = await app.handle(
			new Request(`http://localhost/media/${stored.id}`, {
				headers: { cookie, range: "bytes=20-" },
			}),
		);
		expect(unsatisfiable.status).toBe(416);
		expect(unsatisfiable.headers.get("content-range")).toBe("bytes */16");

		const emptyRange = await app.handle(
			new Request(`http://localhost/media/${empty.id}`, {
				headers: { cookie, range: "bytes=0-0" },
			}),
		);
		expect(emptyRange.status).toBe(416);
		expect(emptyRange.headers.get("content-range")).toBe("bytes */0");
	});
});
