import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, isNotNull, lte } from "drizzle-orm";
import type { MessagePart } from "@tsukaima/contracts";
import { media, type TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import {
	DOCUMENT_MEDIA_CONTENT_TYPES,
	DEFAULT_MEDIA_FETCH_POLICY,
	fetchGuardedMedia,
	type MediaDnsResolver,
	type MediaFetchPolicy,
	type MediaFetchTransport,
} from "./media-fetch-guard.ts";
import { insertMediaOrigin, type MediaOriginInput } from "./media-origin.ts";

export type { MediaOriginInput } from "./media-origin.ts";

export type MediaKind = "image" | "sticker" | "audio" | "video" | "file";
export type MediaSource = "channel" | "webui" | "migration" | "generated";

export interface MediaStoreInput {
	readonly bytes: Uint8Array;
	readonly durationMs?: number;
	/**
	 * ISO time after which an unused row may be deleted. Leave it out to keep the media
	 * permanently; storing the same bytes without an expiry also removes an existing one.
	 */
	readonly expiresAt?: string;
	readonly height?: number;
	readonly kind: MediaKind;
	readonly metadata?: unknown;
	readonly mimeType?: string;
	readonly origin?: MediaOriginInput | undefined;
	readonly source: MediaSource;
	readonly sourceUrl?: string;
	readonly width?: number;
}

export interface StoredMedia {
	readonly createdAt: string;
	readonly durationMs: number | null;
	readonly expiresAt: string | null;
	readonly favorite: boolean;
	readonly height: number | null;
	readonly id: string;
	readonly kind: MediaKind;
	readonly metadataJson: string | null;
	readonly mimeType: string;
	readonly sha256: string;
	readonly sizeBytes: number;
	readonly source: MediaSource;
	readonly sourceUrl: string | null;
	readonly width: number | null;
}

/** Video responses NapCat/CDNs return; octet-stream is sniffed/followed by kind. */
const VIDEO_MEDIA_CONTENT_TYPES: readonly string[] = [
	"application/octet-stream",
	"video/mp4",
	"video/quicktime",
	"video/webm",
	"video/x-matroska",
];

/** Voice/audio responses NapCat/CDNs return; octet-stream is common for voice clips. */
const AUDIO_MEDIA_CONTENT_TYPES: readonly string[] = [
	"application/octet-stream",
	"audio/aac",
	"audio/amr",
	"audio/flac",
	"audio/m4a",
	"audio/mp3",
	"audio/mp4",
	"audio/mpeg",
	"audio/ogg",
	"audio/opus",
	"audio/silk",
	"audio/wav",
	"audio/webm",
	"audio/x-m4a",
	"audio/x-wav",
];

const DEFAULT_MIME: Record<MediaKind, string> = {
	audio: "audio/ogg",
	file: "application/octet-stream",
	image: "image/png",
	sticker: "image/png",
	video: "video/mp4",
};

const normalizeBytes = (value: Uint8Array): Buffer =>
	value instanceof Buffer ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);

export function sniffImageMime(bytes: Uint8Array): string | undefined {
	if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		bytes.byteLength >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (
		bytes.byteLength >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	return undefined;
}

/**
 * Sniff common video container headers so channel uploads labeled `application/octet-stream`
 * (such as QQ/NapCat video downloads) are stored and staged with an accurate video MIME type.
 */
export function sniffVideoMime(bytes: Uint8Array): string | undefined {
	if (
		bytes.byteLength >= 12 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	) {
		if (bytes[8] === 0x71 && bytes[9] === 0x74 && bytes[10] === 0x20 && bytes[11] === 0x20) {
			return "video/quicktime";
		}
		return "video/mp4";
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x1a &&
		bytes[1] === 0x45 &&
		bytes[2] === 0xdf &&
		bytes[3] === 0xa3
	) {
		const header = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 64))).toString(
			"latin1",
		);
		return header.includes("webm") ? "video/webm" : "video/x-matroska";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x41 &&
		bytes[9] === 0x56 &&
		bytes[10] === 0x49 &&
		bytes[11] === 0x20
	) {
		return "video/x-msvideo";
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x46 &&
		bytes[1] === 0x4c &&
		bytes[2] === 0x56 &&
		bytes[3] === 0x01
	) {
		return "video/x-flv";
	}
	return undefined;
}

