import {
	createPluginContext,
	hasPermission,
	LocalStorageBridge,
	type AuditEntry,
	type PluginContext,
	type PluginEvents,
	type PluginManifest,
	type PluginSettingsApi,
} from "@tsukaima/sdk";
import type {
	MigrationRegistry,
	PluginDatabaseProvider,
	PluginRunMode,
} from "@tsukaima/plugin-registry";
import type { KeyvCache } from "@tsukaima/cache";
import type { Logger } from "../logging.ts";
import type { ChannelRegistry } from "./channel-registry.ts";
import type { FollowUpIntentStore } from "./follow-up-intents.ts";
import type { HookBus } from "./hook-bus.ts";
import type { MediaService } from "./media-service.ts";
import type { OutboundService } from "./outbound.ts";
import { createPluginCacheBridge } from "./plugin-cache.ts";
import type { PluginConversationService } from "./plugin-conversation-service.ts";
import { adaptPluginLogger } from "./plugin-host-persistence.ts";
import type { PluginIngressService } from "./plugin-ingress.ts";
import { createPluginMediaBridge } from "./plugin-media.ts";
import type { PluginModelBroker } from "./plugin-model-broker.ts";
import type { PluginRpcRegistry } from "./plugin-rpc-registry.ts";
import { createPluginSchedulesApi } from "./plugin-schedules.ts";
import { createPluginDatabase } from "./plugin-scoped-database.ts";
import type { PluginSettingsStore } from "./plugin-settings.ts";
import type { PluginStatusStore } from "./plugin-status.ts";
import type { PluginStorageStore } from "./plugin-storage.ts";
import type { PluginTaskService } from "./plugin-task-service.ts";
import type { RequestService } from "./request-service.ts";
import type { ScheduleService } from "./schedule-service.ts";

export interface PluginContextFactoryDeps {
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly bindings: ReadonlyMap<string, unknown>;
	readonly cache: KeyvCache | undefined;
	readonly channels: ChannelRegistry;
	readonly conversations: PluginConversationService | undefined;
	readonly followUps: FollowUpIntentStore | undefined;
	readonly hooks: HookBus;
	readonly ingress: PluginIngressService;
	readonly isPluginStarted: (pluginId: string) => boolean;
	readonly logger: Logger;
	readonly media: MediaService | undefined;
	readonly mediaLocalFileAllowedRoots: readonly string[] | undefined;
	readonly mediaStagingDir: string | undefined;
	readonly migrations: MigrationRegistry | undefined;
	readonly models: PluginModelBroker;
	readonly outbound: OutboundService | undefined;
	readonly pluginDatabases: PluginDatabaseProvider | undefined;
	readonly requests: RequestService;
	readonly rpc: PluginRpcRegistry;
	readonly schedules: ScheduleService | undefined;
	readonly settings: PluginSettingsStore;
	readonly statuses: PluginStatusStore;
	readonly storage: PluginStorageStore | undefined;
	readonly tasks: PluginTaskService | undefined;
}

