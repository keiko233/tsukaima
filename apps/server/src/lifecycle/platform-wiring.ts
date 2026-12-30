import { join } from "node:path";
import type { KeyvCache } from "@tsukaima/cache";
import type { DomainCodingStore } from "@tsukaima/coding";
import type { ConversationExecutionLock, ModelPort, ModelUsageLedger } from "@tsukaima/core";
import type { MigrationRegistry, PluginDatabaseStore } from "@tsukaima/plugin-registry";
import type { TsukaimaPlugin } from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import { AiProviderRegistry } from "../services/ai-provider-registry.ts";
import type { ChannelRegistry } from "../services/channel-registry.ts";
import type { ChatHistoryService } from "../services/chat-history-service.ts";
import type { ConversationPacingTracker } from "../services/conversation-pacing.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { ConversationRouter } from "../services/conversation-router.ts";
import type { ConversationRunService } from "../services/conversation-runs.ts";
import { DataHygieneService } from "../services/data-hygiene.ts";
import type { DependencyInstaller } from "../services/dependency-installer.ts";
import type { FollowUpIntentStore } from "../services/follow-up-intents.ts";
import { GitHubCliService, githubHostFromApiUrl } from "../services/github-cli-service.ts";
import { createUpgradePort } from "./upgrade-wiring.ts";
import { GitHubService } from "../services/github-service.ts";
import type { GoalService } from "../services/goals/goal-service.ts";
import type { HookBus } from "../services/hook-bus.ts";
import type { MediaService } from "../services/media-service.ts";
import { createGoalNotebookResolver } from "../services/goals/goal-notebook-resolver.ts";
import type { MemoryService } from "../services/memory-service.ts";
import type { OutboundService } from "../services/outbound.ts";
import { PluginConversationService } from "../services/plugin-conversation-service.ts";
import { PluginHost } from "../services/plugin-host.ts";
import type { PluginSettingsStore } from "../services/plugin-settings.ts";
import type { PluginStatusStore } from "../services/plugin-status.ts";
import type { PluginStorageStore } from "../services/plugin-storage.ts";
import type { PluginTaskService } from "../services/plugin-task-service.ts";
import type { PromptHookService } from "../services/prompt-hooks.ts";
import type { PromptService } from "../services/prompts.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import { RepositoryLock } from "../services/repository-lock.ts";
import { RepositoryService } from "../services/repository-service.ts";
import type { RequestService } from "../services/request-service.ts";
import type { RestartCoordinator } from "../services/restart-coordinator.ts";
import { ScheduleExecutionService } from "../services/schedule-executor.ts";
import { ScheduleService } from "../services/schedule-service.ts";
import { resolveExternalScheduleSession } from "../services/schedule-tool-target.ts";
import { SessionMessagingService } from "../services/session-messaging.ts";
import type { SocialProfileService } from "../services/social-profile.ts";
import { ToolCompressionService } from "../services/tool-compression.ts";
import type { UpgradePort } from "../services/upgrade-port.ts";
import type { WorkspaceNativeRunner } from "../services/workspace-native-runner.ts";
import type { WorkspaceProposalService } from "../services/workspace-proposals.ts";
import { WorkspaceReferenceService } from "../services/workspace-references.ts";
import { WorkspaceSqlService } from "../services/workspace-sql.ts";
import { WorkspaceTodoService } from "../services/workspace-todos.ts";
import type { WorkspaceService } from "../services/workspace.ts";
import type { LifecycleHostCallbacks } from "./wiring-types.ts";
import type { ModelRoleResolver } from "../services/model-role-routing.ts";
import type { LifecycleModelRuntime } from "./model-runtime.ts";
import {
	createDefaultPluginBindings,
	createStickerHygienePort,
	listPluginMcpServers,
	resolveMediaLocalFileAllowedRoots,
} from "./plugin-bindings.ts";
import {
	createLifecycleToolExtensions,
	reservedModelToolNames,
	type LifecycleToolExtensions,
} from "./tool-extensions.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";
import type { LifecycleOptions } from "./types.ts";
import { LifecycleGoalCoordinator } from "./goal-coordinator.ts";
import { createGoalSessionAuthHandler } from "./goal-shell-guard.ts";
import { createLifecycleTaskRuntime, type LifecycleTaskRuntime } from "./task-coordinator.ts";
import { LifecycleWorkspaceCoordinator } from "./workspace-coordinator.ts";
import { TargetExecutionLeaseManager } from "../services/realtime/target-execution-lease.ts";

