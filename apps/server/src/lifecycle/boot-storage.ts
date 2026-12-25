import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	TanStackConversationHost,
	createDrizzleHarnessPersistence,
	type TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import {
	auditLog,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	MigrationRegistry,
	PluginDatabaseStore,
	loadPluginMigrations,
	migrateLegacyPluginTables,
	wrapPluginSqlConnection,
} from "@tsukaima/plugin-registry";
import type { AuditEntry, TsukaimaPlugin } from "@tsukaima/sdk";
import { eq } from "drizzle-orm";
import type { TsukaimaConfig } from "../config.ts";
import { createDailyFileLogSink, type DailyFileLogSink, type Logger } from "../logging.ts";
import { DEFAULT_LOG_LEVEL, type RuntimeSettings } from "../runtime-settings.ts";
import type { PluginSettingsStore } from "../services/plugin-settings.ts";

export async function prepareLifecycleDirectories(dataDir: string): Promise<void> {
	await Promise.all([
		mkdir(join(dataDir, "blobs"), { recursive: true }),
		mkdir(join(dataDir, "sandbox-workspaces"), { recursive: true }),
		mkdir(join(dataDir, "files"), { recursive: true }),
		mkdir(join(dataDir, "skills"), { recursive: true }),
		mkdir(join(dataDir, "mcp", "bin"), { recursive: true }),
		mkdir(join(dataDir, "acp", "tools"), { recursive: true }),
		mkdir(join(dataDir, "acp", "artifacts"), { recursive: true }),
		mkdir(join(dataDir, "device-control", "adb"), { recursive: true }),
		mkdir(join(dataDir, "device-control", "ssh"), { recursive: true }),
	]);
}

export function enableDailyFileLogSink(input: {
	readonly config: TsukaimaConfig;
	readonly customLoggerProvided: boolean;
	readonly existingSink: DailyFileLogSink | undefined;
	readonly logger: Logger;
	readonly runtimeLog: Logger;
}):
	| {
			readonly dailyFileSink: DailyFileLogSink;
			readonly removeFileSink: () => void;
	  }
	| undefined {
	if (
		input.config.logDir === undefined ||
		input.customLoggerProvided ||
		input.existingSink !== undefined
	) {
		return undefined;
	}
	const dailyFileSink = createDailyFileLogSink({
		dir: input.config.logDir,
		...(input.config.logRetentionDays === undefined
			? {}
			: { retentionDays: input.config.logRetentionDays }),
	});
	const removeFileSink = input.logger.addSink(dailyFileSink.sink);
	input.runtimeLog.debug("daily file log sink enabled", {
		dir: input.config.logDir,
		...(input.config.logRetentionDays === undefined
			? {}
			: { retentionDays: input.config.logRetentionDays }),
	});
	return { dailyFileSink, removeFileSink };
}

export async function openAndMigrateDomainStorage(dataDir: string): Promise<{
	readonly domainDatabase: TsukaimaDatabase;
	readonly harnessPersistence: TsukaimaPersistenceBundle;
}> {
	const domainDatabase = await openDomainDatabase(join(dataDir, "domain.sqlite"));
	migrateDomainDatabase(domainDatabase);
	const harnessPersistence = createDrizzleHarnessPersistence(domainDatabase);
	return { domainDatabase, harnessPersistence };
}

export async function runEnabledPluginMigrations(input: {
	readonly domainDatabase: TsukaimaDatabase;
	readonly pluginDatabases: PluginDatabaseStore;
	readonly pluginMigrations: MigrationRegistry;
	readonly pluginSettings: PluginSettingsStore;
	readonly plugins: readonly TsukaimaPlugin[];
	readonly runtimeLog: Logger;
}): Promise<void> {
	const domainSource = wrapPluginSqlConnection(
		input.domainDatabase.$client as unknown as Parameters<typeof wrapPluginSqlConnection>[0],
	);
	for (const plugin of input.plugins) {
		const pluginId = plugin.manifest.name;
		if (!(await input.pluginSettings.isEnabled(pluginId))) continue;
		if (plugin.manifest.migrations === undefined) continue;
		if (plugin.rootDir === undefined) {
			throw new Error(`Plugin ${pluginId} declares a migrations directory but exposes no rootDir`);
		}
		const upOnly = await loadPluginMigrations(plugin.rootDir, plugin.manifest.migrations, {
			includeRollbackSql: false,
		});
		const preview = await input.pluginMigrations.run(pluginId, upOnly, { dryRun: true });
		const migrations =
			preview.pending.length === 0
				? upOnly
				: await loadPluginMigrations(plugin.rootDir, plugin.manifest.migrations);
		const result =
			preview.pending.length === 0
				? { ...preview, dryRun: false }
				: await input.pluginMigrations.run(pluginId, migrations);
		if (result.applied.length > 0) {
			input.runtimeLog.info("applied plugin migrations", {
				pluginId,
				versions: result.applied.map((migration) => migration.version),
			});
		}
		const database = await input.pluginDatabases.open(pluginId);
		const legacy = migrateLegacyPluginTables({
			pluginId,
			source: domainSource,
			target: database,
		});
		if (legacy.imported.length > 0) {
			input.runtimeLog.info("moved legacy plugin tables into the plugin database", {
				pluginId,
				tables: legacy.imported.map((table) => ({
					importedRows: table.importedRows,
					table: table.table,
				})),
			});
		}
		if (legacy.orphaned.length > 0) {
			input.runtimeLog.warn("legacy plugin tables have no target schema and were left in place", {
				pluginId,
				tables: legacy.orphaned,
			});
		}
	}
}

