import { join } from "node:path";
import { KeyvCache } from "@tsukaima/cache";
import { DomainCodingStore } from "@tsukaima/coding";
import {
	ConversationExecutionLock,
	ModelUsageLedger,
	type ConversationGatePort,
	type ModelPort,
} from "@tsukaima/core";
import type { MigrationRegistry, PluginDatabaseStore } from "@tsukaima/plugin-registry";
import { MODEL_CAPABILITIES, type TsukaimaPlugin } from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import { createLogger, type LogBuffer, type Logger } from "../logging.ts";
import { builtinPlugins } from "../plugins/builtin.ts";
import { readRuntimeSettings } from "../runtime-settings.ts";
import type { AiProviderRegistry } from "../services/ai-provider-registry.ts";
import { BackupDrillScheduler } from "../services/backup-drill-scheduler.ts";
import type { ChannelRegistry } from "../services/channel-registry.ts";
import type { ChatHistoryService } from "../services/chat-history-service.ts";
import type { DrizzleContextProvider } from "../services/context-provider.ts";
import type { ConversationPacingTracker } from "../services/conversation-pacing.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { ConversationRouter } from "../services/conversation-router.ts";
import { ConversationRunService } from "../services/conversation-runs.ts";
import type { DataHygieneService } from "../services/data-hygiene.ts";
import { NativeDecisionModels } from "../services/decision-models.ts";
import { DependencyInstaller } from "../services/dependency-installer.ts";
import type { FollowUpIntentStore } from "../services/follow-up-intents.ts";
import type { GitHubCliService } from "../services/github-cli-service.ts";
import type { GitHubService } from "../services/github-service.ts";
import type { GoalService } from "../services/goals/goal-service.ts";
import { HarnessHistoryRetentionService } from "../services/harness-history-retention.ts";
import { HookBus } from "../services/hook-bus.ts";
import { MediaLibraryService } from "../services/media-library-service.ts";
import { MediaRetentionService } from "../services/media-retention.ts";
import type { MediaService } from "../services/media-service.ts";
import type { MemoryService } from "../services/memory-service.ts";
import { ModelRoleResolver } from "../services/model-role-routing.ts";
import type { OutboundService } from "../services/outbound.ts";
import type { PluginConversationService } from "../services/plugin-conversation-service.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PluginSettingsStore } from "../services/plugin-settings.ts";
import type { PluginStatusStore } from "../services/plugin-status.ts";
import type { PluginStorageStore } from "../services/plugin-storage.ts";
import type { PluginTaskService } from "../services/plugin-task-service.ts";
import { PromptHookService } from "../services/prompt-hooks.ts";
import { PromptService } from "../services/prompts.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import type { ReplyExpectationStore } from "../services/reply-expectations.ts";
import type { RepositoryService } from "../services/repository-service.ts";
import type { RequestService } from "../services/request-service.ts";
import { RestartCoordinator } from "../services/restart-coordinator.ts";
import { RuntimeUpdatePreparer } from "../services/runtime-update-preparer.ts";
import type { ScheduleService } from "../services/schedule-service.ts";
import { SessionBaselineStore } from "../services/session-baseline.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";
import type { SocialProfileService } from "../services/social-profile.ts";
import type { ToolCompressionService } from "../services/tool-compression.ts";
import type { UpgradePort } from "../services/upgrade-port.ts";
import type { WorkspaceNativeRunner } from "../services/workspace-native-runner.ts";
import type { WorkspaceTodoService } from "../services/workspace-todos.ts";
import type { WorkspaceService } from "../services/workspace.ts";
import { LifecycleChannelIngress } from "./channel-ingress.ts";
import { createConversationMessagingGraph } from "./conversation-wiring.ts";
import { createPlatformExecutionGraph } from "./platform-wiring.ts";
import { LifecycleModelRuntime } from "./model-runtime.ts";
import { reconcileLifecycleRestartSettlement } from "./ops-coordinator.ts";
import type { LifecycleToolExtensions } from "./tool-extensions.ts";
import { TurnAuthTracker } from "./turn-auth-tracker.ts";
import type { LifecycleOptions } from "./types.ts";
import type { LifecycleHostCallbacks } from "./wiring-types.ts";
import type { LifecycleGoalCoordinator } from "./goal-coordinator.ts";
import type { LifecycleTaskRuntime } from "./task-coordinator.ts";
import type { LifecycleWorkspaceCoordinator } from "./workspace-coordinator.ts";
import { createLifecycleRealtimeCoordinator } from "./realtime-coordinator.ts";
import type { RealtimeRuntimePort } from "../services/realtime/realtime-runtime-port.ts";
import { createPluginHostRealtimeBroker } from "../services/realtime/realtime-plugin-broker.ts";

