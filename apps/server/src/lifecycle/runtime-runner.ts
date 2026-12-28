import { join } from "node:path";
import type {
	ConversationGatePort,
	TanStackConversationHost,
	TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import type { DailyFileLogSink } from "../logging.ts";
import { readRuntimeSettings } from "../runtime-settings.ts";
import { createNativeDecisionProviders } from "../services/decision-models.ts";
import type { SidechatService } from "../services/sidechat.ts";
import {
	enableDailyFileLogSink,
	openAndMigrateDomainStorage,
	prepareLifecycleDirectories,
	resolveStartupLogLevel,
	resumePersistedDurableSessions,
	runEnabledPluginMigrations,
} from "./boot-storage.ts";
import {
	createLifecycleConversationHost,
	createSidechatAndGateServices,
} from "./conversation-host-factory.ts";
import type { LifecycleDomainGraph } from "./domain-wiring.ts";
import {
	reconcileStartupDeliveriesAndRuns,
	startPostReadyBackgroundRunners,
} from "./ops-coordinator.ts";
import { buildDynamicHostExtensions } from "./tool-extensions.ts";
import type { LifecycleState } from "./types.ts";

export interface StartedLifecycleState {
	readonly conversationGateService: ConversationGatePort;
	readonly conversationHost: TanStackConversationHost;
	readonly dailyFileSink: DailyFileLogSink | undefined;
	readonly domainDatabase: TsukaimaDatabase;
	readonly harnessPersistence: TsukaimaPersistenceBundle;
	readonly removeFileSink: (() => void) | undefined;
	readonly sidechatService: SidechatService;
}

export async function startLifecycleRuntime(input: {
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly beforeReadyCallback: (() => Promise<void>) | undefined;
	readonly config: TsukaimaConfig;
	readonly existingDailyFileSink: DailyFileLogSink | undefined;
	readonly existingRemoveFileSink: (() => void) | undefined;
	readonly graph: LifecycleDomainGraph;
	readonly onDatabaseOpened: (storage: {
		readonly domainDatabase: TsukaimaDatabase;
		readonly harnessPersistence: TsukaimaPersistenceBundle;
	}) => void;
	readonly onGatesReady: (gates: {
		readonly conversationGateService: ConversationGatePort;
		readonly sidechatService: SidechatService;
	}) => void;
	readonly onHostCreated: (host: TanStackConversationHost) => void;
	readonly sessionIdForDurableConversation: (durableConversationId: string) => string | undefined;
	readonly setLogLevel: (level: TsukaimaConfig["logLevel"]) => void;
	readonly transition: (stage: string, state?: LifecycleState["state"]) => void;
}): Promise<StartedLifecycleState> {
	const { config, graph, transition } = input;
	transition("prepare-directories");
	await prepareLifecycleDirectories(config.dataDir);
	const sink = enableDailyFileLogSink({
		config,
		customLoggerProvided: graph.customLoggerProvided,
		existingSink: input.existingDailyFileSink,
		logger: graph.logger,
		runtimeLog: graph.runtimeLog,
	});
	const dailyFileSink = sink?.dailyFileSink ?? input.existingDailyFileSink;
	const removeFileSink = sink?.removeFileSink ?? input.existingRemoveFileSink;

	transition("domain-database");
	const domainStorage = await openAndMigrateDomainStorage(config.dataDir);
	input.onDatabaseOpened(domainStorage);
	const { domainDatabase, harnessPersistence } = domainStorage;

	await graph.restartCoordinator.recover();
	await graph.upgrades.recover();
	await graph.workspaceProposals.recover();
	await graph.workspace.recover();
	await graph.restartCoordinator
		.resumeIntentFile(join(config.dataDir, "restart-intent.json"))
		.catch((error: unknown) => {
			graph.runtimeLog.warn("restart intent file check failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});

	transition("plugin-migrations");
	await runEnabledPluginMigrations({
		domainDatabase,
		pluginDatabases: graph.pluginDatabases,
		pluginMigrations: graph.pluginMigrations,
		pluginSettings: graph.pluginSettings,
		plugins: graph.plugins,
		runtimeLog: graph.runtimeLog,
	});

	transition("load-settings");
	const settings = await readRuntimeSettings(domainDatabase);
	input.setLogLevel(
		resolveStartupLogLevel({
			config,
			runtimeLog: graph.runtimeLog,
			settings,
		}),
	);

	transition("plugins");
	await graph.pluginHost.prepare();
	await graph.aiProviders.start();
	for (const decisionProvider of createNativeDecisionProviders(graph.env)) {
		if (graph.pluginHost.modelProvider(decisionProvider.id) === undefined) {
			graph.pluginHost.registerModelProvider("system", decisionProvider);
		}
	}

	transition("domain-services");
	const model = await graph.modelRuntime.initializeStartupModel(settings);
	const gates = createSidechatAndGateServices({
		conversationGateOverride: graph.conversationGateOverride,
		decisionModels: graph.decisionModels,
		domainDatabase: () => domainDatabase,
		logger: graph.logger,
		model,
		modelRoleResolver: graph.modelRoleResolver,
		modelRuntime: graph.modelRuntime,
		pluginHost: graph.pluginHost,
		prompts: graph.prompts,
		runtimeLog: graph.runtimeLog,
		settings,
	});
	input.onGatesReady(gates);

	const conversationHost = createLifecycleConversationHost({
		aiProviders: graph.aiProviders,
		channelIngress: graph.channelIngress,
		config,
		contextProvider: graph.contextProvider,
		conversationGateService: gates.conversationGateService,
		conversationPolicy: graph.conversationPolicy,
		consumeGoalNudge: (conversationId) => graph.goalCoordinator.consumeNudge(conversationId),
		progressNoticeMs: graph.progressNoticeMs,
		conversationRuns: graph.conversationRuns,
		decisionModels: graph.decisionModels,
		domainDatabase: () => domainDatabase,
		executionLock: graph.executionLock,
		harnessPersistence,
		hooks: graph.hooks,
		logger: graph.logger,
		memory: graph.memory,
		model,
		modelOverride: graph.modelOverride,
		modelRuntime: graph.modelRuntime,
		pluginHost: graph.pluginHost,
		replyDispatcher: graph.replyDispatcher,
		replyExpectations: graph.replyExpectations,
		runtimeLog: graph.runtimeLog,
		sessionIdForDurableConversation: input.sessionIdForDurableConversation,
		sidechatService: gates.sidechatService,
		socialProfiles: graph.socialProfiles,
		toolCompression: graph.toolCompression,
		turnAuth: graph.turnAuth,
	});
	input.onHostCreated(conversationHost);

	await resumePersistedDurableSessions({ conversationHost, domainDatabase });
	const activeSessionIds = new Set(
		conversationHost
			.listActiveRunSnapshots()
			.map((snapshot) => input.sessionIdForDurableConversation(snapshot.conversationId))
			.filter((id): id is string => id !== undefined),
	);
	await graph.conversationRuns
		.reconcileOrphanedRunningRuns(activeSessionIds)
		.catch((error: unknown) => {
			graph.runtimeLog.warn("startup orphaned running run reconciliation failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	await graph.modelRuntime.hydrateRouting(model);
	graph.harnessHistoryRetention.start();
	graph.mediaRetention.start();

	const dynamicExtensions = buildDynamicHostExtensions({
		audit: input.audit,
		conversationHost,
		conversationPolicy: graph.conversationPolicy,
		extensions: graph.toolExtensions,
		logger: graph.logger,
		onToolActivity: graph.goalCoordinator.toolActivity.emit,
		pluginHost: graph.pluginHost,
		prompts: graph.prompts,
		runtimeLog: graph.runtimeLog,
		taskManager: graph.taskRuntime.manager,
		taskToolsExtension: graph.taskRuntime.toolsExtension,
		turnAuth: graph.turnAuth,
	});
	if (dynamicExtensions.length > 0) conversationHost.installExtensions(dynamicExtensions);

	transition("plugins");
	await graph.toolCompression.start();
	await graph.dataHygiene.start();
	await graph.pluginHost.start();
	await graph.taskRuntime.recovery.classifyOrphansOnBoot().catch((error: unknown) => {
		graph.runtimeLog.warn("boot task orphan classification failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	});
	await graph.toolCompression
		.checkForUpdates({ allowAutoCompress: false, emitAlert: false, reason: "startup" })
		.catch((error: unknown) => {
			graph.runtimeLog.warn("startup tool compression check failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	graph.pluginTasks.start();
	await graph.memory.start();

	await reconcileStartupDeliveriesAndRuns({
		backupDrills: graph.backupDrills,
		beforeReadyCallback: input.beforeReadyCallback,
		conversationHost,
		replyDispatcher: graph.replyDispatcher,
		runtimeLog: graph.runtimeLog,
	});
	transition("ready", "ready");
	await graph.goalCoordinator.start();
	graph.taskRuntime.wakeup.start();
	void graph.taskRuntime.recovery.reconcileRemoteTasksAndReplayOutbox().catch((error: unknown) => {
		graph.runtimeLog.warn("post-ready remote task reconciliation failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	});
	graph.taskRuntime.recovery.startGc();
	await startPostReadyBackgroundRunners({
		promptHooks: graph.promptHooks,
		runtimeLog: graph.runtimeLog,
		schedules: graph.schedules,
		sessionMessaging: graph.sessionMessaging,
	});

	return {
		conversationGateService: gates.conversationGateService,
		conversationHost,
		dailyFileSink,
		domainDatabase,
		harnessPersistence,
		removeFileSink,
		sidechatService: gates.sidechatService,
	};
}

export async function stopLifecycleRuntime(input: {
	readonly conversationHost: TanStackConversationHost | undefined;
	readonly dailyFileSink: DailyFileLogSink | undefined;
	readonly domainDatabase: TsukaimaDatabase | undefined;
	readonly graph: LifecycleDomainGraph;
	readonly removeFileSink: (() => void) | undefined;
	readonly stopListeners: Set<() => void>;
	readonly transition: (stage: string, state?: LifecycleState["state"]) => void;
}): Promise<void> {
	const { graph } = input;
	input.transition("stopping", "maintenance");
	graph.githubAuth.close();
	graph.backupDrills.stop();
	graph.toolCompression.stop();
	graph.dataHygiene.stop();
	await graph.harnessHistoryRetention.stop();
	await graph.mediaRetention.stop();
	graph.restartCoordinator.close();
	graph.promptHooks.close();
	graph.inboxDispose();
	for (const listener of input.stopListeners) {
		try {
			listener();
		} catch (error) {
			graph.runtimeLog.warn("shutdown listener failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	input.stopListeners.clear();
	graph.turnAuth.clearCompletionPrincipals();
	graph.taskRuntime.recovery.stopGc();
	graph.taskRuntime.wakeup.stop();
	await graph.taskRuntime.wakeup.drainInFlight();
	graph.taskRuntime.manager.beginDrain();
	graph.pluginTasks.stop();
	graph.schedules.stop();
	graph.replyDispatcher.stopPendingReconciliation();
	await graph.realtime?.shutdown();
	await graph.goalCoordinator.stop();
	await graph.workspaceNative.dispose();
	await input.conversationHost?.close();
	await graph.taskRuntime.manager.drainAndPersistShutdown({ graceMs: 5_000 });
	graph.aiProviders.stop();
	await graph.pluginHost.stop();
	await graph.cache.close();
	graph.pluginDatabases.closeAll();
	input.domainDatabase?.$client.close();
	graph.runtimeLog.info("lifecycle stopped");
	input.removeFileSink?.();
	input.dailyFileSink?.close();
}
