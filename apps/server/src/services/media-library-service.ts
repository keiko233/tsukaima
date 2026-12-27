import { and, desc, eq, exists, inArray, isNotNull, lt, or, sql, type SQL } from "drizzle-orm";
import type {
	MediaDeleteInput,
	MediaDeleteItemResult,
	MediaDeleteOutput,
	MediaDetail,
	MediaFacetsOutput,
	MediaItemSummary,
	MediaLibraryKind,
	MediaListInput,
	MediaListOutput,
	MediaOriginKind,
	MediaOriginRecord,
	MediaSetFavoriteInput,
	MediaSetFavoriteOutput,
	MediaUsageItem,
} from "@tsukaima/contracts";
import { media, mediaOrigins, messages, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { toMediaOriginRecord } from "./media-origin.ts";
import { findReferencedMedia, type MediaReferenceLocation } from "./media-references.ts";
import type { MediaService } from "./media-service.ts";

const DEFAULT_LIST_LIMIT = 40;
const MAX_LIST_LIMIT = 100;
const MAX_MODEL_FACETS = 50;
const MAX_MESSAGE_USAGES = 50;

export class MediaCursorError extends Error {
	constructor(message = "Invalid media pagination cursor") {
		super(message);
		this.name = "MediaCursorError";
	}
}

export class MediaNotFoundError extends Error {
	constructor(mediaId: string) {
		super(`Media not found: ${mediaId}`);
		this.name = "MediaNotFoundError";
	}
}

interface MediaCursorPayload {
	readonly createdAt: string;
	readonly id: string;
}

function encodeCursor(payload: MediaCursorPayload): string {
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): MediaCursorPayload {
	try {
		const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			typeof (parsed as { createdAt?: unknown }).createdAt !== "string" ||
			typeof (parsed as { id?: unknown }).id !== "string"
		) {
			throw new MediaCursorError();
		}
		const { createdAt, id } = parsed as { createdAt: string; id: string };
		if (createdAt.length === 0 || id.length === 0) {
			throw new MediaCursorError();
		}
		return { createdAt, id };
	} catch (error) {
		if (error instanceof MediaCursorError) throw error;
		throw new MediaCursorError();
	}
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/gu, "\\$&");
}

function usageKindForLocation(location: MediaReferenceLocation): MediaUsageItem["kind"] {
	if (location.source === "plugin") {
		if (location.table.includes("sticker")) return "sticker";
		if (location.table.includes("avatar")) return "avatar";
		return "plugin";
	}
	if (location.table === "messages") return "message";
	return "domain";
}

export interface MediaLibraryServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly media: () => Pick<MediaService, "deleteUnreferenced">;
	readonly pluginDatabaseDir: string;
}

export class MediaLibraryService {
	readonly #audit: MediaLibraryServiceOptions["audit"];
	readonly #database: MediaLibraryServiceOptions["database"];
	readonly #media: MediaLibraryServiceOptions["media"];
	readonly #pluginDatabaseDir: string;

	constructor(options: MediaLibraryServiceOptions) {
		this.#audit = options.audit;
		this.#database = options.database;
		this.#media = options.media;
		this.#pluginDatabaseDir = options.pluginDatabaseDir;
	}