export function sniffAudioMime(bytes: Uint8Array): string | undefined {
	if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x41 &&
		bytes[10] === 0x56 &&
		bytes[11] === 0x45
	) {
		return "audio/wav";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	) {
		return "audio/mp4";
	}
	if (
		bytes.byteLength >= 5 &&
		bytes[0] === 0x23 &&
		bytes[1] === 0x21 &&
		bytes[2] === 0x41 &&
		bytes[3] === 0x4d &&
		bytes[4] === 0x52
	) {
		return "audio/amr";
	}
	if (bytes.byteLength >= 4) {
		if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
			return "audio/ogg";
		}
		if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
			return "audio/flac";
		}
		if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
			return "audio/webm";
		}
	}
	if (bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
		return "audio/mpeg";
	}
	if (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
		return "audio/mpeg";
	}
	return undefined;
}

export function sniffMimeForKind(kind: MediaKind, bytes: Uint8Array): string | undefined {
	if (kind === "image" || kind === "sticker") return sniffImageMime(bytes);
	if (kind === "video") return sniffVideoMime(bytes);
	if (kind === "audio") return sniffAudioMime(bytes);
	return undefined;
}

/**
 * Content-addressed media store. Bytes live once at `<dataDir>/blobs/<sha256>` and the domain
 * `media` row carries the canonical metadata. Re-ingesting identical bytes returns the
 * existing row without writing the blob again.
 */
export class MediaService {
	readonly #blobsDir: string;
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #fetchPolicy: Partial<MediaFetchPolicy>;
	readonly #resolve: MediaDnsResolver | undefined;
	readonly #transport: MediaFetchTransport | undefined;
	readonly #logger: Logger | undefined;
	/** Serializes storing and expiring the same bytes, so a new row never loses its blob. */
	readonly #blobLocks = new Map<string, Promise<unknown>>();

