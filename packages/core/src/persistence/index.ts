import { defineAIPersistence } from "@tanstack/ai-persistence";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { TsukaimaPersistenceBundle } from "../harness/types.ts";
import { createDrizzleLogStore, type DrizzleLogStoreOptions } from "./drizzle-log-store.ts";
import { createDrizzleMetadataStore } from "./drizzle-metadata-store.ts";
import { createDrizzleSessionIndexStore } from "./drizzle-session-index-store.ts";

export { createDrizzleLogStore, type DrizzleLogStoreOptions } from "./drizzle-log-store.ts";
export { createDrizzleMetadataStore } from "./drizzle-metadata-store.ts";
export { createDrizzleSessionIndexStore } from "./drizzle-session-index-store.ts";
export {
	compactHarnessHistory,
	DEFAULT_HARNESS_HISTORY_LEASE_EXPIRY_GRACE_MS,
	DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
	inspectHarnessHistory,
	stripInlineMediaData,
	stripSnapshotStateInlineMedia,
	type CompactHarnessHistoryOptions,
	type CompactHarnessHistoryResult,
	type EpisodeArchiverEntry,
	type EpisodeArchiverPort,
	type HarnessHistoryDatabase,
	type HarnessHistoryReport,
	type LogHistoryReport,
	type StripInlineMediaResult,
} from "./harness-history.ts";

export interface DrizzleHarnessPersistenceOptions extends DrizzleLogStoreOptions {}

/**
 * The `HarnessPersistence` bundle Tsukaima hands to `createHarnessHost`: the durable session log,
 * the session index, and the host-wide metadata store, all on `domain.sqlite`.
 */
export function createDrizzleHarnessPersistence(
	database: TsukaimaDatabase,
	options: DrizzleHarnessPersistenceOptions = {},
): TsukaimaPersistenceBundle {
	const log = createDrizzleLogStore(database, options);
	const metadata = createDrizzleMetadataStore(database);
	const sessions = createDrizzleSessionIndexStore(database);
	return {
		log,
		metadata,
		persistence: defineAIPersistence({ stores: { log, metadata, sessions } }),
		sessions,
	};
}