	async list(input: MediaListInput = {}): Promise<MediaListOutput> {
		const database = this.#requireDatabase();
		const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, input?.limit ?? DEFAULT_LIST_LIMIT));
		const conditions: SQL[] = [];

		if (input?.kind !== undefined) {
			conditions.push(eq(media.kind, input.kind));
		}
		if (input?.favorite !== undefined) {
			conditions.push(eq(media.favorite, input.favorite ? 1 : 0));
		}

		const originConditions: SQL[] = [eq(mediaOrigins.mediaId, media.id)];
		let filterByOrigin = false;
		if (input?.origin !== undefined) {
			originConditions.push(eq(mediaOrigins.origin, input.origin));
			filterByOrigin = true;
		}
		if (input?.conversationId !== undefined) {
			originConditions.push(eq(mediaOrigins.conversationId, input.conversationId));
			filterByOrigin = true;
		}
		if (input?.model !== undefined) {
			originConditions.push(eq(mediaOrigins.model, input.model));
			filterByOrigin = true;
		}
		if (input?.query !== undefined) {
			const pattern = `%${escapeLike(input.query)}%`;
			originConditions.push(
				sql`${mediaOrigins.prompt} IS NOT NULL AND LOWER(${mediaOrigins.prompt}) LIKE LOWER(${pattern}) ESCAPE '\\'`,
			);
			filterByOrigin = true;
		}
		if (filterByOrigin) {
			conditions.push(
				exists(
					database
						.select({ id: mediaOrigins.id })
						.from(mediaOrigins)
						.where(and(...originConditions)),
				),
			);
		}

		if (input?.cursor !== undefined) {
			const cursor = decodeCursor(input.cursor);
			conditions.push(
				or(
					lt(media.createdAt, cursor.createdAt),
					and(eq(media.createdAt, cursor.createdAt), lt(media.id, cursor.id)),
				)!,
			);
		}

		const rows = await database
			.select()
			.from(media)
			.where(conditions.length > 0 ? and(...conditions) : undefined)
			.orderBy(desc(media.createdAt), desc(media.id))
			.limit(limit + 1);

		const hasMore = rows.length > limit;
		const pageRows = hasMore ? rows.slice(0, limit) : rows;
		const originsByMedia = await this.#loadOriginsFor(
			database,
			pageRows.map((row) => row.id),
		);
		const items = pageRows.map((row) => toMediaSummary(row, originsByMedia.get(row.id) ?? []));
		const lastRow = pageRows.at(-1);
		return {
			items,
			nextCursor:
				hasMore && lastRow !== undefined
					? encodeCursor({ createdAt: lastRow.createdAt, id: lastRow.id })
					: null,
		};
	}

	async facets(): Promise<MediaFacetsOutput> {
		const database = this.#requireDatabase();
		const [totals] = await database
			.select({
				favoriteCount: sql<number>`COALESCE(SUM(CASE WHEN ${media.favorite} = 1 THEN 1 ELSE 0 END), 0)`,
				totalBytes: sql<number>`COALESCE(SUM(${media.sizeBytes}), 0)`,
				totalCount: sql<number>`COUNT(*)`,
			})
			.from(media);

		const kindRows = await database
			.select({
				count: sql<number>`COUNT(*)`,
				kind: media.kind,
			})
			.from(media)
			.groupBy(media.kind);

		const byKind: Record<MediaLibraryKind, number> = {
			audio: 0,
			file: 0,
			image: 0,
			sticker: 0,
			video: 0,
		};
		for (const row of kindRows) {
			byKind[row.kind] = Number(row.count);
		}

		const originRows = await database
			.select({
				count: sql<number>`COUNT(DISTINCT ${mediaOrigins.mediaId})`,
				origin: mediaOrigins.origin,
			})
			.from(mediaOrigins)
			.groupBy(mediaOrigins.origin);

		const byOrigin: Record<MediaOriginKind, number> = {
			avatar: 0,
			device_screenshot: 0,
			generated: 0,
			outbound_file: 0,
			received: 0,
			uploaded: 0,
		};
		for (const row of originRows) {
			byOrigin[row.origin] = Number(row.count);
		}

		const modelRows = await database
			.select({
				count: sql<number>`COUNT(DISTINCT ${mediaOrigins.mediaId})`,
				model: mediaOrigins.model,
			})
			.from(mediaOrigins)
			.where(and(isNotNull(mediaOrigins.model), sql`${mediaOrigins.model} != ''`))
			.groupBy(mediaOrigins.model)
			.orderBy(desc(sql`COUNT(DISTINCT ${mediaOrigins.mediaId})`), mediaOrigins.model)
			.limit(MAX_MODEL_FACETS);

		return {
			byKind,
			byOrigin,
			favoriteCount: Number(totals?.favoriteCount ?? 0),
			models: modelRows
				.filter((row): row is { count: number; model: string } => row.model !== null)
				.map((row) => ({ count: Number(row.count), model: row.model })),
			totalBytes: Number(totals?.totalBytes ?? 0),
			totalCount: Number(totals?.totalCount ?? 0),
		};
	}

	async get(mediaId: string): Promise<MediaDetail | null> {
		const database = this.#requireDatabase();
		const [row] = await database.select().from(media).where(eq(media.id, mediaId)).limit(1);
		if (row === undefined) return null;

		const originRows = await database
			.select()
			.from(mediaOrigins)
			.where(eq(mediaOrigins.mediaId, row.id))
			.orderBy(desc(mediaOrigins.createdAt), desc(mediaOrigins.id));
		const originRecords = originRows.map(toMediaOriginRecord);
		const summary = toMediaSummary(row, originRecords);

		const locations: MediaReferenceLocation[] = [];
		const seenTables = new Set<string>();
		const referencedSet = await findReferencedMedia({
			candidates: [{ id: row.id, sha256: row.sha256 }],
			domain: database.$client,
			onLocation: (_id, location) => {
				const key = `${location.source}:${location.table}`;
				if (!seenTables.has(key)) {
					seenTables.add(key);
					locations.push(location);
				}
			},
			pluginDatabaseDir: this.#pluginDatabaseDir,
		});

		const usages: MediaUsageItem[] = [];
		if (locations.some((loc) => loc.source === "domain" && loc.table === "messages")) {
			const idPattern = `%${escapeLike(row.id)}%`;
			const shaPattern = `%${escapeLike(row.sha256)}%`;
			const messageRows = await database
				.select({
					conversationId: messages.conversationId,
					id: messages.id,
					partsJson: messages.partsJson,
					senderDisplayName: messages.senderDisplayName,
				})
				.from(messages)
				.where(
					or(
						sql`${messages.partsJson} LIKE ${idPattern} ESCAPE '\\'`,
						sql`${messages.partsJson} LIKE ${shaPattern} ESCAPE '\\'`,
					),
				)
				.orderBy(desc(messages.occurredAt))
				.limit(MAX_MESSAGE_USAGES);
			for (const msg of messageRows) {
				if (
					msg.partsJson !== null &&
					(msg.partsJson.includes(row.id) || msg.partsJson.includes(row.sha256))
				) {
					usages.push({
						conversationId: msg.conversationId,
						kind: "message",
						label: msg.senderDisplayName ?? null,
						recordId: msg.id,
						table: "messages",
					});
				}
			}
		}
		for (const location of locations) {
			if (location.source === "domain" && location.table === "messages") continue;
			usages.push({
				conversationId: null,
				kind: usageKindForLocation(location),
				label: null,
				recordId: null,
				table: location.table,
			});
		}

		return {
			...summary,
			originRecords,
			referenced: referencedSet.has(row.id),
			usages,
		};
	}

	async setFavorite(input: MediaSetFavoriteInput): Promise<MediaSetFavoriteOutput> {
		const database = this.#requireDatabase();
		const updated = await database
			.update(media)
			.set({ favorite: input.favorite ? 1 : 0 })
			.where(eq(media.id, input.mediaId))
			.returning({ favorite: media.favorite, id: media.id });
		const row = updated[0];
		if (row === undefined) {
			throw new MediaNotFoundError(input.mediaId);
		}
		return {
			favorite: row.favorite === 1,
			mediaId: row.id,
		};
	}

	async delete(input: MediaDeleteInput, actorId?: string): Promise<MediaDeleteOutput> {
		const database = this.#requireDatabase();
		const uniqueIds = Array.from(new Set(input.mediaIds));
		const foundRows = await database.select().from(media).where(inArray(media.id, uniqueIds));
		const byId = new Map(foundRows.map((row) => [row.id, row]));

		const allowMessageReferences = input.allowMessageReferences === true;
		const locationsByMedia = new Map<string, Set<string>>();
		const referenced =
			foundRows.length === 0
				? new Set<string>()
				: await findReferencedMedia({
						candidates: foundRows.map((row) => ({ id: row.id, sha256: row.sha256 })),
						domain: database.$client,
						onLocation: (id, location) => {
							const key = `${location.source}:${location.table}`;
							const bucket = locationsByMedia.get(id);
							if (bucket === undefined) {
								locationsByMedia.set(id, new Set([key]));
							} else {
								bucket.add(key);
							}
						},
						pluginDatabaseDir: this.#pluginDatabaseDir,
					});

		const mediaService = this.#media();
		const results: MediaDeleteItemResult[] = [];
		let deleted = 0;
		let failed = 0;
		let freedBytes = 0;
		let notFound = 0;
		let referencedCount = 0;
		const deletedIds: string[] = [];
		const referencedIds: string[] = [];

		for (const mediaId of uniqueIds) {
			const row = byId.get(mediaId);
			if (row === undefined) {
				notFound += 1;
				results.push({
					freedBytes: 0,
					mediaId,
					reason: "Media not found",
					referenceKind: null,
					status: "not_found",
				});
				continue;
			}
			if (referenced.has(mediaId)) {
				const locs = locationsByMedia.get(mediaId);
				const hasOtherReference =
					locs === undefined || [...locs].some((key) => key !== "domain:messages");
				if (!allowMessageReferences || hasOtherReference) {
					referencedCount += 1;
					referencedIds.push(mediaId);
					results.push({
						freedBytes: 0,
						mediaId,
						reason: hasOtherReference
							? "Media is still referenced by durable records"
							: "Media is referenced by chat messages",
						referenceKind: hasOtherReference ? "other" : "messages",
						status: "referenced",
					});
					continue;
				}
			}
			try {
				const removed = await mediaService.deleteUnreferenced({
					id: row.id,
					sha256: row.sha256,
				});
				if (!removed) {
					notFound += 1;
					results.push({
						freedBytes: 0,
						mediaId,
						reason: "Media not found",
						referenceKind: null,
						status: "not_found",
					});
					continue;
				}
				deleted += 1;
				freedBytes += row.sizeBytes;
				deletedIds.push(mediaId);
				results.push({
					freedBytes: row.sizeBytes,
					mediaId,
					reason: null,
					referenceKind: null,
					status: "deleted",
				});
			} catch (error) {
				failed += 1;
				results.push({
					freedBytes: 0,
					mediaId,
					reason: error instanceof Error ? error.message : String(error),
					referenceKind: null,
					status: "failed",
				});
			}
		}

		await this.#audit?.({
			action: "media.delete",
			...(actorId === undefined ? {} : { actorId }),
			actorKind: "user",
			payload: {
				allowMessageReferences,
				deleted,
				deletedIds,
				failed,
				freedBytes,
				notFound,
				referenced: referencedCount,
				referencedIds,
				requested: uniqueIds.length,
			},
			result: failed > 0 && deleted === 0 ? "failed" : "ok",
			targetKind: "media",
		});

		return {
			deleted,
			failed,
			freedBytes,
			notFound,
			referenced: referencedCount,
			results,
		};
	}

	async #loadOriginsFor(
		database: TsukaimaDatabase,
		mediaIds: readonly string[],
	): Promise<Map<string, MediaOriginRecord[]>> {
		const map = new Map<string, MediaOriginRecord[]>();
		if (mediaIds.length === 0) return map;
		const rows = await database
			.select()
			.from(mediaOrigins)
			.where(inArray(mediaOrigins.mediaId, [...mediaIds]))
			.orderBy(desc(mediaOrigins.createdAt), desc(mediaOrigins.id));
		for (const row of rows) {
			const bucket = map.get(row.mediaId);
			const record = toMediaOriginRecord(row);
			if (bucket === undefined) {
				map.set(row.mediaId, [record]);
			} else {
				bucket.push(record);
			}
		}
		return map;
	}

	#requireDatabase(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}
}

function toMediaSummary(
	row: typeof media.$inferSelect,
	originRecords: readonly MediaOriginRecord[],
): MediaItemSummary {
	const origins: MediaOriginKind[] = [];
	const seen = new Set<MediaOriginKind>();
	for (const record of originRecords) {
		if (!seen.has(record.origin)) {
			seen.add(record.origin);
			origins.push(record.origin);
		}
	}
	return {
		createdAt: row.createdAt,
		durationMs: row.durationMs,
		expiresAt: row.expiresAt,
		favorite: row.favorite === 1,
		height: row.height,
		id: row.id,
		kind: row.kind,
		latestOrigin: originRecords[0] ?? null,
		mimeType: row.mimeType,
		originCount: originRecords.length,
		origins,
		sha256: row.sha256,
		sizeBytes: row.sizeBytes,
		source: row.source,
		width: row.width,
	};
}
