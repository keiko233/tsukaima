import type { TsukaimaDatabase } from "@tsukaima/db";

const counters = new WeakMap<object, number>();

/**
 * A revision token that is never reused: a per-database counter plus a random suffix. The
 * counter keeps tokens ordered within one process; the suffix keeps two processes that open the
 * same file from ever minting the same token for a recreated key.
 */
export function nextRevision(database: TsukaimaDatabase): string {
	const client = database.$client;
	const counter = (counters.get(client) ?? 0) + 1;
	counters.set(client, counter);
	return `${counter}-${crypto.randomUUID()}`;
}