export interface PlatformExecutionGraph {
	readonly aiProviders: AiProviderRegistry;
	readonly dataHygiene: DataHygieneService;
	readonly github: GitHubService;
	readonly githubAuth: GitHubCliService;
	readonly goalCoordinator: LifecycleGoalCoordinator;
	readonly goals: GoalService;
	readonly pluginConversations: PluginConversationService;
	readonly pluginHost: PluginHost;
	readonly realtimeLeaseManager: TargetExecutionLeaseManager;
	readonly repository: RepositoryService;
	readonly schedules: ScheduleService;
	readonly sessionMessaging: SessionMessagingService;
	readonly taskRuntime: LifecycleTaskRuntime;
	readonly toolCompression: ToolCompressionService;
	readonly toolExtensions: LifecycleToolExtensions;
	readonly upgrades: UpgradePort;
	readonly workspace: WorkspaceService;
	readonly workspaceProposals: WorkspaceProposalService;
	readonly workspaceCoordinator: LifecycleWorkspaceCoordinator;
	readonly workspaceNative: WorkspaceNativeRunner;
	readonly workspaceTodos: WorkspaceTodoService;
}

export function createPlatformExecutionGraph(params: {
	readonly cache: KeyvCache;
	readonly channels: ChannelRegistry;
	readonly chatHistory: ChatHistoryService;
	readonly codingStore: DomainCodingStore;
	readonly config: TsukaimaConfig;
	readonly conversationPacing: ConversationPacingTracker;
	readonly conversationPolicy: ConversationPolicyService;
	readonly conversationRouter: ConversationRouter;
	readonly conversationRuns: ConversationRunService;
	readonly dependencyInstaller: DependencyInstaller;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly executionLock: ConversationExecutionLock;
	readonly followUpIntents: FollowUpIntentStore;
	readonly hooks: HookBus;
	readonly host: LifecycleHostCallbacks;
	readonly logger: Logger;
	readonly media: MediaService;
	readonly memory: MemoryService;
	readonly modelOverride: ModelPort | undefined;
	readonly modelRoleResolver: ModelRoleResolver;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly modelUsageLedger: ModelUsageLedger;
	readonly onInboxChanged?: (() => void) | undefined;
	readonly options: LifecycleOptions | undefined;
	readonly outbound: OutboundService;
	readonly pluginDatabases: PluginDatabaseStore;
	readonly pluginMigrations: MigrationRegistry;
	readonly pluginSettings: PluginSettingsStore;
	readonly pluginStatuses: PluginStatusStore;
	readonly pluginStorage: PluginStorageStore;
	readonly pluginTasks: PluginTaskService;
	readonly plugins: readonly TsukaimaPlugin[];
	readonly promptHooks: PromptHookService;
	readonly prompts: PromptService;
	readonly replyDispatcher: ReplyDispatcher;
	readonly requestService: RequestService;
	readonly restartCoordinator: RestartCoordinator;
	readonly runtimeLog: Logger;
	readonly socialProfiles: SocialProfileService;
	readonly turnAuth: TurnAuthTracker;
	readonly updatePreparer: NonNullable<LifecycleOptions["updatePreparer"]>;
}): PlatformExecutionGraph {
	const {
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
		onInboxChanged,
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
	} = params;
	const localRefs: {
		aiProviders?: AiProviderRegistry;
		dataHygiene?: DataHygieneService;
		goals?: GoalService;
		pluginHost?: PluginHost;
		sessionMessaging?: SessionMessagingService;
		toolCompression?: ToolCompressionService;
	} = {};

	const workspaceTodos = new WorkspaceTodoService({ database: host.domainDatabase });
	const workspaceReferences = new WorkspaceReferenceService({ database: host.domainDatabase });
	const workspaceSql = new WorkspaceSqlService({ database: host.domainDatabase });

	const workspaceCoordinator = new LifecycleWorkspaceCoordinator({
		aiProviders: () => localRefs.aiProviders!,
		audit: host.audit,
		codingStore,
		config,
		conversationHost: host.conversationHost,
		conversationPolicy,
		conversationRuns,
		currentState: host.currentState,
		dataHygiene: () => localRefs.dataHygiene!,
		domainDatabase: host.domainDatabase,
		harnessPersistence: host.harnessPersistence,
		hooks,
		media,
		memory: () => memory,
		modelOverride,
		modelRuntime,
		pluginHost: () => localRefs.pluginHost!,
		pluginSettings: () => pluginSettings,
		prompts,
		restartCoordinator,
		runtimeLog,
		sessionMessaging: () => localRefs.sessionMessaging!,
		toolCompression: () => localRefs.toolCompression!,
		turnAuth,
		workspaceReferences,
		workspaceTodos,
	});
	const workspaceNative = workspaceCoordinator.createWorkspaceNativeRunner();

	const sessionMessaging = new SessionMessagingService({
		abortWorkspace: (sessionId) => workspaceNative.abort(sessionId),
		applyToolPolicy: async (sessionId, durableConversationId) => {
			const policy = await conversationPolicy.effectivePolicy(sessionId);
			await turnAuth.applySessionToolPolicy(durableConversationId, policy);
		},
		audit: host.audit,
		cancelPendingOutput: (durableConversationId) =>
			replyDispatcher.cancelPendingOutput(durableConversationId),
		database: host.domainDatabase,
		dispatchWorkspace: (input) => workspaceNative.dispatch(input),
		hooks: promptHooks,
		host: host.conversationHost,
		logger: runtimeLog,
		media,
		onQueueChanged: (sessionId) => {
			hooks.emitDetached("queue.changed", { sessionId });
		},
		workspaceQueue: {
			cancel: (sessionId, id) => workspaceNative.cancelQueuedMessage(sessionId, id),
			isRunning: (sessionId) => workspaceNative.isRunning(sessionId),
			list: (sessionId) => workspaceNative.listQueue(sessionId),
			promote: (sessionId, id) => workspaceNative.promoteQueuedMessage(sessionId, id),
		},
		prepareTurn: (sessionId, input) =>
			workspaceCoordinator.prepareNativeWorkspaceTurn(sessionId, input),
		notifyMessageReceived: ({ chatObjectId, messageId: inboundMessageId, sessionId }) => {
			hooks.emitDetached("message.received", {
				channelId: "webui",
				chatObjectId,
				envelope: { id: inboundMessageId },
				sessionId,
			});
		},
		policy: {
			ensureHostPolicy: (sessionId, durableConversationId) =>
				conversationPolicy.ensureHostPolicy(sessionId, durableConversationId),
		},
		runs: () => conversationRuns,
	});
	localRefs.sessionMessaging = sessionMessaging;

	const scheduleExecution = new ScheduleExecutionService({
		audit: host.audit,
		channels,
		database: host.domainDatabase,
		logger: runtimeLog,
		messaging: sessionMessaging,
		policy: conversationPolicy,
		resolveReceivingSession: async (targetChat) => {
			if (
				(targetChat.kind !== "private" && targetChat.kind !== "group") ||
				targetChat.channelId === null ||
				targetChat.platformConversationId === null
			) {
				return undefined;
			}
			const conversationKey =
				targetChat.kind === "group"
					? { groupId: targetChat.platformConversationId, kind: "group" as const }
					: { kind: "private" as const, peerId: targetChat.platformConversationId };
			return (
				await conversationRouter.resolveSession(
					{ channelId: targetChat.channelId, conversationKey },
					targetChat.title,
				)
			).sessionId;
		},
		runs: () => conversationRuns,
	});
	const schedules = new ScheduleService({
		audit: host.audit,
		database: host.domainDatabase,
		executor: scheduleExecution,
		logger: runtimeLog,
		onChanged: (change) => {
			hooks.emitDetached("schedule.changed", {
				actionKind: change.actionKind,
				nextRunAt: change.nextRunAt,
				scheduleId: change.id,
				sessionId: change.targetSessionId,
				status: change.status,
			});
		},
	});

	const repositoryLock = new RepositoryLock();
	const workspace = workspaceCoordinator.createWorkspaceService(workspaceNative);
	const workspaceProposals = workspaceCoordinator.createWorkspaceProposalService(
		workspaceNative,
		repositoryLock,
	);
	const repository = new RepositoryService({
		allowPush: config.allowPush,
		logger: runtimeLog,
		repositoryPath: config.repositoryRoot,
	});
	const githubAuth = new GitHubCliService({
		dataDir: config.dataDir,
		host: githubHostFromApiUrl(config.githubApiUrl),
		logger: runtimeLog,
	});
	const github = new GitHubService({
		apiBaseUrl: config.githubApiUrl,
		auth: githubAuth,
		logger: runtimeLog,
		repositoryPath: config.repositoryRoot,
	});
	const upgrades = createUpgradePort({
		config,
		image: { audit: host.audit, database: host.domainDatabase, logger: runtimeLog },
		source: () => ({
			audit: host.audit,
			coding: codingStore,
			database: host.domainDatabase,
			defaultRemote: config.upgradeRemote,
			dependencyInstaller,
			ensureWorktree: (taskId) => workspaceCoordinator.ensureWorkspaceWorktree(taskId),
			logger: runtimeLog,
			onStatusChanged: onInboxChanged,
			repositoryLock,
			repositoryRoot: config.repositoryRoot,
			restart: { cancel: host.cancelRestart, schedule: host.scheduleRestart },
			token: () => github.gitCredential(),
			updatePreparer,
			workspace,
		}),
	});

	const pluginConversations = new PluginConversationService({
		audit: host.audit,
		channels,
		database: host.domainDatabase,
		host: host.conversationHost,
		lock: executionLock,
		logger: runtimeLog,
		policy: conversationPolicy,
		promptContext: (sessionId) => turnAuth.renderInjectedPromptHooks(sessionId),
		replyDispatcher,
	});

	const taskRuntime = createLifecycleTaskRuntime({
		audit: host.audit,
		config,
		conversationHost: host.conversationHost,
		domainDatabase: host.domainDatabase,
		goals: () => localRefs.goals,
		hooks,
		onInboxChanged,
		pluginHost: () => localRefs.pluginHost!,
		promptHooks,
		runtimeLog,
		sessionMessaging: () => localRefs.sessionMessaging!,
		turnAuth,
	});

	const pluginBindings = createDefaultPluginBindings({
		baseBindings: options?.pluginBindings,
		channels,
		chatHistory,
		config,
		conversationGate: host.conversationGateService,
		conversationPolicy,
		conversationRouter: () => conversationRouter,
		externalJobDriver: taskRuntime.externalJobPort,
		mcpOAuthCallback: host.mcpOAuthCallback,
		media,
		memory,
		modelUsageLedger,
		pluginHost: () => localRefs.pluginHost!,
		routingPolicies: () => modelRuntime.routingPolicies,
		runtimeLog,
		socialProfiles,
	});

	const pluginHost = new PluginHost({
		audit: host.audit,
		bindings: pluginBindings,
		cache,
		channels,
		conversationCapabilities: (conversationId) =>
			conversationPolicy.capabilitiesForDurableConversation(conversationId),
		conversationRole: (conversationId) =>
			conversationPolicy.roleForDurableConversation(conversationId),
		turnSender: (conversationId) => turnAuth.boundTurnSender(conversationId),
		scheduledAdminPrincipal: async (conversationId, toolName) =>
			turnAuth.goalAdminPrincipal(conversationId, toolName) ??
			turnAuth.workspaceCompletionAdminPrincipal(conversationId) ??
			(await turnAuth.boundScheduledAdminPrincipal(conversationId)),
		conversations: pluginConversations,
		followUps: followUpIntents,
		database: host.domainDatabase,
		hooks,
		logger,
		migrations: pluginMigrations,
		media,
		mediaLocalFileAllowedRoots: resolveMediaLocalFileAllowedRoots(config.dataDir),
		mediaStagingDir: join(config.dataDir, "tmp", "mcp-media"),
		outbound,
		pluginDatabases,
		reservedToolNames: reservedModelToolNames,
		onModelMessage: (message, pluginId) => {
			modelUsageLedger.record(
				message as Parameters<typeof modelUsageLedger.record>[0],
				`plugin:${pluginId}`,
			);
		},
		onHostModelMessage: (message, capability) => {
			modelUsageLedger.record(message as Parameters<typeof modelUsageLedger.record>[0], capability);
		},
		plugins,
		requests: requestService,
		settings: pluginSettings,
		statuses: pluginStatuses,
		storage: pluginStorage,
		tasks: pluginTasks,
	});
	localRefs.pluginHost = pluginHost;

	const aiProviders = new AiProviderRegistry({
		database: host.domainDatabase,
		env,
		logger: logger.child("tsukaima::server::ai-providers"),
		pluginHost: () => pluginHost,
	});
	aiProviders.onChange(() => host.refreshActiveModelProvider());
	localRefs.aiProviders = aiProviders;

	const toolCompression = new ToolCompressionService({
		audit: host.audit,
		database: host.domainDatabase,
		hooks,
		isWorkspaceRunning: (sessionId) => workspaceNative.isRunning(sessionId),
		listMcpServers: () => listPluginMcpServers(pluginHost),
		logger,
		pluginHost,
		rawHostTools: () => host.conversationHost()?.rawTools() ?? [],
		workspace: () => workspace,
	});
	localRefs.toolCompression = toolCompression;

	const dataHygiene = new DataHygieneService({
		audit: host.audit,
		database: host.domainDatabase,
		isWorkspaceRunning: (sessionId) => workspaceNative.isRunning(sessionId),
		logger,
		memory: () => memory,
		onBeforeWriteRun: async () => {
			const report = await host.runBackupDrill();
			if (!report.ok) {
				throw new Error(report.error ?? "Backup drill failed before hygiene write run");
			}
		},
		sticker: () => createStickerHygienePort(pluginHost),
		workspace: () => workspace,
	});
	localRefs.dataHygiene = dataHygiene;

	const realtimeLeaseManager = new TargetExecutionLeaseManager();
	const goalCoordinator = new LifecycleGoalCoordinator({
		audit: host.audit,
		conversationHost: host.conversationHost,
		domainDatabase: host.domainDatabase,
		hooks,
		memory: () => memory,
		modelRoleResolver,
		onGoalSessionStarted: createGoalSessionAuthHandler({
			conversationHost: host.conversationHost,
			pluginHost: () => pluginHost,
			turnAuth,
		}),
		pluginHost: () => pluginHost,
		resolveNotebook: createGoalNotebookResolver(() => memory.vfs),
		runtimeLog,
		sessionMessaging: () => sessionMessaging,
		targetLease: realtimeLeaseManager,
	});
	localRefs.goals = goalCoordinator.service;

	const toolExtensions = createLifecycleToolExtensions({
		activeModelProviderId: () => modelRuntime.activeProviderId,
		applyRuntimeSettings: host.applyRuntimeSettings,
		audit: host.audit,
		config,
		conversationPacing,
		conversationPolicy,
		dataHygiene,
		domainDatabase: host.domainDatabase,
		env,
		goals: goalCoordinator.service,
		media,
		pluginHost,
		promptHooks,
		resolveExternalScheduleSession: (target, defaultChannelId, resolveOptions) =>
			resolveExternalScheduleSession({
				createIfMissing: resolveOptions.createIfMissing,
				database: host.domainDatabase(),
				defaultChannelId,
				router: conversationRouter,
				target,
			}),
		resolveOriginRunId: (durableConversationId) =>
			host.conversationHost()?.activeOperationId(durableConversationId),
		restartCoordinator,
		runtimeLog,
		schedules,
		sessionMessaging,
		setPluginEnabled: host.setPluginEnabled,
		taskManager: taskRuntime.manager,
		toolCompression,
		turnAuth,
		updatePluginConfig: host.updatePluginConfig,
		workspace,
		workspaceReferences,
		workspaceSql,
		workspaceTodos,
	});

	return {
		aiProviders,
		dataHygiene,
		github,
		githubAuth,
		goalCoordinator,
		goals: goalCoordinator.service,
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
		workspaceProposals,
		workspaceCoordinator,
		workspaceNative,
		workspaceTodos,
	};
}
