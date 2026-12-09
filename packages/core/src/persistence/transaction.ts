import type { TsukaimaDatabase } from "@tsukaima/db";

/** One pending transaction per connection, so they run one at a time on its single statement stream. */
const pending = new WeakMap<object, Promise<unknown>>();
const activeTransactions = new Set<Promise<unknown>>();

/**
 * Drain every in-flight Drizzle SQLite transaction (plus one microtask turn for
 * post-append ownership releases scheduled by the harness during shutdown) before
 * callers close the underlying `bun:sqlite` connection.
 */
export async function waitForPendingTransactions(): Promise<void> {
	for (let pass = 0; pass < 4; pass += 1) {
		if (activeTransactions.size > 0) {
			await Promise.allSettled(Array.from(activeTransactions));
		}
		await Promise.resolve();
		if (activeTransactions.size === 0) break;
	}
}

/**
 * Run `work` inside one `BEGIN IMMEDIATE` transaction.
 *
 * The statements are explicit because bun:sqlite's `transaction()` wrapper is synchronous: with
 * an async callback it commits before the first `await` resumes, which would put the fence checks
 * and the writes of a store method in different transactions.
 *
 * Transactions on one connection are queued: SQLite cannot nest them, and a second `BEGIN` on a
 * busy connection would otherwise fail and roll back the first writer's work. Connections to the
 * same file in other processes are serialized by the `BEGIN IMMEDIATE` lock itself.
 */
export async function inTransaction<T>(
	database: TsukaimaDatabase,
	work: () => Promise<T>,
): Promise<T> {
	const client = database.$client;
	const run = async (): Promise<T> => {
		client.exec("BEGIN IMMEDIATE");
		try {
			const result = await work();
			client.exec("COMMIT");
			return result;
		} catch (error) {
			client.exec("ROLLBACK");
			throw error;
		}
	};
	const previous = pending.get(client) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(run);
	pending.set(client, next);
	activeTransactions.add(next);
	try {
		return await next;
	} finally {
		activeTransactions.delete(next);
		if (pending.get(client) === next) pending.delete(client);
	}
}
