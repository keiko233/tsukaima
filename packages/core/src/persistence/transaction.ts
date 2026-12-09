import type { TsukaimaDatabase } from "@tsukaima/db";

/** One pending transaction per connection, so they run one at a time on its single statement stream. */
const pending = new WeakMap<object, Promise<unknown>>();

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
	try {
		return await next;
	} finally {
		if (pending.get(client) === next) pending.delete(client);
	}
}