export type { LifecycleHostCallbacks } from "./wiring-types.ts";

export interface LifecycleDomainGraph {
	readonly aiProviders: AiProviderRegistry;
	readonly backupDrillRoot: string | undefined;
	readonly backupDrills: BackupDrillScheduler;
	readonly cache: KeyvCache;
	readonly channelIngress: LifecycleChannelIngress;
	readonly channels: ChannelRegistry;
	readonly chatHistory: ChatHistoryService;
	readonly codingStore: DomainCodingStore;
	readonly contextProvider: DrizzleContextProvider;
	readonly conversationGateOverride: ConversationGatePort | undefined;
	readonly conversationPacing: ConversationPacingTracker;
	readonly conversationPolicy: ConversationPolicyService;
	readonly conversationRouter: ConversationRouter;
	readonly conversationRuns: ConversationRunService;
	readonly customLoggerProvided: boolean;
	readonly dataHygiene: DataHygieneService;
	readonly decisionModels: NativeDecisionModels;
	readonly dependencyInstaller: DependencyInstaller;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly executionLock: ConversationExecutionLock;
	readonly followUpIntents: FollowUpIntentStore;
	readonly github: GitHubService;
	readonly githubAuth: GitHubCliService;
	readonly goalCoordinator: LifecycleGoalCoordinator;
	readonly goals: GoalService;
	readonly harnessHistoryRetention: HarnessHistoryRetentionService;
	readonly hooks: HookBus;
	readonly logger: Logger;
	readonly logs: LogBuffer;
	readonly media: MediaService;
	readonly mediaLibrary: MediaLibraryService;
	readonly mediaRetention: MediaRetentionService;
	readonly memory: MemoryService;
	readonly modelOverride: ModelPort | undefined;
	readonly modelRoleResolver: ModelRoleResolver;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly modelUsageLedger: ModelUsageLedger;
	readonly progressNoticeMs: number | undefined;
	readonly outbound: OutboundService;
	readonly pluginConversations: PluginConversationService;
	readonly pluginDatabases: PluginDatabaseStore;
	readonly pluginHost: PluginHost;
	readonly pluginMigrations: MigrationRegistry;
	readonly pluginSettings: PluginSettingsStore;
	readonly pluginStatuses: PluginStatusStore;
	readonly pluginStorage: PluginStorageStore;
	readonly pluginTasks: PluginTaskService;
	readonly plugins: readonly TsukaimaPlugin[];
	readonly promptHooks: PromptHookService;
	readonly prompts: PromptService;
	readonly realtime: (RealtimeRuntimePort & { readonly shutdown: () => Promise<void> }) | undefined;
	readonly replyDispatcher: ReplyDispatcher;
	readonly replyExpectations: ReplyExpectationStore;
	readonly repository: RepositoryService;
	readonly requestService: RequestService;
	readonly restartCoordinator: RestartCoordinator;
	readonly runtimeLog: Logger;
	readonly schedules: ScheduleService;
	readonly sessionBaselines: SessionBaselineStore;
	readonly sessionMessaging: SessionMessagingService;
	readonly socialProfiles: SocialProfileService;
	readonly taskRuntime: LifecycleTaskRuntime;
	readonly toolCompression: ToolCompressionService;
	readonly toolExtensions: LifecycleToolExtensions;
	readonly turnAuth: TurnAuthTracker;
	readonly updatePreparer: NonNullable<LifecycleOptions["updatePreparer"]>;
	readonly upgrades: UpgradePort;
	readonly workspace: WorkspaceService;
	readonly workspaceCoordinator: LifecycleWorkspaceCoordinator;
	readonly workspaceNative: WorkspaceNativeRunner;
	readonly workspaceTodos: WorkspaceTodoService;
}

