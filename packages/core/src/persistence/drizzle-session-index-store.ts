import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type {
	SessionIndexEntry,
	SessionIndexKey,
	SessionIndexListOptions,
	SessionIndexPage,
	SessionIndexStore,
} from "@tanstack/ai-persistence";
import { harnessSessionIndex, type TsukaimaDatabase } from "@tsukaima/db";
import { nextRevision } from "./revision.ts";
import { inTransaction } from "./transaction.ts";

type Row = typeof harnessSessionIndex.$inferSelect;

/** `tenantId ?? ""` is the stored tenant: a key without one is in the default tenant. */
const tenantOf = (key: SessionIndexKey): string => key.tenantId ?? "";

function toEntry(row: Row): SessionIndexEntry {
	const entry: SessionIndexEntry = {
		createdAt: row.createdAt,
		members: JSON.parse(row.membersJson) as SessionIndexEntry["members"],
		...(row.tenantId === "" ? {} : { tenantId: row.tenantId }),
		threadId: row.threadId,
		updatedAt: row.updatedAt,
	};
	if (row.archived) entry.archived = true;
	if (row.harness !== null) entry.harness = row.harness;
	if (row.metadataJson !== null) entry.metadata = JSON.parse(row.metadataJson);
	if (row.parentThreadId !== null) entry.parentThreadId = row.parentThreadId;
	if (row.parentToolCallId !== null) entry.parentToolCallId = row.parentToolCallId;
	if (row.pinned) entry.pinned = true;
	if (row.title !== null) entry.title = row.title;
	if (row.usageJson !== null) entry.usage = JSON.parse(row.usageJson);
	return entry;
}

/** `updatedAt:threadId`, the position of the last entry of a page. */
function parseCursor(cursor: string): { updatedAt: number; threadId: string } {
	const split = cursor.indexOf(":");
	const updatedAt = Number(cursor.slice(0, split));
	if (split <= 0 || !Number.isFinite(updatedAt)) {
		throw new Error(`Invalid session index cursor: ${cursor}`);
	}
	return { threadId: cursor.slice(split + 1), updatedAt };
}

/** The list filters that have no index column: member, title search, and metadata. */
function matchesFilters(entry: SessionIndexEntry, options: SessionIndexListOptions): boolean {
	if (options.memberId !== undefined) {
		if (!entry.members.some((member) => member.userId === options.memberId)) return false;
	}
	if (options.search !== undefined && options.search.length > 0) {
		if (!entry.title?.toLowerCase().includes(options.search.toLowerCase())) return false;
	}
	for (const [key, value] of Object.entries(options.metadata ?? {})) {
		if (entry.metadata?.[key] !== value) return false;
	}
	return true;
}

function keyOf(key: SessionIndexKey) {
	return and(
		eq(harnessSessionIndex.tenantId, tenantOf(key)),
		eq(harnessSessionIndex.threadId, key.threadId),
	);
}

/**
 * Drizzle/SQLite `SessionIndexStore` over `harness_session_index`. Every write gets a new
 * revision from {@link nextRevision}; a deleted-then-recreated key never reuses one.
 */
export function createDrizzleSessionIndexStore(database: TsukaimaDatabase): SessionIndexStore {
	const write = async (entry: SessionIndexEntry): Promise<string> => {
		const tenantId = tenantOf(entry);
		const revision = nextRevision(database);
		const values = {
			archived: entry.archived === true,
			createdAt: entry.createdAt,
			harness: entry.harness ?? null,
			membersJson: JSON.stringify(entry.members),
			metadataJson: entry.metadata === undefined ? null : JSON.stringify(entry.metadata),
			parentThreadId: entry.parentThreadId ?? null,
			parentToolCallId: entry.parentToolCallId ?? null,
			pinned: entry.pinned === true,
			revision,
			title: entry.title ?? null,
			updatedAt: entry.updatedAt,
			usageJson: entry.usage === undefined ? null : JSON.stringify(entry.usage),
		};
		await database
			.insert(harnessSessionIndex)
			.values({ tenantId, threadId: entry.threadId, ...values })
			.onConflictDoUpdate({
				set: values,
				target: [harnessSessionIndex.tenantId, harnessSessionIndex.threadId],
			});
		return revision;
	};

	return {
		async get(key) {
			const [row] = await database.select().from(harnessSessionIndex).where(keyOf(key)).limit(1);
			return row === undefined ? undefined : toEntry(row);
		},
		async getVersioned(key) {
			const [row] = await database.select().from(harnessSessionIndex).where(keyOf(key)).limit(1);
			return row === undefined ? undefined : { entry: toEntry(row), revision: row.revision };
		},
		async upsert(entry) {
			await write(entry);
		},
		async upsertIf({ entry, revision }) {
			// SQLite serializes writers, so the read-compare-write cannot interleave with another host.
			return await inTransaction(database, async () => {
				const current = await this.getVersioned(entry);
				if ((current?.revision ?? null) !== revision) {
					return { ok: false, reason: "conflict" as const };
				}
				return { ok: true, revision: await write(entry) };
			});
		},
		async list(options: SessionIndexListOptions = {}): Promise<SessionIndexPage> {
			const tenantId = options.tenantId ?? "";
			const conditions = [eq(harnessSessionIndex.tenantId, tenantId)];
			if (options.withArchived !== true) {
				conditions.push(eq(harnessSessionIndex.archived, false));
			}
			if (options.parentThreadId === null) {
				conditions.push(isNull(harnessSessionIndex.parentThreadId));
			} else if (options.parentThreadId !== undefined) {
				conditions.push(eq(harnessSessionIndex.parentThreadId, options.parentThreadId));
			}
			if (options.harness !== undefined) {
				conditions.push(eq(harnessSessionIndex.harness, options.harness));
			}
			const after = options.cursor === undefined ? undefined : parseCursor(options.cursor);
			if (after !== undefined) {
				// Strictly after the cursor in `updatedAt DESC, threadId ASC` order.
				conditions.push(
					or(
						sql`${harnessSessionIndex.updatedAt} < ${after.updatedAt}`,
						and(
							eq(harnessSessionIndex.updatedAt, after.updatedAt),
							sql`${harnessSessionIndex.threadId} > ${after.threadId}`,
						),
					) ?? sql`false`,
				);
			}
			const rows = await database
				.select()
				.from(harnessSessionIndex)
				.where(and(...conditions))
				.orderBy(desc(harnessSessionIndex.updatedAt), asc(harnessSessionIndex.threadId));
			const matching = rows.map(toEntry).filter((entry) => matchesFilters(entry, options));
			const limit = options.limit;
			const page = limit === undefined ? matching : matching.slice(0, limit);
			const last = page.at(-1);
			if (limit !== undefined && matching.length > limit && last !== undefined) {
				return {
					entries: page,
					cursor: `${last.updatedAt}:${last.threadId}`,
					truncated: true,
				};
			}
			return { entries: page };
		},
		async delete(key) {
			await database.delete(harnessSessionIndex).where(keyOf(key));
		},
	};
}
