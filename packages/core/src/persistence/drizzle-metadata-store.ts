import { and, eq } from "drizzle-orm";
import type { MetadataStore } from "@tanstack/ai-persistence";
import { harnessMetadata, type TsukaimaDatabase } from "@tsukaima/db";
import { nextRevision } from "./revision.ts";
import { inTransaction } from "./transaction.ts";

const keyOf = (namespace: string, key: string) =>
	and(eq(harnessMetadata.namespace, namespace), eq(harnessMetadata.key, key));

/**
 * Drizzle/SQLite `MetadataStore` over `harness_metadata`. `getVersioned` and `setIf` give
 * compare-and-set writes across hosts; every write mints a revision that is never reused.
 */
export function createDrizzleMetadataStore(database: TsukaimaDatabase): MetadataStore {
	const readVersioned = async (
		namespace: string,
		key: string,
	): Promise<{ revision: string; value: unknown } | null> => {
		const [row] = await database
			.select({ revision: harnessMetadata.revision, valueJson: harnessMetadata.valueJson })
			.from(harnessMetadata)
			.where(keyOf(namespace, key))
			.limit(1);
		return row === undefined
			? null
			: { revision: row.revision, value: JSON.parse(row.valueJson) as unknown };
	};

	return {
		async get(namespace, key) {
			const [row] = await database
				.select({ valueJson: harnessMetadata.valueJson })
				.from(harnessMetadata)
				.where(keyOf(namespace, key))
				.limit(1);
			return row === undefined ? null : (JSON.parse(row.valueJson) as unknown);
		},
		async getVersioned(namespace, key) {
			return await readVersioned(namespace, key);
		},
		async set(namespace, key, value) {
			const valueJson = JSON.stringify(value);
			const revision = nextRevision(database);
			await database
				.insert(harnessMetadata)
				.values({ key, namespace, revision, updatedAt: Date.now(), valueJson })
				.onConflictDoUpdate({
					set: { revision, updatedAt: Date.now(), valueJson },
					target: [harnessMetadata.namespace, harnessMetadata.key],
				});
		},
		async setIf(namespace, key, value, expectedRevision) {
			const valueJson = JSON.stringify(value);
			// SQLite serializes writers, so a read-compare-write inside one transaction is a
			// compare-and-set: two hosts racing on one key cannot both win.
			return await inTransaction(database, async () => {
				const current = await readVersioned(namespace, key);
				if ((current?.revision ?? null) !== expectedRevision) {
					return { ok: false, reason: "conflict" as const };
				}
				const revision = nextRevision(database);
				const updatedAt = Date.now();
				await database
					.insert(harnessMetadata)
					.values({ key, namespace, revision, updatedAt, valueJson })
					.onConflictDoUpdate({
						set: { revision, updatedAt, valueJson },
						target: [harnessMetadata.namespace, harnessMetadata.key],
					});
				return { ok: true, revision };
			});
		},
		async delete(namespace, key) {
			await database.delete(harnessMetadata).where(keyOf(namespace, key));
		},
	};
}
