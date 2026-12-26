import { and, asc, eq, gt, inArray, lt } from "drizzle-orm";
import {
	LogConflictError,
	LogTruncatedError,
	NO_OWNER_EPOCH,
	OwnershipLostError,
	type LogEntry,
	type LogRecord,
	type LogStore,
	type OfferedInput,
	type OfferResult,
	type OrphanedLog,
} from "@tanstack/ai-persistence";
import {
	harnessHosts,
	harnessLogEntries,
	harnessLogOffers,
	harnessLogs,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
	stripSnapshotStateInlineMedia,
} from "./inline-media-strip.ts";
import { inTransaction } from "./transaction.ts";

export interface DrizzleLogStoreOptions {
	/** The store clock, in epoch milliseconds. Defaults to `Date.now`. */
	readonly now?: () => number;
	/**
	 * Minimum inline base64 payload size (in bytes) to strip into a compact text placeholder when
	 * persisting settled history in `putSnapshot`. Active in-flight turns (`pending`, `applied`, and
	 * `joined`-into-active inputs/messages) retain inline media for crash recovery.
	 * Defaults to `DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES` (16 KiB). Pass `false` to disable.
	 */
	readonly stripSnapshotInlineMediaBytes?: number | false;
}

type LogRow = typeof harnessLogs.$inferSelect;
type OfferRow = typeof harnessLogOffers.$inferSelect;

/**
 * Push listeners of every store instance that shares one SQLite database file. Two connections
 * to the same file in one process notify each other. A host in another process is not pushed to:
 * it finds work through `listLogsWithoutOwner`.
 */
interface ListenerRegistry {
	readonly instances: Set<Map<string, Set<() => void>>>;
}

const registryByClient = new WeakMap<object, ListenerRegistry>();
const registryByFile = new Map<string, ListenerRegistry>();

function databaseFile(database: TsukaimaDatabase): string | undefined {
	// bun:sqlite keeps the opened path on `filename`; `:memory:` databases share nothing.
	const filename: unknown = (database.$client as unknown as { filename?: string }).filename;
	return typeof filename === "string" && filename.length > 0 && filename !== ":memory:"
		? filename
		: undefined;
}

function registryFor(database: TsukaimaDatabase): ListenerRegistry {
	const client = database.$client;
	const existing = registryByClient.get(client);
	if (existing !== undefined) return existing;
	const file = databaseFile(database);
	const shared = file === undefined ? undefined : registryByFile.get(file);
	if (shared !== undefined) {
		registryByClient.set(client, shared);
		return shared;
	}
	const registry: ListenerRegistry = { instances: new Set() };
	registryByClient.set(client, registry);
	if (file !== undefined) registryByFile.set(file, registry);
	return registry;
}

/**
 * Single-pass JSON serialization using JSC's native replacer-free fast stringifier. Preserves
 * `JSON.stringify` normalization (`toJSON`, `undefined` pruning) and throws on non-JSON,
 * top-level `undefined`/function/symbol, `BigInt`, or circular values without an intermediate
 * `JSON.parse` clone.
 */
function serializeJson(value: unknown): string {
	const serialized = JSON.stringify(value);
	if (typeof serialized !== "string") {
		throw new TypeError("Value is not JSON-serializable.");
	}
	return serialized;
}

function resolveSnapshotStripThreshold(option: number | false | undefined): number | undefined {
	if (option === false) return undefined;
	if (option === undefined) return DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES;
	if (!Number.isFinite(option) || option <= 0) {
		throw new RangeError(
			`stripSnapshotInlineMediaBytes must be false or a finite number > 0, got ${option}.`,
		);
	}
	return Math.floor(option);
}

function assertMs(name: string, value: number, allowZero: boolean): void {
	const ok = allowZero ? value >= 0 : value > 0;
	if (!Number.isFinite(value) || !ok) {
		throw new RangeError(
			`${name} must be ${allowZero ? "0 or more" : "more than 0"}, got ${value}.`,
		);
	}
}

async function readLog(database: TsukaimaDatabase, logId: string): Promise<LogRow | undefined> {
	const [row] = await database
		.select()
		.from(harnessLogs)
		.where(eq(harnessLogs.logId, logId))
		.limit(1);
	return row;
}

