import { join } from "node:path";
import {
	ConversationExecutionLock,
	ModelPolicyRouter,
	ModelUsageLedger,
	TanStackConversationHost,
	composeInterjectPrompt,
	modelPortToTextAdapter,
	type ActivityWindowEvent,
	type AdmittedTurn,
	type ConversationGatePort,
	type DurableExtension,
	type FastLaneInterjectInput,
	type FastLaneInterjectResult,
	type LiveRunSnapshot,
	type ModelPort,
	type ModelPolicy,
	type TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import { DomainCodingStore } from "@tsukaima/coding";
import { media, type TsukaimaDatabase } from "@tsukaima/db";
import { KeyvCache } from "@tsukaima/cache";
import { eq } from "drizzle-orm";
import {
	MODEL_CAPABILITIES,
	type AuditEntry,
	type PluginModelReasoningLevel,
	type TsukaimaPlugin,
} from "@tsukaima/sdk";
import type { McpOAuthCallbackOutcome, McpOAuthCallbackParams } from "@tsukaima-plugin/mcp";
import { normalizeReplyAsQuote, ONEBOT_PLUGIN_ID } from "@tsukaima-plugin/onebot-napcat";
import { buildAnimatedFrameSheet, isAnimatedImage } from "@tsukaima-plugin/sticker-meme";
import { MigrationRegistry, PluginDatabaseStore } from "@tsukaima/plugin-registry";
import type { BackupDrillReport } from "@tsukaima/migration";
import {
	messagePartsText,
	type ChannelNotice,
	type ChannelRequest,
	type MessageEnvelope,
	type MessagePart,
	type RestartMode,
	type RestartStatus,
	type WorkspaceTaskStatus,
} from "@tsukaima/contracts";
import { loadConfig, type TsukaimaConfig } from "./config.ts";
import { createLogger, LogBuffer, type DailyFileLogSink, type Logger } from "./logging.ts";
import { readRuntimeSettings, type RuntimeSettings } from "./runtime-settings.ts";
import { builtinPlugins } from "./plugins/builtin.ts";
import { BackupDrillScheduler } from "./services/backup-drill-scheduler.ts";
import { ChannelRegistry } from "./services/channel-registry.ts";
import { AiProviderRegistry } from "./services/ai-provider-registry.ts";
import { ToolCompressionService } from "./services/tool-compression.ts";
import { DataHygieneService } from "./services/data-hygiene.ts";
import { ConversationGateService } from "./services/conversation-gate.ts";
import { createNativeDecisionProviders, NativeDecisionModels } from "./services/decision-models.ts";
import { ConversationPacingTracker } from "./services/conversation-pacing.ts";
import { ConversationPolicyService } from "./services/conversation-policy.ts";
import { ConversationRouter } from "./services/conversation-router.ts";
import { ConversationRunService } from "./services/conversation-runs.ts";
import type { DrizzleContextProvider } from "./services/context-provider.ts";
import { ChatSnapshotService } from "./services/chat-snapshot.ts";
import { MemoryService } from "./services/memory-service.ts";
import { ChatHistoryService } from "./services/chat-history-service.ts";
import { SocialProfileService } from "./services/social-profile.ts";
import { InboundMediaResolver } from "./services/inbound-media.ts";
import { isDirectSendToolName } from "./services/tool-names.ts";
import { MediaService } from "./services/media-service.ts";
import { HookBus } from "./services/hook-bus.ts";
import { PluginConversationService } from "./services/plugin-conversation-service.ts";
import { PluginHost } from "./services/plugin-host.ts";
import { PluginSettingsStore } from "./services/plugin-settings.ts";
import { PluginStatusStore } from "./services/plugin-status.ts";
import { PluginStorageStore } from "./services/plugin-storage.ts";
import { PluginTaskService } from "./services/plugin-task-service.ts";
import { ReplyDispatcher } from "./services/reply-dispatcher.ts";
import { FollowUpIntentStore } from "./services/follow-up-intents.ts";
import { GitHubCliService, githubHostFromApiUrl } from "./services/github-cli-service.ts";
import { GitHubService } from "./services/github-service.ts";
import { ReplyExpectationStore } from "./services/reply-expectations.ts";
import { SidechatService, resolveSidechatTarget } from "./services/sidechat.ts";
import { ModelRoleResolver } from "./services/model-role-routing.ts";
import { DependencyInstaller } from "./services/dependency-installer.ts";
import { RuntimeUpdatePreparer } from "./services/runtime-update-preparer.ts";
import { PromptHookService } from "./services/prompt-hooks.ts";
import { PromptService } from "./services/prompts.ts";
import { RestartCoordinator, type RestartIntent } from "./services/restart-coordinator.ts";
import { OutboundService } from "./services/outbound.ts";
import { SessionBaselineStore } from "./services/session-baseline.ts";
import { RequestService } from "./services/request-service.ts";
import { RepositoryService } from "./services/repository-service.ts";
import { ScheduleExecutionService } from "./services/schedule-executor.ts";
import { ScheduleService } from "./services/schedule-service.ts";
import { SessionMessagingService } from "./services/session-messaging.ts";
import { UpgradeService } from "./services/upgrade-service.ts";
import { WorkspaceReferenceService } from "./services/workspace-references.ts";
import { WorkspaceSqlService } from "./services/workspace-sql.ts";
import { WorkspaceTodoService } from "./services/workspace-todos.ts";
import type { WorkspaceService } from "./services/workspace.ts";
import type {
	WorkspaceNativeRunner,
	WorkspaceRunFinishedEvent,
} from "./services/workspace-native-runner.ts";
import {
	enableDailyFileLogSink,
	lookupSessionIdForDurableConversation,
	openAndMigrateDomainStorage,
	prepareLifecycleDirectories,
	resolveStartupLogLevel,
	resumePersistedDurableSessions,
	runEnabledPluginMigrations,
	writeDomainAudit,
} from "./lifecycle/boot-storage.ts";
import { createLifecycleContextProvider } from "./lifecycle/context-hints.ts";
import { LifecycleModelRuntime } from "./lifecycle/model-runtime.ts";
import {
	executeLifecycleBackupDrill,
	reconcileLifecycleRestartSettlement,
	reconcileStartupDeliveriesAndRuns,
	startPostReadyBackgroundRunners,
} from "./lifecycle/ops-coordinator.ts";
import {
	createDefaultPluginBindings,
	createStickerHygienePort,
	listPluginMcpServers,
	resolveMediaLocalFileAllowedRoots,
	type McpOAuthCallbackHandler,
} from "./lifecycle/plugin-bindings.ts";
import {
	buildDynamicHostExtensions,
	createLifecycleToolExtensions,
	reservedModelToolNames,
	type LifecycleToolExtensions,
} from "./lifecycle/tool-extensions.ts";
import { TurnAuthTracker } from "./lifecycle/turn-auth-tracker.ts";
import {
	INBOUND_FAILURE_LOG_INTERVAL_MS,
	type LifecycleOptions,
	type LifecycleState,
} from "./lifecycle/types.ts";
import { LifecycleWorkspaceCoordinator } from "./lifecycle/workspace-coordinator.ts";

export { resolveMediaLocalFileAllowedRoots };
export type { LifecycleOptions, LifecycleState } from "./lifecycle/types.ts";

function inboundDuration(
	part: MessagePart,
	storedDurationMs: number | null,
): { readonly durationMs?: number } {
	if (part.type !== "audio" && part.type !== "video") return {};
	const durationMs = part.durationMs ?? storedDurationMs;
	return durationMs === null || durationMs === undefined ? {} : { durationMs };
}

export class TsukaimaLifecycle {
	readonly config: TsukaimaConfig;
	readonly startedAtMs = Date.now();
	readonly backupDrills: BackupDrillScheduler;
	/** Redis-like KV layer: durable TTL values, bounded streams, and a process-local bus. */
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
	/** One lock shared by inbound turns, outbound pacing, tasks, and background turns. */
	readonly executionLock: ConversationExecutionLock;
	readonly memory: MemoryService;
	readonly chatHistory: ChatHistoryService;
	readonly socialProfiles: SocialProfileService;
	/** Admin chat snapshot checkpoint/restore; created after the conversation host exists. */
	private chatSnapshotService: ChatSnapshotService | undefined;
	private readonly plugins: readonly TsukaimaPlugin[];
	readonly media: MediaService;
	private readonly inboundMedia: InboundMediaResolver;
	readonly promptHooks: PromptHookService;
	readonly prompts: PromptService;
	readonly replyExpectations: ReplyExpectationStore;
	readonly followUpIntents: FollowUpIntentStore;
	readonly github: GitHubService;
	readonly githubAuth: GitHubCliService;
	readonly replyDispatcher: ReplyDispatcher;
	/** Cross-day handoff baseline state per session, including the in-flight `compacting` state. */
	readonly sessionBaselines: SessionBaselineStore;
	readonly outbound: OutboundService;
	readonly requestService: RequestService;
	readonly repository: RepositoryService;
	readonly schedules: ScheduleService;
	readonly restartCoordinator: RestartCoordinator;
	readonly dependencyInstaller: DependencyInstaller;
	readonly updatePreparer: NonNullable<LifecycleOptions["updatePreparer"]>;
	readonly sessionMessaging: SessionMessagingService;
	readonly upgrades: UpgradeService;
	readonly workspace: WorkspaceService;
	readonly workspaceTodos: WorkspaceTodoService;
	readonly workspaceNative: WorkspaceNativeRunner;
	readonly toolCompression: ToolCompressionService;
	readonly dataHygiene: DataHygieneService;
	private readonly workspaceCoordinator: LifecycleWorkspaceCoordinator;
	private currentState: LifecycleState["state"] = "starting";
	private currentStage = "initialize";
	private failureReason: string | undefined;
	private readonly stopListeners = new Set<() => void>();
	private readonly customLoggerProvided: boolean;
	private dailyFileSink: DailyFileLogSink | undefined;
	private removeFileSink: (() => void) | undefined;
	private mcpOAuthCallbackHandler: McpOAuthCallbackHandler | undefined;

	conversationHost: TanStackConversationHost | undefined;
	domainDatabase: TsukaimaDatabase | undefined;
	harnessPersistence: TsukaimaPersistenceBundle | undefined;
	lastProcessingError: Error | undefined;
	logLevel: TsukaimaConfig["logLevel"];
	readonly logs: LogBuffer;
	readonly logger: Logger;
	readonly modelUsageLedger = new ModelUsageLedger();
	private readonly modelRuntime: LifecycleModelRuntime;
	readonly modelRoleResolver: ModelRoleResolver;
	private sidechatService: SidechatService | undefined;
	private conversationGateService: ConversationGatePort | undefined;
	private readonly conversationGateOverride: ConversationGatePort | undefined;
	private readonly decisionModels: NativeDecisionModels;
	private readonly env: Readonly<Record<string, string | undefined>>;
	private readonly codingStore = new DomainCodingStore(() => this.domainDatabase);
	private readonly turnAuth: TurnAuthTracker;
	processedMessageCount = 0;
	private readonly runtimeLog: Logger;
	private readonly backupDrillRoot: string | undefined;
	private readonly modelOverride: ModelPort | undefined;
	private readonly inboundFailureLoggedAt = new Map<string, number>();
	private beforeReadyCallback: (() => Promise<void>) | undefined;
	private readonly toolExtensions: LifecycleToolExtensions;

	constructor(config: TsukaimaConfig, options?: LifecycleOptions) {
		this.config = config;
		this.env = options?.env ?? process.env;
		this.decisionModels = new NativeDecisionModels(this.env);
		this.modelRoleResolver = new ModelRoleResolver({
			catalog: {
				active: () => this.modelRuntime.activeModelTarget(),
				all: () => this.pluginHost.listModels(),
				eligible: (capability) => this.pluginHost.listModels({ capability }),
			},
			policies: () => this.routingPolicies,
			runtimeModelIds: async () => {
				if (this.domainDatabase === undefined) return {};
				const settings = await readRuntimeSettings(this.domainDatabase);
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
		this.logLevel = config.logLevel;
		this.customLoggerProvided = options?.logger !== undefined;
		this.logger =
			options?.logger ??
			createLogger({
				capacity: config.logBufferCapacity,
				level: config.logLevel,
				target: "tsukaima::server",
			});
		this.logs = this.logger.buffer;
		this.plugins = options?.plugins ?? builtinPlugins;
		this.runtimeLog = this.logger.child("tsukaima::server::lifecycle");
		this.turnAuth = new TurnAuthTracker({
			conversationHost: () => this.conversationHost,
			conversationPolicy: () => this.conversationPolicy,
			domainDatabase: () => this.domainDatabase,
			pluginHost: () => this.pluginHost,
			pluginSettings: () => this.pluginSettings,
			promptHooks: () => this.promptHooks,
			prompts: () => this.prompts,
			replyDispatcher: () => this.replyDispatcher,
			runtimeLog: this.runtimeLog,
			schedules: () => this.schedules,
			sessionIdForDurableConversation: (id) => this.sessionIdForDurableConversation(id),
		});
		this.cache = new KeyvCache({
			onError: (error) => {
				this.runtimeLog.warn("cache operation failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			},
			path: join(config.dataDir, "cache.sqlite"),
		});
		this.conversationRuns = new ConversationRunService({
			database: () => this.domainDatabase,
		});
		this.backupDrillRoot = options?.backupDrill?.root ?? config.backupDrillRoot;
		this.modelOverride = options?.model;
		this.modelRuntime = new LifecycleModelRuntime({
			aiProviders: () => this.aiProviders,
			conversationHost: () => this.conversationHost,
			conversationPolicy: () => this.conversationPolicy,
			domainDatabase: () => this.domainDatabase,
			modelOverride: this.modelOverride,
			modelRoleResolver: () => this.modelRoleResolver,
			modelUsageLedger: this.modelUsageLedger,
			pluginHost: () => this.pluginHost,
			runtimeLog: this.runtimeLog,
		});
		this.conversationGateOverride = options?.conversationGate;
		this.backupDrills = new BackupDrillScheduler({
			intervalMs: options?.backupDrill?.intervalMs ?? config.backupDrillIntervalMs ?? 0,
			logger: this.runtimeLog,
			run:
				options?.backupDrill?.run ??
				(async () => {
					const report = await this.runBackupDrill();
					return {
						...(report.error === undefined ? {} : { error: report.error }),
						ok: report.ok,
						reportPath: report.reportPath,
						runId: report.runId,
					};
				}),
		});
		this.executionLock = new ConversationExecutionLock();
		this.hooks = new HookBus(this.logger);
		this.sessionBaselines = new SessionBaselineStore(() => this.domainDatabase, this.runtimeLog);
		this.prompts = new PromptService(
			() => this.domainDatabase,
			(entry) => this.writeAudit(entry),
		);
		this.promptHooks = new PromptHookService({
			database: () => this.domainDatabase,
			logger: this.runtimeLog,
		});
		this.dependencyInstaller =
			options?.dependencyInstaller ??
			new DependencyInstaller({
				logger: this.runtimeLog,
				repositoryRoot: config.repositoryRoot,
			});
		this.updatePreparer =
			options?.updatePreparer ??
			new RuntimeUpdatePreparer({
				dependencyInstaller: this.dependencyInstaller,
				logger: this.runtimeLog,
				repositoryRoot: config.repositoryRoot,
				webDistDir: config.webDistDir,
			});
		this.restartCoordinator = new RestartCoordinator({
			audit: (entry) => this.writeAudit(entry),
			database: () => this.domainDatabase,
			hooks: this.promptHooks,
			logger: this.runtimeLog,
			onSettled: (intent, outcome) =>
				reconcileLifecycleRestartSettlement({
					codingStore: this.codingStore,
					intent,
					outcome,
					runtimeLog: this.runtimeLog,
					upgrades: this.upgrades,
				}),
			prepareUpdate: async (_intent) => {
				await this.updatePreparer.prepare();
			},
		});
		this.channels = new ChannelRegistry({
			onEnvelope: (channelId, envelope) => {
				void this.handleChannelEnvelope(channelId, envelope).catch((error: unknown) =>
					this.reportInboundFailure("envelope", channelId, envelope, error),
				);
			},
			onNotice: (channelId, notice) => {
				void this.handleChannelNotice(channelId, notice).catch((error: unknown) =>
					this.reportInboundFailure("notice", channelId, notice, error),
				);
			},
			onRequest: (channelId, request) => {
				void this.handleChannelRequest(channelId, request).catch((error: unknown) =>
					this.reportInboundFailure("request", channelId, request, error),
				);
			},
		});
		this.media = new MediaService({
			allowedPrivateHosts: config.mediaFetchAllowedHosts,
			blobsDir: join(config.dataDir, "blobs"),
			database: () => this.domainDatabase,
			logger: this.runtimeLog,
		});
		this.inboundMedia = new InboundMediaResolver({
			logger: this.runtimeLog,
			media: this.media,
		});
		this.conversationPacing = new ConversationPacingTracker();
		this.conversationPolicy = new ConversationPolicyService({
			database: () => this.domainDatabase,
			host: () => this.conversationHost,
			logger: this.runtimeLog,
			onPolicySynced: async (durableConversationId, policy) => {
				await this.applySessionToolPolicy(durableConversationId, policy);
			},
		});
		this.chatHistory = new ChatHistoryService({
			database: () => this.domainDatabase,
			logger: this.runtimeLog,
			policyService: this.conversationPolicy,
		});
		this.conversationRouter = new ConversationRouter({
			applyModelToolPolicy: async (durableConversationId, policy) =>
				this.applySessionToolPolicy(durableConversationId, policy),
			audit: (entry) => this.writeAudit(entry),
			conversationGate: () => this.conversationGateService,
			database: () => this.domainDatabase,
			host: () => this.conversationHost,
			ingestMedia: (part, channelId) => this.ingestInboundMedia(part, channelId),
			logger: this.runtimeLog,
			timeZone: this.config.timeZone,
			onInboundTrigger: (conversationId) =>
				this.replyDispatcher.cancelPendingOutput(conversationId),
			onQuietFeedback: async ({ matched, sessionId }) => {
				const existing = await this.promptHooks.list({ includeFinished: false, sessionId });
				for (const hook of existing) {
					if (hook.createdBy === "harness-quiet-feedback" && hook.targetSessionId === sessionId) {
						await this.promptHooks.cancel(hook.id, "replaced by newer quiet feedback");
					}
				}
				const nowMs = Date.now();
				await this.promptHooks.add({
					createdBy: "harness-quiet-feedback",
					expiresAtMs: nowMs + 30 * 60_000,
					kind: "runtime",
					metadata: matched === undefined ? {} : { matched },
					prompt:
						"[Room feedback] Someone recently asked you to be quieter or stop interrupting here. Keep replies brief, do not chime in uninvited, consider adjusting your chat settings (chat_settings_adjust), and prefer TSUKAIMA_LURK when unsure.",
					targetSessionId: sessionId,
				});
			},
			onInboundPersisted: ({ chatObjectId, classification, envelope, sessionId }) => {
				this.hooks.emitDetached("message.received", {
					channelId: envelope.channelId,
					chatObjectId,
					classification,
					envelope,
					sessionId,
				});
			},
			pacing: this.conversationPacing,
			policy: this.conversationPolicy,
			promptContext: async (sessionId) => this.turnAuth.renderInjectedPromptHooks(sessionId),
			onSessionBaseline: ({ baseline, chatObjectId, sessionId }) => {
				this.hooks.emitDetached("session.baseline", {
					baseline,
					chatObjectId,
					sessionId,
				});
			},
			runs: () => this.conversationRuns,
			sessionBaselines: this.sessionBaselines,
		});
		this.outbound = new OutboundService({
			audit: (entry) => this.writeAudit(entry),
			channels: this.channels,
			database: () => this.domainDatabase,
			effectivePolicy: (sessionId) => this.conversationPolicy.effectivePolicy(sessionId),
			hooks: this.hooks,
			logger: this.runtimeLog,
			onDirectSend: (durableConversationId, text) =>
				this.replyDispatcher.noteDirectSend(durableConversationId, text),
			runs: () => this.conversationRuns,
			onToolSend: (sent) => {
				// Stickers/media/files are recorded so they never look like chat text: only a text
				// send suppresses a later preamble or a repeated final reply.
				this.replyDispatcher.noteDirectSendParts(sent.durableConversationId, sent.parts);
			},
			runOnOutboundLane: (durableConversationId, task) =>
				this.replyDispatcher.runOnOutboundLane(durableConversationId, task),
			router: () => this.conversationRouter,
		});
		this.contextProvider = createLifecycleContextProvider({
			activeModelTarget: () => this.modelRuntime.activeModelTarget(),
			config: this.config,
			conversationHost: () => this.conversationHost,
			conversationPolicy: this.conversationPolicy,
			domainDatabase: () => this.domainDatabase,
			pluginHost: () => this.pluginHost,
			pluginSettings: () => this.pluginSettings,
			prompts: this.prompts,
			runtimeLog: this.runtimeLog,
			turnAuth: this.turnAuth,
		});
		this.requestService = new RequestService({
			audit: (entry) => this.writeAudit(entry),
			channels: this.channels,
			database: () => this.domainDatabase,
			logger: this.runtimeLog,
		});
		this.pluginSettings = new PluginSettingsStore({
			database: () => this.domainDatabase,
			env: options?.env ?? {},
		});
		this.pluginStatuses = new PluginStatusStore();
		this.pluginStorage = new PluginStorageStore(() => this.domainDatabase);
		this.pluginDatabases = new PluginDatabaseStore({
			directory: join(this.config.dataDir, "plugins"),
		});
		this.pluginMigrations = new MigrationRegistry({
			databases: this.pluginDatabases,
		});
		this.pluginTasks = new PluginTaskService({
			database: () => this.domainDatabase,
			hooks: this.hooks,
			lock: this.executionLock,
			logger: this.runtimeLog,
		});
		this.memory = new MemoryService({
			audit: (entry) => this.writeAudit(entry),
			complete: (prompt, modelId, signal) =>
				this.modelRuntime.completeMemoryPrompt(prompt, modelId, signal),
			database: () => this.domainDatabase,
			defaultModelId: async () => {
				if (this.domainDatabase === undefined) return undefined;
				const configured = (await readRuntimeSettings(this.domainDatabase)).memoryModelId;
				if (configured !== undefined) return configured;
				const policy = this.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.memoryExtract)[0];
				return policy === undefined ? undefined : policy.modelId;
			},
			embed: (texts) => this.modelRuntime.embedMemoryTexts(texts),
			embeddingModelId: async () => {
				const resolved = await this.modelRoleResolver
					.resolve(MODEL_CAPABILITIES.embedding)
					.catch(() => undefined);
				return resolved?.target.modelId;
			},
			extractionPrompt: () => this.prompts.render("memory-extraction"),
			llmEnabled: () =>
				this.modelRuntime.memoryModel !== undefined &&
				this.modelRuntime.memoryModel.providerId !== "fake",
			logger: this.runtimeLog,
			policyService: this.conversationPolicy,
			tasks: this.pluginTasks,
			timeZone: this.config.timeZone,
		});
		this.memory.registerTaskHandlers(this.pluginTasks);
		this.socialProfiles = new SocialProfileService({
			database: () => this.domainDatabase,
			logger: this.runtimeLog,
			policyService: this.conversationPolicy,
		});
		this.chatSnapshotService = new ChatSnapshotService(this);
		this.replyExpectations = new ReplyExpectationStore({
			database: () => this.domainDatabase,
		});
		this.followUpIntents = new FollowUpIntentStore({
			database: () => this.domainDatabase,
		});
		this.hooks.on("message.received", (payload) => {
			if (typeof payload !== "object" || payload === null) return;
			const record = payload as {
				envelope?: { parts?: readonly MessagePart[] };
				sessionId?: unknown;
			};
			if (typeof record.sessionId !== "string") return;
			const text =
				Array.isArray(record.envelope?.parts) && record.envelope.parts.length > 0
					? messagePartsText(record.envelope.parts)
					: undefined;
			void this.socialProfiles
				.recordInbound({
					conversationId: record.sessionId,
					...(text === undefined ? {} : { text }),
					timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
				})
				.catch((error: unknown) => {
					this.runtimeLog.debug("social profile inbound update skipped", {
						error: error instanceof Error ? error.message : String(error),
						sessionId: record.sessionId,
					});
				});
		});
		// Background memory work is one idle-debounced consolidation job per conversation. Both
		// lifecycle events only note activity (no model call); the debounce coalesces them.
		this.hooks.on("after.reply", (payload) => {
			if (typeof payload !== "object" || payload === null) return;
			const record = payload as { deliveryStatus?: unknown; sessionId?: unknown };
			if (typeof record.sessionId !== "string") return;
			void this.memory.noteConversationActivity({ conversationId: record.sessionId });
			void this.socialProfiles
				.recordOutbound({
					conversationId: record.sessionId,
					delivered: record.deliveryStatus === "sent",
					proactive: false,
				})
				.catch(() => undefined);
		});
		this.replyDispatcher = new ReplyDispatcher({
			audit: (entry) => this.writeAudit(entry),
			channels: this.channels,
			database: () => this.domainDatabase,
			expectations: this.replyExpectations,
			followUps: this.followUpIntents,
			hooks: this.hooks,
			resolveAnswer: async (durableConversationId, submissionRequestId) =>
				(await this.conversationHost?.resolveSubmissionAnswer(
					durableConversationId,
					submissionRequestId,
				)) ?? { status: "missing" },
			lock: this.executionLock,
			logger: this.runtimeLog,
			pacing: this.conversationPacing,
			policy: this.conversationPolicy,
			runs: () => this.conversationRuns,
			...(options?.reply?.pendingGraceMs === undefined
				? {}
				: { pendingGraceMs: options.reply.pendingGraceMs }),
			...(options?.reply?.reconcileIntervalMs === undefined
				? {}
				: { reconcileIntervalMs: options.reply.reconcileIntervalMs }),
			...(options?.reply?.reconcileLookbackMs === undefined
				? {}
				: { reconcileLookbackMs: options.reply.reconcileLookbackMs }),
			...(options?.reply?.replyAsQuote === undefined
				? {
						resolveReplyAsQuote: async () =>
							normalizeReplyAsQuote(
								(await this.pluginSettings.read(ONEBOT_PLUGIN_ID)).replyAsQuote,
							),
					}
				: { replyAsQuote: options.reply.replyAsQuote }),
			...(options?.reply?.splitMaxChars === undefined
				? {}
				: { splitMaxChars: options.reply.splitMaxChars }),
		});
		this.workspaceTodos = new WorkspaceTodoService({ database: () => this.domainDatabase });
		const workspaceReferences = new WorkspaceReferenceService({
			database: () => this.domainDatabase,
		});
		const workspaceSql = new WorkspaceSqlService({ database: () => this.domainDatabase });
		this.workspaceCoordinator = new LifecycleWorkspaceCoordinator({
			aiProviders: () => this.aiProviders,
			audit: (entry) => this.writeAudit(entry),
			codingStore: this.codingStore,
			config,
			conversationHost: () => this.conversationHost,
			conversationPolicy: this.conversationPolicy,
			conversationRuns: this.conversationRuns,
			currentState: () => this.currentState,
			dataHygiene: () => this.dataHygiene,
			domainDatabase: () => this.domainDatabase,
			harnessPersistence: () => this.harnessPersistence,
			hooks: this.hooks,
			media: this.media,
			memory: () => this.memory,
			modelOverride: this.modelOverride,
			modelRuntime: this.modelRuntime,
			pluginHost: () => this.pluginHost,
			pluginSettings: () => this.pluginSettings,
			prompts: this.prompts,
			restartCoordinator: this.restartCoordinator,
			runtimeLog: this.runtimeLog,
			sessionMessaging: () => this.sessionMessaging,
			toolCompression: () => this.toolCompression,
			turnAuth: this.turnAuth,
			workspaceReferences,
			workspaceTodos: this.workspaceTodos,
		});
		this.workspaceNative = this.workspaceCoordinator.createWorkspaceNativeRunner();
		this.sessionMessaging = new SessionMessagingService({
			abortWorkspace: async (sessionId) => await this.workspaceNative.abort(sessionId),
			applyToolPolicy: async (sessionId, durableConversationId) => {
				const policy = await this.conversationPolicy.effectivePolicy(sessionId);
				await this.applySessionToolPolicy(durableConversationId, policy);
			},
			audit: (entry) => this.writeAudit(entry),
			cancelPendingOutput: (durableConversationId) =>
				this.replyDispatcher.cancelPendingOutput(durableConversationId),
			database: () => this.domainDatabase,
			dispatchWorkspace: async (input) => await this.workspaceNative.dispatch(input),
			hooks: this.promptHooks,
			host: () => this.conversationHost,
			logger: this.runtimeLog,
			prepareTurn: (sessionId, input) =>
				this.workspaceCoordinator.prepareNativeWorkspaceTurn(sessionId, input),
			notifyMessageReceived: ({ chatObjectId, messageId: inboundMessageId, sessionId }) => {
				this.hooks.emitDetached("message.received", {
					channelId: "webui",
					chatObjectId,
					envelope: { id: inboundMessageId },
					sessionId,
				});
			},
			policy: {
				ensureHostPolicy: (sessionId, durableConversationId) =>
					this.conversationPolicy.ensureHostPolicy(sessionId, durableConversationId),
			},
			runs: () => this.conversationRuns,
		});
		const scheduleExecution = new ScheduleExecutionService({
			audit: (entry) => this.writeAudit(entry),
			channels: this.channels,
			database: () => this.domainDatabase,
			logger: this.runtimeLog,
			messaging: this.sessionMessaging,
			policy: this.conversationPolicy,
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
				const resolved = await this.conversationRouter.resolveSession(
					{ channelId: targetChat.channelId, conversationKey },
					targetChat.title,
				);
				return resolved.sessionId;
			},
			runs: () => this.conversationRuns,
		});
		this.schedules = new ScheduleService({
			audit: (entry) => this.writeAudit(entry),
			database: () => this.domainDatabase,
			executor: scheduleExecution,
			logger: this.runtimeLog,
			onChanged: (change) => {
				this.hooks.emitDetached("schedule.changed", {
					actionKind: change.actionKind,
					nextRunAt: change.nextRunAt,
					scheduleId: change.id,
					sessionId: change.targetSessionId,
					status: change.status,
				});
			},
		});
		this.workspace = this.workspaceCoordinator.createWorkspaceService(this.workspaceNative);
		this.repository = new RepositoryService({
			allowPush: config.allowPush,
			logger: this.runtimeLog,
			repositoryPath: config.repositoryRoot,
		});
		this.githubAuth = new GitHubCliService({
			dataDir: config.dataDir,
			host: githubHostFromApiUrl(config.githubApiUrl),
			logger: this.runtimeLog,
		});
		this.github = new GitHubService({
			apiBaseUrl: config.githubApiUrl,
			auth: this.githubAuth,
			logger: this.runtimeLog,
			repositoryPath: config.repositoryRoot,
		});
		this.upgrades = new UpgradeService({
			audit: (entry) => this.writeAudit(entry),
			coding: this.codingStore,
			database: () => this.domainDatabase,
			defaultRemote: config.upgradeRemote,
			dependencyInstaller: this.dependencyInstaller,
			ensureWorktree: async (taskId) =>
				await this.workspaceCoordinator.ensureWorkspaceWorktree(taskId),
			logger: this.runtimeLog,
			repositoryRoot: config.repositoryRoot,
			restart: {
				cancel: (reason) => this.cancelRestart(reason),
				schedule: (input) => this.scheduleRestart(input),
			},
			token: () => this.github.gitCredential(),
			updatePreparer: this.updatePreparer,
			workspace: this.workspace,
		});
		this.pluginConversations = new PluginConversationService({
			audit: (entry) => this.writeAudit(entry),
			channels: this.channels,
			database: () => this.domainDatabase,
			host: () => this.conversationHost,
			lock: this.executionLock,
			logger: this.runtimeLog,
			policy: this.conversationPolicy,
			promptContext: (sessionId) => this.turnAuth.renderInjectedPromptHooks(sessionId),
			replyDispatcher: this.replyDispatcher,
		});
		const pluginBindings = createDefaultPluginBindings({
			baseBindings: options?.pluginBindings,
			channels: this.channels,
			chatHistory: this.chatHistory,
			config: this.config,
			conversationGate: () => this.conversationGateService,
			conversationRouter: () => this.conversationRouter,
			mcpOAuthCallback: {
				get: () => this.mcpOAuthCallbackHandler,
				set: (handler) => {
					this.mcpOAuthCallbackHandler = handler;
				},
			},
			media: this.media,
			memory: this.memory,
			modelUsageLedger: this.modelUsageLedger,
			pluginHost: () => this.pluginHost,
			routingPolicies: () => this.routingPolicies,
			runtimeLog: this.runtimeLog,
			socialProfiles: this.socialProfiles,
		});
		this.pluginHost = new PluginHost({
			audit: (entry) => this.writeAudit(entry),
			bindings: pluginBindings,
			cache: this.cache,
			channels: this.channels,
			conversationCapabilities: (conversationId) =>
				this.conversationPolicy.capabilitiesForDurableConversation(conversationId),
			conversationRole: (conversationId) =>
				this.conversationPolicy.roleForDurableConversation(conversationId),
			turnSender: (conversationId) => this.boundTurnSender(conversationId),
			scheduledAdminPrincipal: async (conversationId) =>
				this.turnAuth.workspaceCompletionAdminPrincipal(conversationId) ??
				(await this.turnAuth.boundScheduledAdminPrincipal(conversationId)),
			conversations: this.pluginConversations,
			followUps: this.followUpIntents,
			database: () => this.domainDatabase,
			hooks: this.hooks,
			logger: this.logger,
			migrations: this.pluginMigrations,
			media: this.media,
			mediaLocalFileAllowedRoots: resolveMediaLocalFileAllowedRoots(config.dataDir),
			mediaStagingDir: join(config.dataDir, "tmp", "mcp-media"),
			outbound: this.outbound,
			pluginDatabases: this.pluginDatabases,
			reservedToolNames: reservedModelToolNames,
			onModelMessage: (message, pluginId) => {
				this.modelUsageLedger.record(
					message as Parameters<typeof this.modelUsageLedger.record>[0],
					`plugin:${pluginId}`,
				);
			},
			onHostModelMessage: (message, capability) => {
				this.modelUsageLedger.record(
					message as Parameters<typeof this.modelUsageLedger.record>[0],
					capability,
				);
			},
			plugins: this.plugins,
			requests: this.requestService,
			settings: this.pluginSettings,
			statuses: this.pluginStatuses,
			storage: this.pluginStorage,
			tasks: this.pluginTasks,
		});
		this.aiProviders = new AiProviderRegistry({
			database: () => this.domainDatabase,
			env: this.env,
			logger: this.logger.child("tsukaima::server::ai-providers"),
			pluginHost: () => this.pluginHost,
		});
		this.aiProviders.onChange(() => this.refreshActiveModelProvider());
		this.toolCompression = new ToolCompressionService({
			audit: (entry) => this.writeAudit(entry),
			database: () => this.domainDatabase,
			hooks: this.hooks,
			isWorkspaceRunning: (sessionId) => this.workspaceNative.isRunning(sessionId),
			listMcpServers: () => listPluginMcpServers(this.pluginHost),
			logger: this.logger,
			pluginHost: this.pluginHost,
			rawHostTools: () => this.conversationHost?.rawTools() ?? [],
			workspace: () => this.workspace,
		});
		this.dataHygiene = new DataHygieneService({
			audit: (entry) => this.writeAudit(entry),
			database: () => this.domainDatabase,
			isWorkspaceRunning: (sessionId) => this.workspaceNative.isRunning(sessionId),
			logger: this.logger,
			memory: () => this.memory,
			onBeforeWriteRun: async () => {
				const report = await this.runBackupDrill();
				if (!report.ok) {
					throw new Error(report.error ?? "Backup drill failed before hygiene write run");
				}
			},
			sticker: () => createStickerHygienePort(this.pluginHost),
			workspace: () => this.workspace,
		});
		this.toolExtensions = createLifecycleToolExtensions({
			activeModelProviderId: () => this.activeModelProviderId,
			applyRuntimeSettings: (settings) => this.applyRuntimeSettings(settings),
			audit: (entry) => this.writeAudit(entry),
			config: this.config,
			conversationPacing: this.conversationPacing,
			conversationPolicy: this.conversationPolicy,
			dataHygiene: this.dataHygiene,
			domainDatabase: () => this.domainDatabase,
			env: this.env,
			pluginHost: this.pluginHost,
			promptHooks: this.promptHooks,
			restartCoordinator: this.restartCoordinator,
			runtimeLog: this.runtimeLog,
			schedules: this.schedules,
			sessionMessaging: this.sessionMessaging,
			setPluginEnabled: (pluginId, enabled) => this.setPluginEnabled(pluginId, enabled),
			toolCompression: this.toolCompression,
			turnAuth: this.turnAuth,
			updatePluginConfig: (pluginId, patch) => this.updatePluginConfig(pluginId, patch),
			workspace: this.workspace,
			workspaceReferences,
			workspaceSql,
			workspaceTodos: this.workspaceTodos,
		});
	}

	private get workspaceToolsExtension(): DurableExtension {
		return this.toolExtensions.workspaceToolsExtension;
	}

	private get scheduleToolsExtension(): DurableExtension {
		return this.toolExtensions.scheduleToolsExtension;
	}

	private get codingAgentToolsExtension(): DurableExtension {
		return this.toolExtensions.codingAgentToolsExtension;
	}

	private get chatSelfTuneToolsExtension(): DurableExtension {
		return this.toolExtensions.chatSelfTuneToolsExtension;
	}

	/**
	 * Provider id whose port currently serves conversations. `fake` means no plugin provider is
	 * usable, so settings surfaces should not offer a catalog.
	 */
	get activeModelProviderId(): string | undefined {
		return this.modelRuntime.activeProviderId;
	}

	get modelRouter(): ModelPolicyRouter | undefined {
		return this.modelRuntime.modelRouter;
	}

	set modelRouter(value: ModelPolicyRouter | undefined) {
		this.modelRuntime.modelRouter = value;
	}

	get providerRestartRequired(): boolean {
		return this.modelRuntime.providerRestartRequired;
	}

	set providerRestartRequired(value: boolean) {
		this.modelRuntime.providerRestartRequired = value;
	}

	get routingPolicies(): readonly ModelPolicy[] {
		return this.modelRuntime.routingPolicies;
	}

	set routingPolicies(value: readonly ModelPolicy[]) {
		this.modelRuntime.routingPolicies = value;
	}

	/**
	 * Role-aware model resolution. Every background role (decision, sidechat, memory, embedding,
	 * media) resolves through `modelRoleResolver` so an operator's `modelPolicies` entry is honored
	 * instead of the host silently picking the first catalog entry.
	 */
	/**
	 * Out-of-band fast-lane interjection for urgent direct messages while a main turn is busy.
	 * Uses a one-line persona + familiarity anchor and minimal recent context; never mutates the
	 * active durable run. Returns `undefined` when no model is available so normal busy handling
	 * takes over.
	 */
	private async runFastLaneInterject(
		input: FastLaneInterjectInput,
	): Promise<FastLaneInterjectResult | undefined> {
		const active = this.modelRuntime.activeModelTarget();
		const eligible = (
			await this.pluginHost.listModels({ capability: MODEL_CAPABILITIES.sidechat }).catch(() => [])
		).map((candidate) => ({ modelId: candidate.id, providerId: candidate.providerId }));
		const configured =
			input.policy.sidechat.interjectModel?.trim() || input.policy.sidechat.model?.trim();
		const fallback =
			configured !== undefined && configured.length > 0
				? undefined
				: this.domainDatabase === undefined
					? undefined
					: (await readRuntimeSettings(this.domainDatabase)).sidechatModelId;
		const requested =
			configured !== undefined && configured.length > 0 ? configured : fallback?.trim();
		const target =
			requested === undefined || requested.length === 0 || this.decisionModels.supports(requested)
				? (active ?? eligible[0])
				: (resolveSidechatTarget(eligible, requested, active) ?? active);
		if (target === undefined) return undefined;

		const sessionId = this.sessionIdForDurableConversation(input.conversationId);
		const [personaAnchor, socialProfile] = await Promise.all([
			this.contextProvider.personaAnchor(input.conversationId),
			sessionId === undefined
				? Promise.resolve(undefined)
				: this.socialProfiles.getProfile(sessionId).catch(() => undefined),
		]);
		const prompt = composeInterjectPrompt({
			messageText: input.messageText,
			personaAnchor,
			recentLines: input.recentLines,
			...(socialProfile === undefined ? {} : { relationLevel: socialProfile.level }),
			runningTaskSummary: input.runningRequest,
			...(input.senderName === undefined ? {} : { senderName: input.senderName }),
		});
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(),
			Math.max(100, input.policy.sidechat.interjectTimeoutMs),
		);
		timer.unref?.();
		try {
			const result = await this.pluginHost.completeModel(
				{
					maxTokens: input.policy.sidechat.interjectMaxTokens,
					messages: [
						{ content: prompt.system, role: "system" },
						{ content: prompt.user, role: "user" },
					],
					modelId: target.modelId,
					providerId: target.providerId,
					reasoning: "minimal",
					signal: controller.signal,
				},
				MODEL_CAPABILITIES.sidechat,
			);
			const text = result.text.trim();
			return text.length === 0 ? { handled: false, reason: "empty" } : { handled: true, text };
		} catch (error) {
			this.runtimeLog.debug("fast-lane interjection failed; falling back to busy handling", {
				conversationId: input.conversationId,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	get state(): LifecycleState {
		return {
			stage: this.currentStage,
			startedAtMs: this.startedAtMs,
			state: this.currentState,
			...(this.failureReason ? { reason: this.failureReason } : {}),
		};
	}

	get ready(): boolean {
		return this.currentState === "ready" || this.currentState === "degraded";
	}

	setRestartHandler(handler: (intent: RestartIntent) => Promise<void> | void): void {
		this.restartCoordinator.setHandler(handler);
	}

	async scheduleRestart(
		input: {
			readonly delaySeconds?: number;
			readonly mode?: RestartMode;
			readonly reason?: string;
			readonly requestedBy?: string;
		} = {},
	): Promise<RestartStatus> {
		return this.restartCoordinator.schedule({
			...(input.delaySeconds === undefined
				? {}
				: { delayMs: Math.max(1, input.delaySeconds) * 1_000 }),
			...(input.mode === undefined ? {} : { mode: input.mode }),
			...(input.reason === undefined ? {} : { reason: input.reason }),
			...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
		});
	}

	async cancelRestart(reason?: string): Promise<boolean> {
		return this.restartCoordinator.cancel(reason);
	}

	async restartStatus(): Promise<RestartStatus | null> {
		return this.restartCoordinator.status();
	}

	async installDependencies(
		options: { readonly signal?: AbortSignal | undefined } = {},
	): Promise<void> {
		await this.dependencyInstaller.install(options);
	}

	private get turnSenders() {
		return this.turnAuth.turnSenders;
	}

	private get workspaceCompletionPrincipals() {
		return this.turnAuth.workspaceCompletionPrincipals;
	}

	private async applySessionToolPolicy(
		durableConversationId: string,
		policy: {
			readonly capabilities: readonly string[];
			readonly sandboxWorkspaceEnabled?: boolean;
			readonly workspaceDelegationEnabled?: boolean;
		},
	): Promise<void> {
		await this.turnAuth.applySessionToolPolicy(durableConversationId, policy);
	}

	private async notifyWorkspaceParent(
		event: WorkspaceRunFinishedEvent,
		taskStatus?: WorkspaceTaskStatus | null,
	): Promise<void> {
		await this.workspaceCoordinator.notifyWorkspaceParent(event, taskStatus);
	}

	private transition(stage: string, state: LifecycleState["state"] = "starting"): void {
		this.currentStage = stage;
		this.currentState = state;
		this.runtimeLog.info(state === "ready" ? "server ready" : "lifecycle stage", {
			stage,
			state,
		});
	}

	private setLogLevel(level: TsukaimaConfig["logLevel"]): void {
		this.logLevel = level;
		this.logger.setLevel(level);
	}

	async start(): Promise<void> {
		this.transition("prepare-directories");
		await prepareLifecycleDirectories(this.config.dataDir);
		const sink = enableDailyFileLogSink({
			config: this.config,
			customLoggerProvided: this.customLoggerProvided,
			existingSink: this.dailyFileSink,
			logger: this.logger,
			runtimeLog: this.runtimeLog,
		});
		if (sink !== undefined) {
			this.dailyFileSink = sink.dailyFileSink;
			this.removeFileSink = sink.removeFileSink;
		}
		this.transition("domain-database");
		const domainStorage = await openAndMigrateDomainStorage(this.config.dataDir);
		this.domainDatabase = domainStorage.domainDatabase;
		this.harnessPersistence = domainStorage.harnessPersistence;
		await this.restartCoordinator.recover();
		await this.upgrades.recover();
		await this.workspace.recover();
		await this.restartCoordinator
			.resumeIntentFile(join(this.config.dataDir, "restart-intent.json"))
			.catch((error: unknown) => {
				this.runtimeLog.warn("restart intent file check failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		this.transition("plugin-migrations");
		await runEnabledPluginMigrations({
			domainDatabase: this.domainDatabase,
			pluginDatabases: this.pluginDatabases,
			pluginMigrations: this.pluginMigrations,
			pluginSettings: this.pluginSettings,
			plugins: this.plugins,
			runtimeLog: this.runtimeLog,
		});
		this.transition("load-settings");
		const settings = await readRuntimeSettings(this.domainDatabase);
		this.setLogLevel(
			resolveStartupLogLevel({
				config: this.config,
				runtimeLog: this.runtimeLog,
				settings,
			}),
		);

		// Plugins register model providers during setup, which happens later in startup. The
		// host therefore prepares plugin surfaces first, then resolves the active provider.
		this.transition("plugins");
		await this.pluginHost.prepare();
		await this.aiProviders.start();
		for (const decisionProvider of createNativeDecisionProviders(this.env)) {
			if (this.pluginHost.modelProvider(decisionProvider.id) === undefined) {
				this.pluginHost.registerModelProvider("system", decisionProvider);
			}
		}
		this.transition("domain-services");
		const model = await this.modelRuntime.initializeStartupModel(settings);
		const sidechatModels = {
			active: () => this.modelRuntime.activeModelTarget(),
			eligible: async () => {
				const [sidechat, decision] = await Promise.all([
					this.pluginHost.listModels({ capability: MODEL_CAPABILITIES.sidechat }),
					this.pluginHost.listModels({ capability: MODEL_CAPABILITIES.decisionChoice }),
				]);
				const seen = new Set<string>();
				const combined: { modelId: string; providerId: string }[] = [];
				for (const candidate of [...decision, ...sidechat]) {
					const key = `${candidate.providerId}:${candidate.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					combined.push({ modelId: candidate.id, providerId: candidate.providerId });
				}
				return combined;
			},
			decideChoice: async (request: Parameters<PluginHost["decideChoiceModel"]>[0]) =>
				await this.pluginHost.decideChoiceModel(request, MODEL_CAPABILITIES.sidechat),
			eligibleDecision: async () =>
				(await this.pluginHost.listModels({ capability: MODEL_CAPABILITIES.decisionChoice })).map(
					(candidate) => ({ modelId: candidate.id, providerId: candidate.providerId }),
				),
			complete: async (
				target: { readonly modelId: string; readonly providerId: string },
				prompt: string,
				options: {
					readonly maxTokens: number;
					readonly reasoning?: PluginModelReasoningLevel;
					readonly signal: AbortSignal;
					readonly temperature: number;
				},
			) => {
				const result = await this.pluginHost.completeModel(
					{
						maxTokens: options.maxTokens,
						messages: [{ content: prompt, role: "user" }],
						modelId: target.modelId,
						providerId: target.providerId,
						...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
						signal: options.signal,
						temperature: options.temperature,
					},
					MODEL_CAPABILITIES.sidechat,
				);
				return result.text;
			},
		};
		this.sidechatService = new SidechatService({
			decisionModels: this.decisionModels,
			prompt: () => this.prompts.render("sidechat"),
			defaultModelId: async () => {
				if (this.domainDatabase === undefined) return undefined;
				const configured = (await readRuntimeSettings(this.domainDatabase)).sidechatModelId;
				if (configured !== undefined) return configured;
				const policy = this.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.sidechat)[0];
				return policy === undefined ? undefined : `${policy.providerId}:${policy.modelId}`;
			},
			logger: this.logger,
			models: sidechatModels,
		});
		this.conversationGateService =
			this.conversationGateOverride ??
			new ConversationGateService({
				decisionModels: this.decisionModels,
				defaultModelId: async () => {
					if (this.domainDatabase === undefined) return undefined;
					const current = await readRuntimeSettings(this.domainDatabase);
					const configured = current.gateModelId ?? current.sidechatModelId;
					if (configured !== undefined) return configured;
					const policy =
						this.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.decisionChoice)[0] ??
						this.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.sidechat)[0];
					return policy === undefined ? undefined : `${policy.providerId}:${policy.modelId}`;
				},
				logger: this.logger,
				models: sidechatModels,
			});
		if (settings.sidechatModelId === undefined) {
			this.runtimeLog.info("sidechat model is not configured; using the active model", {
				modelId: model.modelId,
			});
		}
		this.conversationHost = new TanStackConversationHost({
			busyArbiter: async (input) => this.sidechatService?.decide(input),
			checkRepetitionRewrite: (conversationId, replyText) =>
				this.contextProvider.checkRepetitionRewrite(conversationId, replyText),
			contextProvider: this.contextProvider,
			...(this.conversationGateService === undefined
				? {}
				: { conversationGate: this.conversationGateService }),
			executionLock: this.executionLock,
			fastLaneInterjector: (input) => this.runFastLaneInterject(input),
			logger: this.logger.child("tsukaima::core::host"),
			model,
			...(this.harnessPersistence === undefined
				? {}
				: { persistence: this.harnessPersistence.persistence }),
			...(this.modelOverride !== undefined
				? {}
				: {
						resolveAdapter: async (input) => {
							const builtIn = await this.aiProviders.resolveAdapter(input);
							if (builtIn !== undefined) return builtIn;
							const port = await this.modelRuntime.workspaceModelPort(input.providerId);
							const adapter = modelPortToTextAdapter(
								port,
								{ modelId: input.modelId, providerId: input.providerId },
								input.thinking === undefined ? undefined : { thinking: input.thinking },
							);
							const found = port.models.getModel(input.providerId, input.modelId);
							return {
								adapter,
								...(found?.contextWindow === undefined
									? {}
									: { contextWindow: found.contextWindow }),
								...(found?.maxTokens === undefined ? {} : { maxOutputTokens: found.maxTokens }),
								modelId: input.modelId,
								providerId: input.providerId,
								supportsReasoning: found?.reasoning ?? false,
							};
						},
					}),
			timeZone: this.config.timeZone,
			resolveFallbackModelRef: (ref) => this.modelRuntime.resolveSyncAcpModelRef(ref),
			resolveToolDescription: (tool) => this.toolCompression.resolveDescription(tool),
			onActivityEvent: (event) => this.forwardActivityEvent(event),
			onFastLaneReply: async (reply) => {
				await this.replyDispatcher.handleFastLaneReply(reply);
			},
			onAnswer: async (answer) => {
				await this.replyDispatcher.handleAnswer(answer);
			},
			// The expectation is durable before the turn is admitted, so recovery covers a crash
			// between the answer commit and this observer. A failure here aborts the turn: no reply
			// may be produced without a durable record that it is owed.
			onBackgroundTurnAdmitted: async (turn) => {
				const sessionId = this.sessionIdForDurableConversation(turn.conversationId);
				if (sessionId === undefined) return;
				await this.replyExpectations.expect({
					conversationId: sessionId,
					kind: "background",
					...(turn.origin?.followUpKind === undefined
						? {}
						: { sourceFollowUpKind: turn.origin.followUpKind }),
					...(turn.origin?.pluginId === undefined ? {} : { sourcePluginId: turn.origin.pluginId }),
					...(turn.origin?.sourceTaskId === undefined
						? {}
						: { sourceTaskId: turn.origin.sourceTaskId }),
					submissionRequestId: turn.submissionRequestId,
				});
				if (turn.midRun !== true) this.replyDispatcher.beginTurn(turn.conversationId);
				this.noteTurnSender(turn);
			},
			onTurnAdmitted: async (turn) => {
				const sessionId = this.sessionIdForDurableConversation(turn.conversationId);
				if (sessionId === undefined) return;
				await this.replyExpectations.expect({
					conversationId: sessionId,
					kind: "chat",
					submissionRequestId: turn.submissionRequestId,
				});
				if (turn.midRun !== true) this.replyDispatcher.beginTurn(turn.conversationId);
				this.noteTurnSender(turn);
			},
			onSubmissionResumed: ({ conversationId, placed, requestId }) => {
				const hasBinding = this.turnAuth.hasConversationBinding(conversationId);
				this.noteTurnSender({
					conversationId,
					submissionRequestId: requestId,
					whenBusy: placed && hasBinding ? "steer" : "follow-up",
				});
			},
			// A submission settles exactly once, whatever its outcome: a dispatched answer, empty
			// final text, an interrupted run, `unanswered`, or a refused submit. Deleting the exact
			// request id keeps a stale admin binding from authorizing a later non-admin turn.
			onSubmissionSettled: (event) => {
				this.settleTurnSender(
					event.conversationId,
					event.submissionRequestId,
					event.preserveReplyState === true,
				);
			},
			onLiveRun: (state) => {
				this.forwardLiveRun(state);
			},
			onRunInterrupted: async ({ conversationId }) => {
				const sessionId = this.sessionIdForDurableConversation(conversationId);
				if (sessionId === undefined) return;
				await this.conversationRuns.interruptActiveRun(sessionId);
			},
			// Detached on purpose: the generation hook must not wait for channel sends (the tool
			// round would stall) or for the conversation lock (a background turn holding it may be
			// waiting on this very run). The dispatcher reserves its outbound lane synchronously, so
			// narration still precedes the turn's final answer.
			onNarration: (narration) => {
				void this.replyDispatcher.handleNarration(narration).catch((error: unknown) => {
					this.runtimeLog.warn("narration delivery failed", {
						conversationId: narration.conversationId,
						error: error instanceof Error ? error.message : String(error),
						narrationId: narration.narrationId,
					});
				});
			},
			// Only chat surfaces stream answer lines mid-run. A workspace or task turn posts its
			// governed result when it settles, so partial code never escapes the worktree.
			readConversationKind: (durableConversationId) =>
				this.turnAuth.readConversationKind(durableConversationId),
			// Only canonical channel chat-send tools count: `workspace_send` and
			// `sticker-meme_send` are not direct sends and must not suppress the final answer.
			isDirectSendTool: (toolName) =>
				isDirectSendToolName(this.pluginHost.resolveModelToolName(toolName) ?? toolName),
			hasDirectSend: (conversationId) => this.replyDispatcher.hasDirectSendThisTurn(conversationId),
			resolveImage: async (part) => {
				if (part.type !== "image" && part.type !== "sticker") return undefined;
				if (part.channelRef?.startsWith("face:") === true) return undefined;
				// Only bytes already in the media store can be shown to the model. A part that only
				// carries a remote URL has not been fetched, so it stays a placeholder rather than
				// blocking the turn on an outbound request.
				const sha256 = part.sha256 ?? (await this.mediaShaFor(part.mediaId));
				if (sha256 === undefined) return undefined;
				try {
					let bytes = await this.media.readBytes(sha256);
					let mimeType = part.mimeType ?? "image/png";
					if (isAnimatedImage(mimeType, bytes)) {
						const sheet = await buildAnimatedFrameSheet(bytes, mimeType, {
							logger: this.runtimeLog,
						});
						if (sheet !== undefined) {
							bytes = sheet.bytes;
							mimeType = sheet.mimeType;
						}
					}
					return {
						data: Buffer.from(bytes).toString("base64"),
						mimeType,
					};
				} catch {
					return undefined;
				}
			},
		});
		await resumePersistedDurableSessions({
			conversationHost: this.conversationHost,
			domainDatabase: this.domainDatabase,
		});
		await this.modelRuntime.hydrateRouting(model);

		const conversationHost = this.conversationHost;
		const dynamicExtensions = buildDynamicHostExtensions({
			audit: (entry) => this.writeAudit(entry),
			conversationHost,
			conversationPolicy: this.conversationPolicy,
			extensions: this.toolExtensions,
			logger: this.logger,
			pluginHost: this.pluginHost,
			prompts: this.prompts,
			runtimeLog: this.runtimeLog,
			turnAuth: this.turnAuth,
		});
		if (conversationHost !== undefined && dynamicExtensions.length > 0) {
			// Install before plugins connect so inbound messages always resolve the extension;
			// the tool getter sees registrations as soon as each plugin's setup completes.
			conversationHost.installExtensions(dynamicExtensions);
		}
		this.transition("plugins");
		await this.toolCompression.start();
		await this.dataHygiene.start();
		await this.pluginHost.start();
		await this.toolCompression
			.checkForUpdates({ allowAutoCompress: false, emitAlert: false, reason: "startup" })
			.catch((error: unknown) => {
				this.runtimeLog.warn("startup tool compression check failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		this.pluginTasks.start();
		await this.memory.start();
		if (conversationHost !== undefined && dynamicExtensions.length > 0) {
			// Reinstall after startup to reset per-conversation checks for sessions that received
			// a message while the extension still had no tools.
			conversationHost.installExtensions(dynamicExtensions);
		}
		await reconcileStartupDeliveriesAndRuns({
			backupDrills: this.backupDrills,
			beforeReadyCallback: this.beforeReadyCallback,
			conversationHost,
			replyDispatcher: this.replyDispatcher,
			runtimeLog: this.runtimeLog,
		});
		this.transition("ready", "ready");
		await startPostReadyBackgroundRunners({
			promptHooks: this.promptHooks,
			runtimeLog: this.runtimeLog,
			schedules: this.schedules,
			sessionMessaging: this.sessionMessaging,
		});
	}

	/** Gate readiness on a service that depends on the database but must precede traffic. */
	setBeforeReady(callback: () => Promise<void>): void {
		this.beforeReadyCallback = callback;
	}

	/** Handles an incoming MCP OAuth browser callback via the active MCP plugin instance. */
	async handleMcpOAuthCallback(params: McpOAuthCallbackParams): Promise<McpOAuthCallbackOutcome> {
		if (this.mcpOAuthCallbackHandler === undefined) {
			return { error: "MCP OAuth handler is not active", ok: false };
		}
		return this.mcpOAuthCallbackHandler(params);
	}

	/** Run one isolated SQLite + blob backup/restore drill and return its secret-free report. */
	async runBackupDrill(runId?: string): Promise<BackupDrillReport> {
		return executeLifecycleBackupDrill({
			backupDrillRoot: this.backupDrillRoot,
			dataDir: this.config.dataDir,
			runId,
		});
	}

	fail(reason: string): void {
		this.failureReason = reason;
		this.currentState = "failed";
		this.currentStage = "failed";
		this.runtimeLog.error("lifecycle failed", { reason, stage: this.currentStage });
	}

	async refreshActiveModelProvider(): Promise<void> {
		await this.modelRuntime.refreshModelPort();
	}

	async applyRuntimeSettings(settings: RuntimeSettings): Promise<void> {
		this.setLogLevel(settings.logLevel);
		await this.modelRuntime.applyRuntimeModelSettings(settings);
		this.runtimeLog.info("runtime settings applied", {
			logLevel: settings.logLevel,
			providerRestartRequired: this.providerRestartRequired,
		});
	}

	/** Apply configuration for a built-in plugin; plugins react through `settings.onChange`. */
	async updatePluginConfig(pluginId: string, patch: Record<string, unknown>): Promise<void> {
		await this.pluginHost.applySettings(pluginId, patch);
		await this.modelRuntime.refreshModelPort();
	}

	async setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
		await this.pluginHost.setEnabled(pluginId, enabled);
		await this.modelRuntime.refreshModelPort();
	}

	async pluginConfig(pluginId: string): Promise<Record<string, unknown>> {
		return this.pluginSettings.read(pluginId);
	}

	async pluginConfigView(pluginId: string) {
		return this.pluginSettings.publicView(pluginId);
	}

	/**
	 * Report a failed inbound pipeline stage. The channel registry calls these handlers from a
	 * detached promise, so without this every processing failure vanished: a contract violation
	 * or database error dropped the message with no log, no audit, and no visible symptom beyond
	 * "the bot did not answer".
	 *
	 * Failures are rate-limited per stage and conversation so a persistent breakage cannot flood
	 * the log buffer; the first occurrence is always logged, and `lastProcessingError` still
	 * carries the raw error for the diagnostics panel.
	 */
	private reportInboundFailure(
		stage: "envelope" | "notice" | "request",
		channelId: string,
		payload: unknown,
		error: unknown,
	): void {
		const cause = error instanceof Error ? error : new Error(String(error));
		this.lastProcessingError = cause;
		const record =
			typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
		const conversationKey = this.conversationKeyOf(record.conversationKey);
		const key = `${stage}:${channelId}:${conversationKey}`;
		const now = Date.now();
		const lastLoggedAt = this.inboundFailureLoggedAt.get(key);
		const shouldLog =
			lastLoggedAt === undefined || now - lastLoggedAt >= INBOUND_FAILURE_LOG_INTERVAL_MS;
		if (shouldLog) this.inboundFailureLoggedAt.set(key, now);
		const eventId = typeof record.id === "string" ? record.id : undefined;
		this.runtimeLog.warn("inbound channel event could not be processed", {
			channelId,
			conversationKey,
			error: cause.message,
			...(eventId === undefined ? {} : { eventId }),
			...(shouldLog ? {} : { suppressed: true }),
			stage,
		});
	}

	/** Stable, log-safe conversation identity for a channel payload. */
	private conversationKeyOf(value: unknown): string {
		if (typeof value !== "object" || value === null) return "unknown";
		const record = value as Record<string, unknown>;
		const kind = typeof record.kind === "string" ? record.kind : "unknown";
		const peer =
			typeof record.groupId === "string"
				? `group:${record.groupId}`
				: typeof record.peerId === "string"
					? `peer:${record.peerId}`
					: "unknown";
		return `${kind}:${peer}`;
	}

	private async handleChannelEnvelope(channelId: string, envelope: MessageEnvelope): Promise<void> {
		try {
			const result = await this.conversationRouter.ingest(envelope);
			if (!result.duplicated && !result.ignored) {
				this.processedMessageCount += 1;
				void this.schedules.cancelRepliedSchedules(result.sessionId).catch((error: unknown) => {
					this.runtimeLog.warn("cancel-if-replied schedule check failed", {
						error: error instanceof Error ? error.message : String(error),
						sessionId: result.sessionId,
					});
				});
			}
		} catch (error) {
			this.lastProcessingError = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
	}

	sessionIdForDurableConversation(durableConversationId: string): string | undefined {
		return lookupSessionIdForDurableConversation(this.domainDatabase, durableConversationId);
	}

	private noteTurnSender(
		turn: Pick<
			AdmittedTurn,
			"conversationId" | "senderExternalId" | "submissionRequestId" | "whenBusy"
		>,
	): void {
		this.turnAuth.noteTurnSender(turn);
	}

	private boundTurnSender(durableConversationId: string): string | null | undefined {
		return this.turnAuth.boundTurnSender(durableConversationId);
	}

	private settleTurnSender(
		durableConversationId: string,
		submissionRequestId: string,
		preserveReplyState = false,
	): void {
		this.turnAuth.settleTurnSender(durableConversationId, submissionRequestId, preserveReplyState);
	}

	/**
	 * Store an inbound media part's bytes and rewrite the part to reference them.
	 *
	 * Channels hand over a remote URL or a platform file reference; nothing else fetches it. Until
	 * the bytes land in the media store, the transcript has nothing to render and the model only
	 * sees a placeholder.
	 */
	private async ingestInboundMedia(part: MessagePart, channelId: string): Promise<MessagePart> {
		if (
			part.type !== "audio" &&
			part.type !== "file" &&
			part.type !== "image" &&
			part.type !== "sticker" &&
			part.type !== "video"
		) {
			return part;
		}
		// QQ native faces have no downloadable bytes; they stay a sticker summary, not a fetch failure.
		if (part.channelRef?.startsWith("face:") === true) return part;
		// Already content-addressed: the bytes are here.
		if (part.sha256 !== undefined && /^[0-9a-f]{64}$/iu.test(part.sha256)) {
			const existing = await this.media.findBySha(part.sha256);
			if (existing !== undefined) {
				this.runtimeLog.trace("inbound media reused from store", {
					mediaId: existing.id,
					sha256: existing.sha256,
					type: part.type,
				});
				const { mediaUnavailableReason: _previousReason, ...base } = part;
				return {
					...base,
					mediaId: existing.id,
					mimeType: part.mimeType ?? existing.mimeType,
					sha256: existing.sha256,
					sizeBytes: part.sizeBytes ?? existing.sizeBytes,
					...inboundDuration(part, existing.durationMs),
				};
			}
		}
		const channel = this.channels.get(channelId);
		const resolved = await this.inboundMedia.resolve(part, channel);
		if (resolved.kind === "unavailable") {
			this.runtimeLog.debug("inbound media is unavailable", {
				channelId,
				reason: resolved.reason,
				type: part.type,
			});
			return { ...part, mediaUnavailableReason: resolved.reason };
		}
		const { stored } = resolved;
		this.runtimeLog.debug("inbound media stored", {
			channelId,
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sizeBytes: stored.sizeBytes,
			type: part.type,
			via: resolved.via,
		});
		const { mediaUnavailableReason: _previousReason, ...base } = part;
		return {
			...base,
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sha256: stored.sha256,
			sizeBytes: stored.sizeBytes,
			...inboundDuration(part, stored.durationMs),
		};
	}

	/** Content hash behind a media row, for parts that reference bytes by id. */
	private async mediaShaFor(mediaId: string | undefined): Promise<string | undefined> {
		if (mediaId === undefined) return undefined;
		const database = this.domainDatabase;
		if (database === undefined) return undefined;
		const [row] = database
			.select({ sha256: media.sha256 })
			.from(media)
			.where(eq(media.id, mediaId))
			.limit(1)
			.all();
		return row?.sha256;
	}

	/**
	 * Forward durable live-run state to plugin hooks. Failing handlers never affect the run
	 * (`HookBus.emit` catches per handler). `conversationId` here is the durable id; the event
	 * stream resolves it to a domain session id before publishing.
	 */
	private forwardLiveRun(state: LiveRunSnapshot): void {
		this.hooks.emitDetached("agent.activity", state);
		const sessionId = this.sessionIdForDurableConversation(state.conversationId);
		if (sessionId === undefined) return;
		void this.conversationRuns.observeRunSnapshot(sessionId, state).catch((error: unknown) => {
			this.runtimeLog.warn("failed to persist live run rounds", {
				conversationId: state.conversationId,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	/**
	 * Forward durable activity-window transitions to plugin hooks. Failing handlers never
	 * affect message processing (`HookBus.emit` catches per handler).
	 */
	private forwardActivityEvent(event: ActivityWindowEvent): void {
		this.hooks.emitDetached(event.type === "opened" ? "activity.opened" : "activity.closed", {
			activityId: event.activityId,
			conversationId: event.conversationId,
			envelopeCount: event.envelopeCount,
		});
		if (event.type === "closed") {
			void this.memory.noteConversationActivity({ durableConversationId: event.conversationId });
		}
	}

	private async handleChannelNotice(channelId: string, notice: ChannelNotice): Promise<void> {
		try {
			const result = await this.conversationRouter.ingestNotice(notice);
			if (notice.noticeType === "poke" && notice.isSelfTarget === true && !result.duplicated) {
				const wake = await this.conversationRouter.wakeFromNotice(notice, result);
				this.runtimeLog.info("poke at bot received", {
					channelId,
					conversationKey: notice.conversationKey,
					senderId: notice.actorId,
					wakeReason: wake.reason,
					woken: wake.woken,
				});
				await this.writeAudit({
					action: "channel.poke-at-bot",
					actorId: notice.actorId ?? "unknown",
					actorKind: "user",
					payload: {
						noticeId: notice.id,
						sessionId: result.sessionId,
						wakeReason: wake.reason,
						woken: wake.woken,
					},
					result: "ok",
					...(notice.actorId === undefined ? {} : { targetId: notice.actorId }),
					targetKind: "channel-user",
				});
			}
		} catch (error) {
			this.lastProcessingError = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
	}

	private async handleChannelRequest(_channelId: string, request: ChannelRequest): Promise<void> {
		try {
			await this.requestService.persist(request);
		} catch (error) {
			this.lastProcessingError = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
	}

	triggerStats(): ReturnType<ConversationRouter["triggerStats"]> {
		return this.conversationRouter.triggerStats();
	}

	async processEnvelope(envelope: MessageEnvelope): Promise<void> {
		await this.handleChannelEnvelope(envelope.channelId, envelope);
	}

	async processRequest(request: ChannelRequest): Promise<void> {
		await this.handleChannelRequest(request.channelId, request);
	}

	async processNotice(notice: ChannelNotice): Promise<void> {
		await this.handleChannelNotice(notice.channelId, notice);
	}

	async resolveChannelRequest(
		requestId: string,
		action: "approve" | "reject",
		reason?: string,
	): Promise<{ status: "approved" | "rejected" | "failed" | "uncertain" }> {
		return this.requestService.respond(requestId, action, reason);
	}

	/** Admin chat-snapshot service; available once construction is complete. */
	get chatSnapshots(): ChatSnapshotService {
		if (this.chatSnapshotService === undefined) {
			throw new Error("Chat snapshot service is not ready");
		}
		return this.chatSnapshotService;
	}

	async writeAudit(entry: AuditEntry): Promise<void> {
		await writeDomainAudit(this.domainDatabase, entry);
	}

	/** Registers a synchronous shutdown callback. Used by services that hold the domain DB. */
	onStop(listener: () => void): () => void {
		this.stopListeners.add(listener);
		return () => this.stopListeners.delete(listener);
	}

	async stop(): Promise<void> {
		this.transition("stopping", "maintenance");
		this.githubAuth.close();
		this.backupDrills.stop();
		this.toolCompression.stop();
		this.dataHygiene.stop();
		this.restartCoordinator.close();
		this.promptHooks.close();
		for (const listener of this.stopListeners) {
			try {
				listener();
			} catch (error) {
				this.runtimeLog.warn("shutdown listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.stopListeners.clear();
		this.turnAuth.clearCompletionPrincipals();
		this.pluginTasks.stop();
		this.schedules.stop();
		this.replyDispatcher.stopPendingReconciliation();
		await this.workspaceNative.dispose();
		this.aiProviders.stop();
		await this.pluginHost.stop();
		await this.conversationHost?.close();
		await this.cache.close();
		this.pluginDatabases.closeAll();
		this.domainDatabase?.$client.close();
		this.runtimeLog.info("lifecycle stopped");
		this.removeFileSink?.();
		this.removeFileSink = undefined;
		this.dailyFileSink?.close();
		this.dailyFileSink = undefined;
	}
}

export { loadConfig };