export function createLifecycleDomainGraph(
	config: TsukaimaConfig,
	options: LifecycleOptions | undefined,
	host: LifecycleHostCallbacks,
): LifecycleDomainGraph {
	const env = options?.env ?? process.env;
	const decisionModels = new NativeDecisionModels(env);
	const customLoggerProvided = options?.logger !== undefined;
	const logger =
		options?.logger ??
		createLogger({
			capacity: config.logBufferCapacity,
			level: config.logLevel,
			target: "tsukaima::server",
		});
	const logs = logger.buffer;
	const plugins = options?.plugins ?? builtinPlugins;
	const runtimeLog = logger.child("tsukaima::server::lifecycle");
	const modelUsageLedger = new ModelUsageLedger();
	const modelOverride = options?.model;
	const conversationGateOverride = options?.conversationGate;
	const backupDrillRoot = options?.backupDrill?.root ?? config.backupDrillRoot;
	const codingStore = new DomainCodingStore(host.domainDatabase);

	const refs: {
		aiProviders?: AiProviderRegistry;
		channels?: ChannelRegistry;
		conversationPolicy?: ConversationPolicyService;
		conversationRouter?: ConversationRouter;
		conversationRuns?: ConversationRunService;
		dataHygiene?: DataHygieneService;
		hooks?: HookBus;
		media?: MediaService;
		memory?: MemoryService;
		modelRoleResolver?: ModelRoleResolver;
		modelRuntime?: LifecycleModelRuntime;
		goalCoordinator?: LifecycleGoalCoordinator;
		pluginHost?: PluginHost;
		pluginSettings?: PluginSettingsStore;
		promptHooks?: PromptHookService;
		prompts?: PromptService;
		replyDispatcher?: ReplyDispatcher;
		requestService?: RequestService;
		schedules?: ScheduleService;
		sessionMessaging?: SessionMessagingService;
		taskRuntime?: LifecycleTaskRuntime;
		toolCompression?: ToolCompressionService;
		upgrades?: UpgradePort;
		workspace?: WorkspaceService;
		workspaceNative?: WorkspaceNativeRunner;
	} = {};

	const modelRoleResolver = new ModelRoleResolver({
		catalog: {
			active: () => refs.modelRuntime!.activeModelTarget(),
			all: () => refs.pluginHost!.listModels(),
			eligible: (capability) => refs.pluginHost!.listModels({ capability }),
		},
		policies: () => refs.modelRuntime!.routingPolicies,
		runtimeModelIds: async () => {
			const database = host.domainDatabase();
			if (database === undefined) return {};
			const settings = await readRuntimeSettings(database);
			return {
				...(settings.gateModelId === undefined
					? {}
					: { [MODEL_CAPABILITIES.decisionChoice]: settings.gateModelId }),
				...(settings.sidechatModelId === undefined
					? {}
					: { [MODEL_CAPABILITIES.sidechat]: settings.sidechatModelId }),
			};
		},
	});
	refs.modelRoleResolver = modelRoleResolver;

	const turnAuth = new TurnAuthTracker({
		conversationHost: host.conversationHost,
		conversationPolicy: () => refs.conversationPolicy!,
		domainDatabase: host.domainDatabase,
		pluginHost: () => refs.pluginHost!,
		pluginSettings: () => refs.pluginSettings!,
		promptHooks: () => refs.promptHooks!,
		prompts: () => refs.prompts!,
		replyDispatcher: () => refs.replyDispatcher!,
		runtimeLog,
		schedules: () => refs.schedules!,
		sessionIdForDurableConversation: host.sessionIdForDurableConversation,
	});

	const modelRuntime = new LifecycleModelRuntime({
		aiProviders: () => refs.aiProviders!,
		conversationHost: host.conversationHost,
		conversationPolicy: () => refs.conversationPolicy!,
		domainDatabase: host.domainDatabase,
		modelOverride,
		modelRoleResolver: () => modelRoleResolver,
		modelUsageLedger,
		pluginHost: () => refs.pluginHost!,
		runtimeLog,
	});
	refs.modelRuntime = modelRuntime;

	const channelIngress = new LifecycleChannelIngress({
		audit: host.audit,
		channels: () => refs.channels!,
		conversationRouter: () => refs.conversationRouter!,
		conversationRuns: () => refs.conversationRuns!,
		domainDatabase: host.domainDatabase,
		hooks: () => refs.hooks!,
		media: () => refs.media!,
		memory: () => refs.memory!,
		requestService: () => refs.requestService!,
		runtimeLog,
		schedules: () => refs.schedules!,
		sessionIdForDurableConversation: host.sessionIdForDurableConversation,
	});

	const cache = new KeyvCache({
		onError: (error) => {
			runtimeLog.warn("cache operation failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		},
		path: join(config.dataDir, "cache.sqlite"),
	});
	const conversationRuns = new ConversationRunService({ database: host.domainDatabase });
	refs.conversationRuns = conversationRuns;

	const harnessHistoryRetention = new HarnessHistoryRetentionService({
		database: host.domainDatabase,
		episodeArchiver: () => refs.memory?.episodeArchiver(),
		...(config.harnessHistoryRetentionInitialDelayMs === undefined
			? {}
			: { initialDelayMs: config.harnessHistoryRetentionInitialDelayMs }),
		...(config.harnessHistoryRetentionIntervalMs === undefined
			? {}
			: { intervalMs: config.harnessHistoryRetentionIntervalMs }),
		logger: runtimeLog,
	});

	const mediaLibrary = new MediaLibraryService({
		audit: host.audit,
		database: host.domainDatabase,
		media: () => refs.media!,
		pluginDatabaseDir: join(config.dataDir, "plugins"),
	});

	const mediaRetention = new MediaRetentionService({
		audit: host.audit,
		database: host.domainDatabase,
		logger: runtimeLog,
		media: () => refs.media!,
		pluginDatabaseDir: join(config.dataDir, "plugins"),
	});

	const backupDrills = new BackupDrillScheduler({
		intervalMs: options?.backupDrill?.intervalMs ?? config.backupDrillIntervalMs ?? 0,
		logger: runtimeLog,
		run:
			options?.backupDrill?.run ??
			(async () => {
				const report = await host.runBackupDrill();
				return {
					...(report.error === undefined ? {} : { error: report.error }),
					ok: report.ok,
					reportPath: report.reportPath,
					runId: report.runId,
				};
			}),
	});
	const executionLock = new ConversationExecutionLock();
	const hooks = new HookBus(logger);
	refs.hooks = hooks;
	const sessionBaselines = new SessionBaselineStore(host.domainDatabase, runtimeLog);
	const prompts = new PromptService(host.domainDatabase, host.audit);
	refs.prompts = prompts;
	const promptHooks = new PromptHookService({ database: host.domainDatabase, logger: runtimeLog });
	refs.promptHooks = promptHooks;

	const dependencyInstaller =
		options?.dependencyInstaller ??
		new DependencyInstaller({ logger: runtimeLog, repositoryRoot: config.repositoryRoot });
	const updatePreparer =
		options?.updatePreparer ??
		new RuntimeUpdatePreparer({
			dependencyInstaller,
			logger: runtimeLog,
			repositoryRoot: config.repositoryRoot,
			webDistDir: config.webDistDir,
		});
	const restartCoordinator = new RestartCoordinator({
		audit: host.audit,
		database: host.domainDatabase,
		hooks: promptHooks,
		logger: runtimeLog,
		onSettled: (intent, outcome) =>
			reconcileLifecycleRestartSettlement({
				codingStore,
				intent,
				outcome,
				runtimeLog,
				upgrades: refs.upgrades,
			}),
		prepareUpdate: async () => {
			await updatePreparer.prepare();
		},
	});

	const messaging = createConversationMessagingGraph({
		activeTasksHint: (id) => refs.taskRuntime?.activeTasksHint(id) ?? Promise.resolve(undefined),
		channelIngress,
		config,
		conversationRuns,
		executionLock,
		hooks,
		host,
		modelRoleResolver,
		modelRuntime,
		onNotebookPatched: (event) => refs.goalCoordinator?.noteNotebookPatched(event),
		options,
		pluginHost: () => refs.pluginHost!,
		promptHooks,
		prompts,
		runtimeLog,
		sessionBaselines,
		turnAuth,
	});
	const {
		channels,
		chatHistory,
		contextProvider,
		conversationPacing,
		conversationPolicy,
		conversationRouter,
		followUpIntents,
		media,
		memory,
		outbound,
		pluginDatabases,
		pluginMigrations,
		pluginSettings,
		pluginStatuses,
		pluginStorage,
		pluginTasks,
		replyDispatcher,
		replyExpectations,
		requestService,
		socialProfiles,
	} = messaging;
	refs.channels = channels;
	refs.media = media;
	refs.memory = memory;
	refs.conversationPolicy = conversationPolicy;
	refs.conversationRouter = conversationRouter;
	refs.requestService = requestService;
	refs.pluginSettings = pluginSettings;
	refs.memory = memory;
	refs.replyDispatcher = replyDispatcher;

	const platform = createPlatformExecutionGraph({
		cache,
		channels,
		chatHistory,
		codingStore,
		config,
		conversationPacing,
		conversationPolicy,
		conversationRouter,
		conversationRuns,
		dependencyInstaller,
		env,
		executionLock,
		followUpIntents,
		hooks,
		host,
		logger,
		media,
		memory,
		modelOverride,
		modelRoleResolver,
		modelRuntime,
		modelUsageLedger,
		options,
		outbound,
		pluginDatabases,
		pluginMigrations,
		pluginSettings,
		pluginStatuses,
		pluginStorage,
		pluginTasks,
		plugins,
		promptHooks,
		prompts,
		replyDispatcher,
		requestService,
		restartCoordinator,
		runtimeLog,
		socialProfiles,
		turnAuth,
		updatePreparer,
	});
	const {
		aiProviders,
		dataHygiene,
		github,
		githubAuth,
		goalCoordinator,
		goals,
		pluginConversations,
		pluginHost,
		realtimeLeaseManager,
		repository,
		schedules,
		sessionMessaging,
		taskRuntime,
		toolCompression,
		toolExtensions,
		upgrades,
		workspace,
		workspaceCoordinator,
		workspaceNative,
		workspaceTodos,
	} = platform;
	refs.schedules = schedules;
	refs.taskRuntime = taskRuntime;
	refs.upgrades = upgrades;
	refs.goalCoordinator = goalCoordinator;
	refs.pluginHost = pluginHost;
	refs.aiProviders = aiProviders;

	const realtime = createLifecycleRealtimeCoordinator({
		audit: host.audit,
		broker: createPluginHostRealtimeBroker(() => pluginHost),
		domainDatabase: host.domainDatabase,
		goals: () => goals,
		invokeRpc: (method, input) => pluginHost.invokeRpc(method, input),
		leaseManager: realtimeLeaseManager,
		ledger: modelUsageLedger,
		memory: () => memory,
		runtimeLog,
	});

	return {
		aiProviders,
		backupDrillRoot,
		backupDrills,
		cache,
		channelIngress,
		channels,
		chatHistory,
		codingStore,
		contextProvider,
		conversationGateOverride,
		conversationPacing,
		conversationPolicy,
		conversationRouter,
		conversationRuns,
		customLoggerProvided,
		dataHygiene,
		decisionModels,
		dependencyInstaller,
		env,
		executionLock,
		followUpIntents,
		github,
		githubAuth,
		goalCoordinator,
		goals,
		harnessHistoryRetention,
		hooks,
		logger,
		logs,
		media,
		mediaLibrary,
		mediaRetention,
		memory,
		modelOverride,
		modelRoleResolver,
		modelRuntime,
		modelUsageLedger,
		progressNoticeMs: options?.reply?.progressNoticeMs,
		outbound,
		pluginConversations,
		pluginDatabases,
		pluginHost,
		pluginMigrations,
		pluginSettings,
		pluginStatuses,
		pluginStorage,
		pluginTasks,
		plugins,
		promptHooks,
		prompts,
		realtime,
		replyDispatcher,
		replyExpectations,
		repository,
		requestService,
		restartCoordinator,
		runtimeLog,
		schedules,
		sessionBaselines,
		sessionMessaging,
		socialProfiles,
		taskRuntime,
		toolCompression,
		toolExtensions,
		turnAuth,
		updatePreparer,
		upgrades,
		workspace,
		workspaceCoordinator,
		workspaceNative,
		workspaceTodos,
	};
}

export class LifecycleServiceContainer {
	readonly config: TsukaimaConfig;
	readonly startedAtMs = Date.now();
	readonly backupDrills: BackupDrillScheduler;
	readonly cache: KeyvCache;
	readonly channels: ChannelRegistry;
	readonly contextProvider: DrizzleContextProvider;
	readonly conversationPacing: ConversationPacingTracker;
	readonly conversationPolicy: ConversationPolicyService;
	readonly conversationRouter: ConversationRouter;
	readonly conversationRuns: ConversationRunService;
	readonly hooks: HookBus;
	readonly aiProviders: AiProviderRegistry;
	readonly pluginHost: PluginHost;
	readonly pluginMigrations: MigrationRegistry;
	readonly pluginDatabases: PluginDatabaseStore;
	readonly pluginSettings: PluginSettingsStore;
	readonly pluginStatuses: PluginStatusStore;
	readonly pluginStorage: PluginStorageStore;
	readonly pluginTasks: PluginTaskService;
	readonly pluginConversations: PluginConversationService;
	readonly executionLock: ConversationExecutionLock;
	readonly memory: MemoryService;
	readonly chatHistory: ChatHistoryService;
	readonly socialProfiles: SocialProfileService;
	readonly media: MediaService;
	readonly mediaLibrary: MediaLibraryService;
	readonly mediaRetention: MediaRetentionService;
	readonly promptHooks: PromptHookService;
	readonly prompts: PromptService;
	readonly realtime: RealtimeRuntimePort | undefined;
	readonly replyExpectations: ReplyExpectationStore;
	readonly followUpIntents: FollowUpIntentStore;
	readonly github: GitHubService;
	readonly githubAuth: GitHubCliService;
	readonly goals: GoalService;
	readonly harnessHistoryRetention: HarnessHistoryRetentionService;
	readonly replyDispatcher: ReplyDispatcher;
	readonly sessionBaselines: SessionBaselineStore;
	readonly outbound: OutboundService;
	readonly requestService: RequestService;
	readonly repository: RepositoryService;
	readonly schedules: ScheduleService;
	readonly restartCoordinator: RestartCoordinator;
	readonly dependencyInstaller: DependencyInstaller;
	readonly updatePreparer: NonNullable<LifecycleOptions["updatePreparer"]>;
	readonly sessionMessaging: SessionMessagingService;
	readonly upgrades: UpgradePort;
	readonly agentTasks: LifecycleTaskRuntime["manager"];
	readonly agentTaskStore: LifecycleTaskRuntime["store"];
	readonly workspace: WorkspaceService;
	readonly workspaceTodos: WorkspaceTodoService;
	readonly workspaceNative: WorkspaceNativeRunner;
	readonly toolCompression: ToolCompressionService;
	readonly dataHygiene: DataHygieneService;
	readonly logs: LogBuffer;
	readonly logger: Logger;
	readonly modelUsageLedger: ModelUsageLedger;
	readonly modelRoleResolver: ModelRoleResolver;
	protected readonly graph: LifecycleDomainGraph;

	protected constructor(config: TsukaimaConfig, g: LifecycleDomainGraph) {
		this.config = config;
		this.graph = g;
		this.aiProviders = g.aiProviders;
		this.backupDrills = g.backupDrills;
		this.cache = g.cache;
		this.channels = g.channels;
		this.chatHistory = g.chatHistory;
		this.contextProvider = g.contextProvider;
		this.conversationPacing = g.conversationPacing;
		this.conversationPolicy = g.conversationPolicy;
		this.conversationRouter = g.conversationRouter;
		this.conversationRuns = g.conversationRuns;
		this.dataHygiene = g.dataHygiene;
		this.dependencyInstaller = g.dependencyInstaller;
		this.executionLock = g.executionLock;
		this.followUpIntents = g.followUpIntents;
		this.github = g.github;
		this.githubAuth = g.githubAuth;
		this.goals = g.goals;
		this.harnessHistoryRetention = g.harnessHistoryRetention;
		this.hooks = g.hooks;
		this.logger = g.logger;
		this.logs = g.logs;
		this.media = g.media;
		this.mediaLibrary = g.mediaLibrary;
		this.mediaRetention = g.mediaRetention;
		this.memory = g.memory;
		this.modelRoleResolver = g.modelRoleResolver;
		this.modelUsageLedger = g.modelUsageLedger;
		this.outbound = g.outbound;
		this.pluginConversations = g.pluginConversations;
		this.pluginDatabases = g.pluginDatabases;
		this.pluginHost = g.pluginHost;
		this.pluginMigrations = g.pluginMigrations;
		this.pluginSettings = g.pluginSettings;
		this.pluginStatuses = g.pluginStatuses;
		this.pluginStorage = g.pluginStorage;
		this.pluginTasks = g.pluginTasks;
		this.promptHooks = g.promptHooks;
		this.prompts = g.prompts;
		this.realtime = g.realtime;
		this.replyDispatcher = g.replyDispatcher;
		this.replyExpectations = g.replyExpectations;
		this.repository = g.repository;
		this.requestService = g.requestService;
		this.restartCoordinator = g.restartCoordinator;
		this.schedules = g.schedules;
		this.sessionBaselines = g.sessionBaselines;
		this.sessionMessaging = g.sessionMessaging;
		this.socialProfiles = g.socialProfiles;
		this.agentTasks = g.taskRuntime.manager;
		this.agentTaskStore = g.taskRuntime.store;
		this.toolCompression = g.toolCompression;
		this.updatePreparer = g.updatePreparer;
		this.upgrades = g.upgrades;
		this.workspace = g.workspace;
		this.workspaceNative = g.workspaceNative;
		this.workspaceTodos = g.workspaceTodos;
	}
}