/**
 * Whether `epoch` may append to the log. An acquired log needs the current epoch and an owner
 * that did not release it. A log that no host acquired needs `NO_OWNER_EPOCH`. A deleted log
 * refuses every epoch until the next `acquireOwnership`.
 */
function canWrite(row: LogRow | undefined, epoch: number): boolean {
	if (row === undefined) return epoch === NO_OWNER_EPOCH;
	if (row.deleted) return false;
	if (row.ownerId === null) return row.epoch === NO_OWNER_EPOCH && epoch === NO_OWNER_EPOCH;
	return row.epoch === epoch && !row.released;
}

async function hostIsAlive(database: TsukaimaDatabase, hostId: string, now: number) {
	const [host] = await database
		.select({ expiresAt: harnessHosts.expiresAt })
		.from(harnessHosts)
		.where(eq(harnessHosts.hostId, hostId))
		.limit(1);
	return host !== undefined && host.expiresAt > now;
}

/** True when the log is pinned to another host whose heartbeat is still alive. */
async function pinnedElsewhere(
	database: TsukaimaDatabase,
	pin: string | null,
	affinity: string | undefined,
	now: number,
): Promise<boolean> {
	if (pin === null || pin === affinity) return false;
	return await hostIsAlive(database, pin, now);
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Why a log has work without a live owner, and when it became due. The first reason that
 * applies wins: `expired`, then `offered`, then `wake`.
 */
async function orphanOf(
	database: TsukaimaDatabase,
	row: Pick<LogRow, "expiresAt" | "harness" | "logId" | "ownerId" | "released" | "wakeAt">,
	now: number,
): Promise<{ dueAt: number; orphan: OrphanedLog } | undefined> {
	const found = (reason: OrphanedLog["reason"], harness: string | null, dueAt: number) =>
		harness === null ? undefined : { dueAt, orphan: { harness, logId: row.logId, reason } };
	if (!row.released) {
		return (row.expiresAt ?? 0) <= now
			? found("expired", row.harness, row.expiresAt ?? 0)
			: undefined;
	}
	const [offer] = await database
		.select({ offeredAt: harnessLogOffers.offeredAt })
		.from(harnessLogOffers)
		.where(and(eq(harnessLogOffers.logId, row.logId), eq(harnessLogOffers.consumed, false)))
		.orderBy(harnessLogOffers.offerOrder)
		.limit(1);
	if (offer !== undefined) return found("offered", row.harness, offer.offeredAt);
	const wakeAt = row.wakeAt;
	if (wakeAt !== null && wakeAt <= now) return found("wake", row.harness, wakeAt);
	return undefined;
}

/**
 * Drizzle/SQLite `LogStore` over the `harness_logs`, `harness_log_entries`, `harness_log_offers`,
 * and `harness_hosts` tables of `domain.sqlite`.
 *
 * Every fenced write runs in one `BEGIN IMMEDIATE` transaction, so a refused check (ownership,
 * position, a consumed offer, a record that cannot become JSON) leaves the log unchanged.
 * `deleteLog` keeps the `harness_logs` row and its `epoch`, so the epoch never goes down.
 */
export function createDrizzleLogStore(
	database: TsukaimaDatabase,
	options: DrizzleLogStoreOptions = {},
): LogStore {
	const now = options.now ?? (() => Date.now());
	const snapshotStripMinBytes = resolveSnapshotStripThreshold(
		options.stripSnapshotInlineMediaBytes,
	);
	const registry = registryFor(database);
	const listeners = new Map<string, Set<() => void>>();
	registry.instances.add(listeners);
	const transaction = <T>(work: () => Promise<T>) => inTransaction(database, work);

	const notify = (logId: string): void => {
		const calls = [...registry.instances].flatMap((instance) => [...(instance.get(logId) ?? [])]);
		for (const listener of calls) {
			try {
				listener();
			} catch (error) {
				console.error("[tsukaima-persistence] log listener failed", error);
			}
		}
	};

	const pendingOffers = async (logId: string): Promise<OfferRow[]> =>
		await database
			.select()
			.from(harnessLogOffers)
			.where(and(eq(harnessLogOffers.logId, logId), eq(harnessLogOffers.consumed, false)))
			.orderBy(harnessLogOffers.offerOrder);

	return {
		async append({ logId, seq, epoch, records, consumes = [] }) {
			if (records.length === 0 && consumes.length === 0) return;
			await transaction(async () => {
				const row = await readLog(database, logId);
				if (!canWrite(row, epoch)) throw new OwnershipLostError(logId, epoch);
				const head = row?.headSeq ?? 0;
				if (seq !== head + 1) throw new LogConflictError(logId, seq);
				for (const inputId of consumes) {
					const [offer] = await database
						.select({ consumed: harnessLogOffers.consumed })
						.from(harnessLogOffers)
						.where(and(eq(harnessLogOffers.logId, logId), eq(harnessLogOffers.inputId, inputId)))
						.limit(1);
					if (offer === undefined || offer.consumed) {
						throw new TypeError(
							`Input ${JSON.stringify(inputId)} is not a pending offer of log ${JSON.stringify(logId)}.`,
						);
					}
				}
				const serializedRecords = records.map((record) => serializeJson(record));
				const at = now();
				const headSeq = seq + serializedRecords.length - 1;
				if (row === undefined) {
					await database.insert(harnessLogs).values({
						headSeq,
						logId,
						updatedAt: at,
					});
				} else {
					await database
						.update(harnessLogs)
						.set({ headSeq, updatedAt: at })
						.where(eq(harnessLogs.logId, logId));
				}
				if (serializedRecords.length > 0) {
					await database.insert(harnessLogEntries).values(
						serializedRecords.map((recordJson, index) => ({
							logId,
							recordJson,
							seq: seq + index,
						})),
					);
				}
				if (consumes.length > 0) {
					await database
						.update(harnessLogOffers)
						.set({ consumed: true })
						.where(
							and(
								eq(harnessLogOffers.logId, logId),
								inArray(harnessLogOffers.inputId, [...consumes]),
							),
						);
				}
			});
			notify(logId);
		},
		async read({ logId, after = 0, limit }) {
			const firstSeq = (await readLog(database, logId))?.firstSeq ?? 1;
			if (after < firstSeq - 1) throw new LogTruncatedError(logId, firstSeq);
			if (limit === 0) return [];
			const query = database
				.select()
				.from(harnessLogEntries)
				.where(and(eq(harnessLogEntries.logId, logId), gt(harnessLogEntries.seq, after)))
				.orderBy(asc(harnessLogEntries.seq));
			const rows = await (limit === undefined ? query : query.limit(limit));
			return rows.map((entry): LogEntry => ({
				record: JSON.parse(entry.recordJson) as LogRecord,
				seq: entry.seq,
			}));
		},
		subscribe({ logId, listener }) {
			let set = listeners.get(logId);
			if (set === undefined) {
				set = new Set();
				listeners.set(logId, set);
			}
			set.add(listener);
			return () => {
				set?.delete(listener);
			};
		},
		async acquireOwnership({ logId, harness, ownerId, ttlMs, affinity }) {
			assertMs("ttlMs", ttlMs, false);
			const at = now();
			return await transaction(async () => {
				const row = await readLog(database, logId);
				if (await pinnedElsewhere(database, row?.affinity ?? null, affinity, at)) return null;
				const live =
					row !== undefined && !row.deleted && !row.released && (row.expiresAt ?? 0) > at;
				if (live && row.ownerId !== ownerId) return null;
				if (live && row !== undefined) {
					await database
						.update(harnessLogs)
						.set({ expiresAt: at + ttlMs, updatedAt: at })
						.where(eq(harnessLogs.logId, logId));
					return { epoch: row.epoch };
				}
				const epoch = (row?.epoch ?? 0) + 1;
				const expired = row !== undefined && !row.released && row.ownerId !== ownerId;
				const values = {
					deleted: false,
					epoch,
					expiresAt: at + ttlMs,
					harness,
					ownerId,
					released: false,
					updatedAt: at,
					wakeAt: null,
				};
				if (row === undefined) {
					await database.insert(harnessLogs).values({ logId, ...values });
				} else {
					await database.update(harnessLogs).set(values).where(eq(harnessLogs.logId, logId));
				}
				return expired ? { epoch, expired: true } : { epoch };
			});
		},
		async renewOwnership({ logId, ownerId, epoch, ttlMs }) {
			assertMs("ttlMs", ttlMs, false);
			const at = now();
			return await transaction(async () => {
				const row = await readLog(database, logId);
				const held =
					row !== undefined &&
					row.ownerId === ownerId &&
					row.epoch === epoch &&
					!row.released &&
					!row.deleted;
				if (!held) return false;
				await database
					.update(harnessLogs)
					.set({ expiresAt: at + ttlMs, updatedAt: at })
					.where(eq(harnessLogs.logId, logId));
				return true;
			});
		},
		async releaseOwnership({ logId, ownerId, epoch, wakeInMs }) {
			if (wakeInMs !== undefined) assertMs("wakeInMs", wakeInMs, true);
			const at = now();
			await transaction(async () => {
				const row = await readLog(database, logId);
				const held =
					row !== undefined && row.ownerId === ownerId && row.epoch === epoch && !row.released;
				if (!held) return;
				await database
					.update(harnessLogs)
					.set({
						released: true,
						updatedAt: at,
						wakeAt: wakeInMs === undefined ? null : at + wakeInMs,
					})
					.where(eq(harnessLogs.logId, logId));
			});
		},
		async pinToWorkers({ logId, epoch, affinity }) {
			await transaction(async () => {
				const row = await readLog(database, logId);
				if (row === undefined || !canWrite(row, epoch) || epoch === NO_OWNER_EPOCH) {
					throw new OwnershipLostError(logId, epoch);
				}
				await database
					.update(harnessLogs)
					.set({ affinity, updatedAt: now() })
					.where(eq(harnessLogs.logId, logId));
			});
		},
		async markHostAlive({ hostId, ttlMs }) {
			assertMs("ttlMs", ttlMs, false);
			const at = now();
			await database
				.insert(harnessHosts)
				.values({ expiresAt: at + ttlMs, hostId })
				.onConflictDoUpdate({
					set: { expiresAt: at + ttlMs },
					target: harnessHosts.hostId,
				});
		},
		async listLogsWithoutOwner({ limit, harnesses, affinity }) {
			if (limit === 0) return [];
			const at = now();
			const rows = await database
				.select({
					affinity: harnessLogs.affinity,
					expiresAt: harnessLogs.expiresAt,
					harness: harnessLogs.harness,
					logId: harnessLogs.logId,
					ownerId: harnessLogs.ownerId,
					released: harnessLogs.released,
					wakeAt: harnessLogs.wakeAt,
				})
				.from(harnessLogs)
				.where(eq(harnessLogs.deleted, false));
			const due: Array<{ dueAt: number; orphan: OrphanedLog }> = [];
			for (const row of rows) {
				if (row.harness === null) continue;
				if (harnesses !== undefined && !harnesses.includes(row.harness)) continue;
				if (await pinnedElsewhere(database, row.affinity, affinity, at)) continue;
				const found = await orphanOf(database, row, at);
				if (found === undefined) continue;
				due.push(found);
			}
			due.sort(
				(left, right) =>
					left.dueAt - right.dueAt || compareText(left.orphan.logId, right.orphan.logId),
			);
			return due.slice(0, limit).map((entry) => entry.orphan);
		},
		async offerInput({ logId, harness, inputId, record }) {
			const serialized = serializeJson(record);
			const result = await transaction(async (): Promise<OfferResult> => {
				const row = await readLog(database, logId);
				if (row?.deleted) return "deleted";
				const [previous] = await database
					.select({ recordJson: harnessLogOffers.recordJson })
					.from(harnessLogOffers)
					.where(and(eq(harnessLogOffers.logId, logId), eq(harnessLogOffers.inputId, inputId)))
					.limit(1);
				if (previous !== undefined) {
					return isSameJsonDocument(previous.recordJson, serialized) ? "duplicate" : "conflict";
				}
				const at = now();
				const nextOfferOrder = row?.nextOfferOrder ?? 1;
				if (row === undefined) {
					await database.insert(harnessLogs).values({
						harness,
						logId,
						nextOfferOrder: nextOfferOrder + 1,
						updatedAt: at,
					});
				} else {
					await database
						.update(harnessLogs)
						.set({
							...(row.harness === null ? { harness } : {}),
							nextOfferOrder: nextOfferOrder + 1,
							updatedAt: at,
						})
						.where(eq(harnessLogs.logId, logId));
				}
				await database.insert(harnessLogOffers).values({
					consumed: false,
					inputId,
					logId,
					offerOrder: nextOfferOrder,
					offeredAt: at,
					recordJson: serialized,
				});
				return "offered";
			});
			if (result === "offered") notify(logId);
			return result;
		},
		async listOfferedInputs({ logId }) {
			return (await pendingOffers(logId)).map((offer): OfferedInput => ({
				inputId: offer.inputId,
				offeredAt: offer.offeredAt,
				record: JSON.parse(offer.recordJson) as LogRecord,
			}));
		},
		async getSnapshot({ logId }) {
			const row = await readLog(database, logId);
			if (
				row === undefined ||
				row.snapshotSeq === null ||
				row.snapshotVersion === null ||
				row.snapshotStateJson === null
			) {
				return null;
			}
			return {
				seq: row.snapshotSeq,
				state: JSON.parse(row.snapshotStateJson),
				version: row.snapshotVersion,
			};
		},
		async putSnapshot({ logId, epoch, seq, version, state }) {
			const preparedState =
				snapshotStripMinBytes === undefined
					? state
					: stripSnapshotStateInlineMedia(state, snapshotStripMinBytes).value;
			const stateJson = serializeJson(preparedState);
			await transaction(async () => {
				const row = await readLog(database, logId);
				if (row === undefined || !canWrite(row, epoch) || epoch === NO_OWNER_EPOCH) {
					throw new OwnershipLostError(logId, epoch);
				}
				const lowest = row.firstSeq - 1;
				const head = row.headSeq;
				if (seq > head) {
					throw new RangeError(
						`Snapshot position ${seq} is after the last position ${head} of log ${JSON.stringify(logId)}.`,
					);
				}
				if (seq < lowest) {
					throw new RangeError(
						`Snapshot position ${seq} is before position ${lowest} of log ${JSON.stringify(logId)}. The log dropped the records before ${row.firstSeq}.`,
					);
				}
				await database
					.update(harnessLogs)
					.set({
						snapshotSeq: seq,
						snapshotStateJson: stateJson,
						snapshotVersion: version,
						updatedAt: now(),
					})
					.where(eq(harnessLogs.logId, logId));
			});
		},
		async truncate({ logId, epoch, beforeSeq }) {
			await transaction(async () => {
				const row = await readLog(database, logId);
				if (row === undefined || !canWrite(row, epoch) || epoch === NO_OWNER_EPOCH) {
					throw new OwnershipLostError(logId, epoch);
				}
				if (row.snapshotSeq === null || row.snapshotSeq < beforeSeq - 1) {
					throw new RangeError(
						`Log ${JSON.stringify(logId)} has no snapshot at position ${beforeSeq - 1} or later, so it keeps the records before ${beforeSeq}.`,
					);
				}
				if (beforeSeq <= row.firstSeq) return;
				await database
					.delete(harnessLogEntries)
					.where(and(eq(harnessLogEntries.logId, logId), lt(harnessLogEntries.seq, beforeSeq)));
				await database
					.update(harnessLogs)
					.set({ firstSeq: beforeSeq, updatedAt: now() })
					.where(eq(harnessLogs.logId, logId));
			});
		},
		async deleteLog({ logId }) {
			await transaction(async () => {
				const row = await readLog(database, logId);
				if (row === undefined) return;
				await database.delete(harnessLogEntries).where(eq(harnessLogEntries.logId, logId));
				await database.delete(harnessLogOffers).where(eq(harnessLogOffers.logId, logId));
				await database
					.update(harnessLogs)
					.set({
						affinity: null,
						deleted: true,
						firstSeq: 1,
						headSeq: 0,
						nextOfferOrder: 1,
						released: true,
						snapshotSeq: null,
						snapshotStateJson: null,
						snapshotVersion: null,
						updatedAt: now(),
						wakeAt: null,
					})
					.where(eq(harnessLogs.logId, logId));
			});
			notify(logId);
		},
	};
}

/** Key-order and whitespace-independent comparison of two serialized JSON strings. */
function isSameJsonDocument(leftJson: string, rightJson: string): boolean {
	if (leftJson === rightJson) return true;
	return stableJson(JSON.parse(leftJson)) === stableJson(JSON.parse(rightJson));
}

function stableJson(value: unknown): string {
	return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.keys(value as object)
				.toSorted()
				.map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
		);
	}
	return value;
}
