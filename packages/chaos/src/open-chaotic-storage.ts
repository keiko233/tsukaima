import { createDrizzleHarnessPersistence } from "@tsukaima/core";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import type { HarnessPersistence } from "@tanstack/ai-harness";
import { TransientHarnessPersistence, type TransientPersistenceOptions } from "./failure.ts";

export interface ChaoticPersistenceOptions extends TransientPersistenceOptions {}

export interface ChaoticPersistenceHandle {
	readonly chaotic: TransientHarnessPersistence;
	readonly close: () => Promise<void>;
	readonly database: TsukaimaDatabase;
	readonly persistence: HarnessPersistence;
}

export async function openChaoticPersistence(
	path: string,
	options: ChaoticPersistenceOptions = {},
): Promise<ChaoticPersistenceHandle> {
	const database = await openDomainDatabase(path);
	migrateDomainDatabase(database);
	const bundle = createDrizzleHarnessPersistence(database);
	const chaotic = new TransientHarnessPersistence(bundle, options);
	return {
		chaotic,
		close: async () => {
			database.$client.close();
		},
		database,
		persistence: chaotic.persistence,
	};
}