export function resolveStartupLogLevel(input: {
	readonly config: TsukaimaConfig;
	readonly runtimeLog: Logger;
	readonly settings: RuntimeSettings;
}): TsukaimaConfig["logLevel"] {
	if (!input.config.logLevelFromEnv) {
		return input.settings.logLevel;
	}
	if (input.settings.logLevel === DEFAULT_LOG_LEVEL) {
		input.runtimeLog.debug("TSUKAIMA_LOG_LEVEL seeded the log level of a fresh install", {
			envLogLevel: input.config.logLevel,
			persistedLogLevel: input.settings.logLevel,
		});
		return input.config.logLevel;
	}
	input.runtimeLog.debug("persisted log level wins over the TSUKAIMA_LOG_LEVEL default", {
		envLogLevel: input.config.logLevel,
		persistedLogLevel: input.settings.logLevel,
	});
	return input.settings.logLevel;
}

export async function resumePersistedDurableSessions(input: {
	readonly conversationHost: TanStackConversationHost;
	readonly domainDatabase: TsukaimaDatabase;
}): Promise<void> {
	const persistedSessions = await input.domainDatabase
		.select({
			durableConversationId: conversations.durableConversationId,
			id: conversations.id,
		})
		.from(conversations);
	for (const session of persistedSessions) {
		// Imported DSH conversations carry a `durable_...` marker rather than a Pi numeric
		// conversation id. Create a real durable conversation once and remember it so future
		// inbound turns, WebUI sends, and policy sync can address it.
		let durableConversationId = session.durableConversationId;
		if (!/^\d+$/.test(durableConversationId)) {
			durableConversationId = await input.conversationHost.createConversation();
			await input.domainDatabase
				.update(conversations)
				.set({ durableConversationId, updatedAt: new Date().toISOString() })
				.where(eq(conversations.id, session.id));
		}
		await input.conversationHost.resumeActivityWindow(durableConversationId);
	}
}

export function lookupDurableConversationIdForSession(
	database: TsukaimaDatabase | undefined,
	sessionId: string,
): string | undefined {
	if (database === undefined) return undefined;
	const [row] = database
		.select({ durableConversationId: conversations.durableConversationId })
		.from(conversations)
		.where(eq(conversations.id, sessionId))
		.limit(1)
		.all();
	return row?.durableConversationId;
}

export function lookupSessionIdForDurableConversation(
	database: TsukaimaDatabase | undefined,
	durableConversationId: string,
): string | undefined {
	if (database === undefined) return undefined;
	const [row] = database
		.select({ id: conversations.id })
		.from(conversations)
		.where(eq(conversations.durableConversationId, durableConversationId))
		.limit(1)
		.all();
	return row?.id;
}

export async function resolveSessionIdForDurableConversation(
	database: TsukaimaDatabase | undefined,
	durableConversationId: string,
): Promise<string | undefined> {
	if (database === undefined) return undefined;
	const [row] = await database
		.select({ id: conversations.id })
		.from(conversations)
		.where(eq(conversations.durableConversationId, durableConversationId))
		.limit(1);
	return row?.id;
}

export async function writeDomainAudit(
	database: TsukaimaDatabase | undefined,
	entry: AuditEntry,
): Promise<void> {
	if (database === undefined) return;
	await database.insert(auditLog).values({
		action: entry.action,
		actorId: entry.actorId ?? "webui-admin",
		actorKind: entry.actorKind ?? "user",
		id: randomUUID(),
		occurredAt: new Date().toISOString(),
		...(entry.payload === undefined ? {} : { payloadJson: JSON.stringify(entry.payload) }),
		...(entry.reason === undefined ? {} : { reason: entry.reason }),
		result: entry.result,
		...(entry.targetId === undefined ? {} : { targetId: entry.targetId }),
		targetKind: entry.targetKind,
	});
}