/** Builds an isolated runtime `PluginContext` wired to narrow host ports. */
export function buildPluginContext(
	deps: PluginContextFactoryDeps,
	manifest: PluginManifest,
	runMode: PluginRunMode,
): PluginContext {
	const pluginId = manifest.name;
	const events: PluginEvents = {
		emit: async (name, payload) => deps.hooks.emit(name, payload),
		on: (name, handler) => {
			if (name === "reply.transform" && !hasPermission(manifest.permissions, name)) {
				deps.logger.warn("plugin lacks reply.transform permission; hook ignored", { pluginId });
				return () => {};
			}
			return deps.hooks.on(name, handler);
		},
		transform: async (name, payload) => {
			if (name === "reply.transform" && !hasPermission(manifest.permissions, name)) {
				return payload;
			}
			return await deps.hooks.transform(name, payload);
		},
	};
	const settings: PluginSettingsApi = {
		get: async () => deps.settings.read(pluginId),
		onChange: (handler) =>
			deps.settings.onChange(pluginId, async (next) => {
				if (!deps.isPluginStarted(pluginId)) return;
				await handler(next);
			}),
	};
	const storage = deps.storage?.bridge(pluginId, manifest.permissions) ?? new LocalStorageBridge();
	const cache =
		deps.cache === undefined
			? undefined
			: createPluginCacheBridge(deps.cache, pluginId, manifest.permissions);
	const migrations =
		deps.migrations === undefined
			? undefined
			: {
					list: async () =>
						(await deps.migrations!.list(pluginId)).map((migration) => ({
							checksum: migration.checksum,
							durationMs: migration.durationMs,
							pluginId: migration.pluginId,
							rollbackSql: migration.rollbackSql ?? null,
							status: "applied" as const,
							version: migration.version,
						})),
					rollback: async (options?: { readonly dryRun?: boolean }) =>
						await deps.migrations!.rollbackPlugin(
							pluginId,
							options?.dryRun === undefined ? {} : { dryRun: options.dryRun },
						),
				};
	const pluginDatabase =
		runMode === "host" && manifest.migrations !== undefined
			? deps.pluginDatabases?.get(pluginId)
			: undefined;
	const scopedDatabase =
		pluginDatabase === undefined ? undefined : createPluginDatabase(pluginDatabase, pluginId);
	const media =
		deps.media !== undefined &&
		(hasPermission(manifest.permissions, "media.read") ||
			hasPermission(manifest.permissions, "media.write"))
			? createPluginMediaBridge(deps.media, pluginId, manifest.permissions, {
					...(deps.mediaLocalFileAllowedRoots === undefined
						? {}
						: { localFileAllowedRoots: deps.mediaLocalFileAllowedRoots }),
					...(deps.mediaStagingDir === undefined ? {} : { stagingDir: deps.mediaStagingDir }),
				})
			: undefined;
	const tasks = deps.tasks?.apiFor(pluginId, manifest.permissions);
	const conversations = deps.conversations?.forPlugin(pluginId, manifest.permissions);
	const followUps =
		deps.followUps !== undefined && hasPermission(manifest.permissions, "followups.read")
			? deps.followUps.forPlugin(pluginId)
			: undefined;
	const schedules =
		deps.schedules !== undefined &&
		hasPermission(manifest.permissions, "schedules.create") &&
		hasPermission(manifest.permissions, "conversation.read")
			? createPluginSchedulesApi(deps.schedules, pluginId, async (conversationId) => {
					const conversation = await deps.conversations
						?.forPlugin(pluginId, manifest.permissions)
						.get(conversationId);
					return conversation !== undefined;
				})
			: undefined;
	const outbound = deps.outbound?.forPlugin(pluginId, manifest.permissions);
	const ingress = deps.ingress.bridgeFor(pluginId, manifest.permissions);
	return createPluginContext({
		...(ingress === undefined ? {} : { ingress }),
		channels: deps.channels,
		...(outbound === undefined ? {} : { outbound }),
		storage,
		...(cache === undefined ? {} : { cache }),
		...(tasks === undefined ? {} : { tasks }),
		...(conversations === undefined ? {} : { conversations }),
		...(followUps === undefined ? {} : { followUps }),
		...(schedules === undefined ? {} : { schedules }),
		...(migrations === undefined ? {} : { migrations }),
		...(scopedDatabase === undefined ? {} : { database: scopedDatabase }),
		...(media === undefined ? {} : { media }),
		dependencies: {
			get: <T = unknown>(key: string): T | undefined => deps.bindings.get(key) as T | undefined,
		},
		events,
		grantedPermissions: manifest.permissions,
		logger: adaptPluginLogger(deps.logger, `tsukaima::plugin::${pluginId}`),
		manifest,
		models: deps.models.forPlugin(pluginId),
		pluginId,
		onStatus: (status) => {
			deps.statuses.set(pluginId, status);
		},
		rpc: deps.rpc.forPlugin(pluginId),
		requests: { persist: async (request) => deps.requests.persist(request) },
		settings,
		audit: { record: async (entry: AuditEntry) => deps.audit(entry) },
	});
}