	constructor(options: {
		readonly blobsDir: string;
		readonly database: () => TsukaimaDatabase | undefined;
		/** Overrides the default public-destination/size/content-type guard. */
		readonly fetchPolicy?: Partial<MediaFetchPolicy>;
		/** Hosts explicitly trusted to resolve privately (a local channel sidecar). */
		readonly allowedPrivateHosts?: readonly string[];
		/** Test/embedding seams; production uses the pinned socket transport and system DNS. */
		readonly resolve?: MediaDnsResolver;
		readonly transport?: MediaFetchTransport;
		readonly logger?: Logger;
	}) {
		this.#blobsDir = options.blobsDir;
		this.#database = options.database;
		this.#fetchPolicy = options.fetchPolicy ?? DEFAULT_MEDIA_FETCH_POLICY;
		this.#fetchPolicy = {
			...this.#fetchPolicy,
			...(options.allowedPrivateHosts === undefined
				? {}
				: { allowedPrivateHosts: options.allowedPrivateHosts }),
		};
		this.#resolve = options.resolve;
		this.#transport = options.transport;
		this.#logger = options.logger?.child("tsukaima::server::media");
	}

	get blobsDir(): string {
		return this.#blobsDir;
	}

	async store(input: MediaStoreInput): Promise<StoredMedia> {
		const bytes = normalizeBytes(input.bytes);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		return await this.#withBlobLock(sha256, () => this.#store(input, bytes, sha256));
	}

	async #store(input: MediaStoreInput, bytes: Buffer, sha256: string): Promise<StoredMedia> {
		const database = this.#requireDatabase();
		const existing = await this.findBySha(sha256);
		if (existing !== undefined) {
			await this.#ensureBlob(sha256, bytes);
			const metadataJson =
				mergeMediaConversationMetadata(existing.metadataJson, input.metadata) ??
				existing.metadataJson;
			const expiresAt = laterExpiry(existing.expiresAt, input.expiresAt ?? null);
			if (metadataJson !== existing.metadataJson || expiresAt !== existing.expiresAt) {
				await database
					.update(media)
					.set({ expiresAt, metadataJson })
					.where(eq(media.id, existing.id));
			}
			if (input.origin !== undefined) {
				await insertMediaOrigin(database, existing.id, input.origin);
			}
			return { ...existing, expiresAt, metadataJson };
		}
		const id = randomUUID();
		const createdAt = new Date().toISOString();
		const mimeType = input.mimeType ?? DEFAULT_MIME[input.kind];
		// Write the blob before publishing the row. Readers find media by row and then open its
		// content-addressed path, so a row must never be visible while its bytes are still queued.
		await this.#ensureBlob(sha256, bytes);
		await database.insert(media).values({
			createdAt,
			...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
			...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
			...(input.height === undefined ? {} : { height: input.height }),
			id,
			kind: input.kind,
			...(input.metadata === undefined ? {} : { metadataJson: JSON.stringify(input.metadata) }),
			mimeType,
			sha256,
			sizeBytes: bytes.byteLength,
			source: input.source,
			...(input.sourceUrl === undefined ? {} : { sourceUrl: input.sourceUrl }),
			...(input.width === undefined ? {} : { width: input.width }),
		});
		if (input.origin !== undefined) {
			await insertMediaOrigin(database, id, input.origin);
		}
		const stored = await this.findById(id);
		if (stored === undefined) throw new Error("Failed to persist media row");
		this.#logger?.debug("media stored", {
			bytes: stored.sizeBytes,
			kind: stored.kind,
			mediaId: stored.id,
		});
		return stored;
	}

	async storeBase64(base64: string, input: Omit<MediaStoreInput, "bytes">): Promise<StoredMedia> {
		const value = base64.includes(",") ? base64.slice(base64.indexOf(",") + 1) : base64;
		return this.store({ ...input, bytes: Buffer.from(value, "base64") });
	}

	/**
	 * Store bytes supplied by a channel. Content sniffing wins over the declared type for the same
	 * reason as `storeFromUrl`: NapCat often labels images as `application/octet-stream`. Sniffing
	 * is image-only, so a voice clip or video whose leading bytes happen to look like an image
	 * header is never relabelled as a picture.
	 */
	async storeFetchedBytes(
		bytes: Uint8Array,
		input: Omit<MediaStoreInput, "bytes">,
	): Promise<StoredMedia> {
		const sniffed = sniffMimeForKind(input.kind, bytes);
		return this.store({
			...input,
			bytes,
			...(sniffed === undefined ? {} : { mimeType: sniffed }),
		});
	}

	async storeFromUrl(
		url: string,
		input: Omit<MediaStoreInput, "bytes" | "sourceUrl">,
	): Promise<StoredMedia> {
		// Inbound URLs are attacker-controlled. Public-destination, redirect, size, and content
		// type checks live in the guard; a failure means the part stays a placeholder. Video parts
		// get a video MIME allowlist on the exact same DNS-pinned fetch guard, and audio parts an
		// audio one.
		const policy =
			input.kind === "video"
				? { ...this.#fetchPolicy, allowedContentTypes: VIDEO_MEDIA_CONTENT_TYPES }
				: input.kind === "audio"
					? { ...this.#fetchPolicy, allowedContentTypes: AUDIO_MEDIA_CONTENT_TYPES }
					: input.kind === "file"
						? {
								...this.#fetchPolicy,
								allowedContentTypes: DOCUMENT_MEDIA_CONTENT_TYPES,
								mode: "document" as const,
							}
						: this.#fetchPolicy;
		const fetched = await fetchGuardedMedia(url, {
			policy,
			...(this.#resolve === undefined ? {} : { resolve: this.#resolve }),
			...(this.#transport === undefined ? {} : { transport: this.#transport }),
		});
		const bytes = fetched.bytes;
		const sniffed = sniffMimeForKind(input.kind, bytes);
		// Trust content sniffing over a declared type; fall back to the validated response type.
		const mimeType = sniffed ?? fetched.mimeType;
		return this.store({
			...input,
			bytes,
			...(mimeType === undefined ? {} : { mimeType }),
			sourceUrl: fetched.finalUrl,
		});
	}

	async findBySha(sha256: string): Promise<StoredMedia | undefined> {
		const database = this.#requireDatabase();
		const [row] = await database.select().from(media).where(eq(media.sha256, sha256)).limit(1);
		return row === undefined ? undefined : toStoredMedia(row);
	}

	async findById(mediaId: string): Promise<StoredMedia | undefined> {
		const database = this.#requireDatabase();
		const [row] = await database.select().from(media).where(eq(media.id, mediaId)).limit(1);
		return row === undefined ? undefined : toStoredMedia(row);
	}

	/** Non-favorite media whose expiry has passed, whether or not something still uses it. */
	async listExpired(nowMs: number): Promise<StoredMedia[]> {
		const rows = await this.#requireDatabase()
			.select()
			.from(media)
			.where(
				and(
					eq(media.favorite, 0),
					isNotNull(media.expiresAt),
					lte(media.expiresAt, new Date(nowMs).toISOString()),
				),
			);
		return rows.map(toStoredMedia);
	}

	/** Remove the expiry, which keeps the media permanently. */
	async keep(mediaId: string): Promise<void> {
		await this.#requireDatabase()
			.update(media)
			.set({ expiresAt: null })
			.where(eq(media.id, mediaId));
	}

	/** Append a provenance origin row without altering or re-storing the underlying blob. */
	async recordOrigin(mediaId: string, origin: MediaOriginInput): Promise<void> {
		await insertMediaOrigin(this.#requireDatabase(), mediaId, origin);
	}

	/**
	 * Delete an unreferenced row and remove its blob when no other row shares the sha256.
	 * Serialized with `store()` and `deleteExpired()` via the per-sha256 lock.
	 */
	async deleteUnreferenced(stored: Pick<StoredMedia, "id" | "sha256">): Promise<boolean> {
		const { id, sha256 } = stored;
		return await this.#withBlobLock(sha256, async () => {
			const removed = await this.#requireDatabase()
				.delete(media)
				.where(eq(media.id, id))
				.returning({ id: media.id });
			if (removed.length === 0) return false;
			if ((await this.findBySha(sha256)) === undefined) {
				await rm(this.blobPath(sha256), { force: true });
			}
			return true;
		});
	}

	/**
	 * Delete an expired non-favorite row and its blob. Returns `false` without deleting when the
	 * expiry changed or the row was favorited since `stored` was read.
	 */
	async deleteExpired(stored: StoredMedia): Promise<boolean> {
		const { expiresAt, id, sha256 } = stored;
		if (expiresAt === null) return false;
		return await this.#withBlobLock(sha256, async () => {
			const removed = await this.#requireDatabase()
				.delete(media)
				.where(and(eq(media.id, id), eq(media.expiresAt, expiresAt), eq(media.favorite, 0)))
				.returning({ id: media.id });
			if (removed.length === 0) return false;
			if ((await this.findBySha(sha256)) === undefined) {
				await rm(this.blobPath(sha256), { force: true });
			}
			return true;
		});
	}

	blobPath(sha256: string): string {
		if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error("Invalid media sha256");
		return join(this.#blobsDir, sha256);
	}

	async readBytes(sha256: string): Promise<Uint8Array> {
		return readFile(this.blobPath(sha256));
	}

	/** Attach the canonical media reference to a core message part. */
	reference(part: MessagePart, stored: StoredMedia): MessagePart {
		if (part.type === "text" || part.type === "mention" || part.type === "channel-native") {
			return part;
		}
		return {
			...part,
			mediaId: stored.id,
			mimeType: part.mimeType ?? stored.mimeType,
			sha256: stored.sha256,
			sizeBytes: part.sizeBytes ?? stored.sizeBytes,
			...(stored.sourceUrl === null || part.sourceUrl !== undefined
				? {}
				: { sourceUrl: stored.sourceUrl }),
			...(stored.width === null || part.type === "audio" || part.type === "file"
				? {}
				: { width: part.width ?? stored.width }),
			...(stored.height === null || part.type === "audio" || part.type === "file"
				? {}
				: { height: part.height ?? stored.height }),
			...(stored.durationMs === null || (part.type !== "audio" && part.type !== "video")
				? {}
				: { durationMs: part.durationMs ?? stored.durationMs }),
		};
	}

	async #withBlobLock<T>(sha256: string, task: () => Promise<T>): Promise<T> {
		const previous = this.#blobLocks.get(sha256) ?? Promise.resolve();
		const current = previous.then(task, task);
		this.#blobLocks.set(sha256, current);
		try {
			return await current;
		} finally {
			if (this.#blobLocks.get(sha256) === current) this.#blobLocks.delete(sha256);
		}
	}

	async #ensureBlob(sha256: string, bytes: Buffer): Promise<void> {
		await mkdir(this.#blobsDir, { recursive: true });
		const target = this.blobPath(sha256);
		try {
			const existing = await stat(target);
			if (existing.size === bytes.byteLength) return;
		} catch {}
		const temporary = `${target}.${randomUUID()}.tmp`;
		await writeFile(temporary, bytes);
		await rename(temporary, target);
	}

	#requireDatabase(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}
}

/** The longer-lived of two expiries, where `null` means permanent. */
function laterExpiry(left: string | null, right: string | null): string | null {
	if (left === null || right === null) return null;
	return left > right ? left : right;
}

function toStoredMedia(row: typeof media.$inferSelect): StoredMedia {
	return {
		createdAt: row.createdAt,
		durationMs: row.durationMs,
		expiresAt: row.expiresAt,
		favorite: row.favorite === 1,
		height: row.height,
		id: row.id,
		kind: row.kind,
		metadataJson: row.metadataJson,
		mimeType: row.mimeType,
		sha256: row.sha256,
		sizeBytes: row.sizeBytes,
		source: row.source,
		sourceUrl: row.sourceUrl,
		width: row.width,
	};
}

function mergeMediaConversationMetadata(
	existingJson: string | null,
	incomingMetadata: unknown,
): string | undefined {
	if (
		typeof incomingMetadata !== "object" ||
		incomingMetadata === null ||
		Array.isArray(incomingMetadata)
	) {
		return undefined;
	}
	const incoming = incomingMetadata as Record<string, unknown>;
	const convId =
		typeof incoming.conversationId === "string" && incoming.conversationId.trim().length > 0
			? incoming.conversationId.trim()
			: undefined;
	if (convId === undefined) return undefined;
	let base: Record<string, unknown> = {};
	if (existingJson !== null) {
		try {
			const parsed = JSON.parse(existingJson) as unknown;
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				base = { ...(parsed as Record<string, unknown>) };
			}
		} catch {}
	}
	const existingIds = Array.isArray(base.conversationIds)
		? base.conversationIds.filter((item): item is string => typeof item === "string")
		: typeof base.conversationId === "string"
			? [base.conversationId]
			: [];
	if (existingIds.includes(convId)) return existingJson ?? undefined;
	const nextIds = [...existingIds, convId].slice(-32);
	return JSON.stringify({
		...incoming,
		...base,
		conversationIds: nextIds,
	});
}
