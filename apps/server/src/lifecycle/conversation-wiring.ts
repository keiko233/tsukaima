import { join } from "node:path";
import { messagePartsText, type MessagePart } from "@tsukaima/contracts";
import type { ConversationExecutionLock } from "@tsukaima/core";
import { MigrationRegistry, PluginDatabaseStore } from "@tsukaima/plugin-registry";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import { readRuntimeSettings } from "../runtime-settings.ts";
import { ChannelRegistry } from "../services/channel-registry.ts";
import { ChatHistoryService } from "../services/chat-history-service.ts";
import type { DrizzleContextProvider } from "../services/context-provider.ts";
import { ConversationPacingTracker } from "../services/conversation-pacing.ts";
import { ConversationPolicyService } from "../services/conversation-policy.ts";
import { ConversationRouter } from "../services/conversation-router.ts";
import type { ConversationRunService } from "../services/conversation-runs.ts";
import { FollowUpIntentStore } from "../services/follow-up-intents.ts";
import type { HookBus } from "../services/hook-bus.ts";
import { MediaService } from "../services/media-service.ts";
import { MemoryService } from "../services/memory-service.ts";
import type { NotebookPatchedEvent } from "../services/memory/types.ts";
import type { ModelRoleResolver } from "../services/model-role-routing.ts";
import { OutboundService } from "../services/outbound.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import { PluginSettingsStore } from "../services/plugin-settings.ts";
import { PluginStatusStore } from "../services/plugin-status.ts";
import { PluginStorageStore } from "../services/plugin-storage.ts";
import { PluginTaskService } from "../services/plugin-task-service.ts";
import type { PromptHookService } from "../services/prompt-hooks.ts";
import type { PromptService } from "../services/prompts.ts";
import { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import { ReplyExpectationStore } from "../services/reply-expectations.ts";
import { RequestService } from "../services/request-service.ts";
import type { SessionBaselineStore } from "../services/session-baseline.ts";
import { SocialProfileService } from "../services/social-profile.ts";
import type { LifecycleChannelIngress } from "./channel-ingress.ts";
import { createLifecycleContextProvider } from "./context-hints.ts";
import type { LifecycleHostCallbacks } from "./wiring-types.ts";
import type { LifecycleModelRuntime } from "./model-runtime.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";
import type { LifecycleOptions } from "./types.ts";

export interface ConversationMessagingGraph {
	readonly channels: ChannelRegistry;
	readonly chatHistory: ChatHistoryService;
	readonly contextProvider: DrizzleContextProvider;
	readonly conversationPacing: ConversationPacingTracker;
	readonly conversationPolicy: ConversationPolicyService;
	readonly conversationRouter: ConversationRouter;
	readonly followUpIntents: FollowUpIntentStore;
	readonly media: MediaService;
	readonly memory: MemoryService;
	readonly outbound: OutboundService;
	readonly pluginDatabases: PluginDatabaseStore;
	readonly pluginMigrations: MigrationRegistry;
	readonly pluginSettings: PluginSettingsStore;
	readonly pluginStatuses: PluginStatusStore;
	readonly pluginStorage: PluginStorageStore;
	readonly pluginTasks: PluginTaskService;
	readonly replyDispatcher: ReplyDispatcher;
	readonly replyExpectations: ReplyExpectationStore;
	readonly requestService: RequestService;
	readonly socialProfiles: SocialProfileService;
}

export function createConversationMessagingGraph(input: {
	readonly activeTasksHint?: (durableConversationId: string) => Promise<string | undefined>;
	readonly channelIngress: LifecycleChannelIngress;
	readonly config: TsukaimaConfig;
	readonly conversationRuns: ConversationRunService;
	readonly executionLock: ConversationExecutionLock;
	readonly hooks: HookBus;
	readonly host: LifecycleHostCallbacks;
	readonly modelRoleResolver: ModelRoleResolver;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly options: LifecycleOptions | undefined;
	readonly onMemoryPendingChanged?: (() => void) | undefined;
	readonly onNotebookPatched?: ((event: NotebookPatchedEvent) => void) | undefined;
	readonly onRequestPendingChanged?: (() => void) | undefined;
	readonly pluginHost: () => PluginHost;
	readonly promptHooks: PromptHookService;
	readonly prompts: PromptService;
	readonly runtimeLog: Logger;
	readonly sessionBaselines: SessionBaselineStore;
	readonly turnAuth: TurnAuthTracker;
}): ConversationMessagingGraph {
	const {
		channelIngress,
		config,
		conversationRuns,
		executionLock,
		hooks,
		host,
		modelRoleResolver,
		modelRuntime,
		options,
		promptHooks,
		prompts,
		runtimeLog,
		sessionBaselines,
		turnAuth,
	} = input;
	const localRefs: {
		pluginSettings?: PluginSettingsStore;
		replyDispatcher?: ReplyDispatcher;
	} = {};

	const channels = new ChannelRegistry({
		onEnvelope: (channelId, envelope) => {
			void channelIngress
				.handleChannelEnvelope(channelId, envelope)
				.catch((error: unknown) =>
					channelIngress.reportInboundFailure("envelope", channelId, envelope, error),
				);
		},
		onNotice: (channelId, notice) => {
			void channelIngress
				.handleChannelNotice(channelId, notice)
				.catch((error: unknown) =>
					channelIngress.reportInboundFailure("notice", channelId, notice, error),
				);
		},
		onRequest: (channelId, request) => {
			void channelIngress
				.handleChannelRequest(channelId, request)
				.catch((error: unknown) =>
					channelIngress.reportInboundFailure("request", channelId, request, error),
				);
		},
	});

	const media = new MediaService({
		allowedPrivateHosts: config.mediaFetchAllowedHosts,
		blobsDir: join(config.dataDir, "blobs"),
		database: host.domainDatabase,
		logger: runtimeLog,
	});

	const conversationPacing = new ConversationPacingTracker();
	const conversationPolicy = new ConversationPolicyService({
		database: host.domainDatabase,
		host: host.conversationHost,
		logger: runtimeLog,
		onPolicySynced: (durableConversationId, policy) =>
			turnAuth.applySessionToolPolicy(durableConversationId, policy),
	});

	const chatHistory = new ChatHistoryService({
		database: host.domainDatabase,
		logger: runtimeLog,
		policyService: conversationPolicy,
	});

	const conversationRouter = new ConversationRouter({
		applyModelToolPolicy: (durableConversationId, policy) =>
			turnAuth.applySessionToolPolicy(durableConversationId, policy),
		audit: host.audit,
		conversationGate: host.conversationGateService,
		database: host.domainDatabase,
		host: host.conversationHost,
		ingestMedia: (part, channelId, context) =>
			channelIngress.ingestInboundMedia(part, channelId, context),
		logger: runtimeLog,
		timeZone: config.timeZone,
		onInboundTrigger: (conversationId) =>
			localRefs.replyDispatcher!.cancelPendingOutput(conversationId),
		onQuietFeedback: async ({ matched, sessionId }) => {
			const existing = await promptHooks.list({ includeFinished: false, sessionId });
			for (const hook of existing) {
				if (hook.createdBy === "harness-quiet-feedback" && hook.targetSessionId === sessionId) {
					await promptHooks.cancel(hook.id, "replaced by newer quiet feedback");
				}
			}
			await promptHooks.add({
				createdBy: "harness-quiet-feedback",
				expiresAtMs: Date.now() + 30 * 60_000,
				kind: "runtime",
				metadata: matched === undefined ? {} : { matched },
				prompt:
					"[Room feedback] Someone recently asked you to be quieter or stop interrupting here. Keep replies brief, do not chime in uninvited, consider adjusting your chat settings (chat_settings_adjust), and prefer TSUKAIMA_LURK when unsure.",
				targetSessionId: sessionId,
			});
		},
		onInboundPersisted: ({ chatObjectId, classification, decisionGated, envelope, sessionId }) => {
			hooks.emitDetached("message.received", {
				channelId: envelope.channelId,
				chatObjectId,
				classification,
				...(decisionGated === true ? { decisionGated: true } : {}),
				envelope,
				sessionId,
			});
		},
		pacing: conversationPacing,
		policy: conversationPolicy,
		promptContext: (sessionId) => turnAuth.renderInjectedPromptHooks(sessionId),
		onSessionBaseline: ({ baseline, chatObjectId, sessionId }) => {
			hooks.emitDetached("session.baseline", { baseline, chatObjectId, sessionId });
		},
		runs: () => conversationRuns,
		sessionBaselines,
	});

	const outbound = new OutboundService({
		audit: host.audit,
		channels,
		database: host.domainDatabase,
		effectivePolicy: (sessionId) => conversationPolicy.effectivePolicy(sessionId),
		hooks,
		logger: runtimeLog,
		onDirectSend: (durableConversationId, text) =>
			localRefs.replyDispatcher!.noteDirectSend(durableConversationId, text),
		runs: () => conversationRuns,
		onToolSend: (sent) =>
			localRefs.replyDispatcher!.noteDirectSendParts(sent.durableConversationId, sent.parts),
		runOnOutboundLane: (durableConversationId, task) =>
			localRefs.replyDispatcher!.runOnOutboundLane(durableConversationId, task),
		router: () => conversationRouter,
	});

	const contextProvider = createLifecycleContextProvider({
		activeModelTarget: () => modelRuntime.activeModelTarget(),
		...(input.activeTasksHint === undefined ? {} : { activeTasksHint: input.activeTasksHint }),
		config,
		conversationGate: host.conversationGateService,
		conversationHost: host.conversationHost,
		conversationPolicy,
		domainDatabase: host.domainDatabase,
		pluginHost: input.pluginHost,
		pluginSettings: () => localRefs.pluginSettings!,
		prompts,
		runtimeLog,
		turnAuth,
	});

	const requestService = new RequestService({
		audit: host.audit,
		channels,
		database: host.domainDatabase,
		logger: runtimeLog,
		onPendingChanged: input.onRequestPendingChanged,
	});

	const pluginSettings = new PluginSettingsStore({
		database: host.domainDatabase,
		env: options?.env ?? {},
	});
	localRefs.pluginSettings = pluginSettings;
	const pluginStatuses = new PluginStatusStore();
	const pluginStorage = new PluginStorageStore(host.domainDatabase);
	const pluginDatabases = new PluginDatabaseStore({ directory: join(config.dataDir, "plugins") });
	const pluginMigrations = new MigrationRegistry({ databases: pluginDatabases });
	const pluginTasks = new PluginTaskService({
		database: host.domainDatabase,
		hooks,
		lock: executionLock,
		logger: runtimeLog,
	});

	const memory = new MemoryService({
		audit: host.audit,
		complete: (prompt, modelId, signal) =>
			modelRuntime.completeMemoryPrompt(prompt, modelId, signal),
		database: host.domainDatabase,
		defaultModelId: async () => {
			const database = host.domainDatabase();
			if (database === undefined) return undefined;
			const configured = (await readRuntimeSettings(database)).memoryModelId;
			if (configured !== undefined) return configured;
			return modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.memoryExtract)[0]?.modelId;
		},
		embed: (texts) => modelRuntime.embedMemoryTexts(texts),
		embeddingModelId: async () =>
			(await modelRoleResolver.resolve(MODEL_CAPABILITIES.embedding).catch(() => undefined))?.target
				.modelId,
		extractionPrompt: () => prompts.render("memory-extraction"),
		llmEnabled: () =>
			modelRuntime.memoryModel !== undefined && modelRuntime.memoryModel.providerId !== "fake",
		logger: runtimeLog,
		onNotebookPatched: input.onNotebookPatched,
		onPendingChanged: input.onMemoryPendingChanged,
		policyService: conversationPolicy,
		tasks: pluginTasks,
		timeZone: config.timeZone,
	});
	memory.registerTaskHandlers(pluginTasks);

	const socialProfiles = new SocialProfileService({
		database: host.domainDatabase,
		logger: runtimeLog,
		policyService: conversationPolicy,
	});
	const replyExpectations = new ReplyExpectationStore({ database: host.domainDatabase });
	const followUpIntents = new FollowUpIntentStore({ database: host.domainDatabase });

	hooks.on("message.received", (payload) => {
		if (typeof payload !== "object" || payload === null) return;
		const record = payload as {
			classification?: unknown;
			decisionGated?: unknown;
			envelope?: { parts?: readonly MessagePart[] };
			sessionId?: unknown;
		};
		if (typeof record.sessionId !== "string") return;
		const text =
			Array.isArray(record.envelope?.parts) && record.envelope.parts.length > 0
				? messagePartsText(record.envelope.parts)
				: undefined;
		const skipRefusalDetection =
			record.decisionGated === true && record.classification !== "direct";
		void socialProfiles
			.recordInbound({
				conversationId: record.sessionId,
				...(skipRefusalDetection ? { skipRefusalDetection: true } : {}),
				...(text === undefined ? {} : { text }),
				timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
			})
			.catch((error: unknown) => {
				runtimeLog.debug("social profile inbound update skipped", {
					error: error instanceof Error ? error.message : String(error),
					sessionId: record.sessionId,
				});
			});
	});
	hooks.on("after.reply", (payload) => {
		if (typeof payload !== "object" || payload === null) return;
		const record = payload as { deliveryStatus?: unknown; sessionId?: unknown };
		if (typeof record.sessionId !== "string") return;
		void memory.noteConversationActivity({ conversationId: record.sessionId });
		void socialProfiles
			.recordOutbound({
				conversationId: record.sessionId,
				delivered: record.deliveryStatus === "sent",
				proactive: false,
			})
			.catch(() => undefined);
	});

	const replyDispatcher = new ReplyDispatcher({
		audit: host.audit,
		channels,
		database: host.domainDatabase,
		expectations: replyExpectations,
		followUps: followUpIntents,
		hooks,
		resolveAnswer: async (durableConversationId, submissionRequestId) =>
			(await host
				.conversationHost()
				?.resolveSubmissionAnswer(durableConversationId, submissionRequestId)) ?? {
				status: "missing",
			},
		lock: executionLock,
		logger: runtimeLog,
		pacing: conversationPacing,
		policy: conversationPolicy,
		runs: () => conversationRuns,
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
					resolveReplyAsQuote: async () => {
						const adapter = channels.list().find((item) => item.replyAsQuoteMode !== undefined);
						return adapter?.replyAsQuoteMode?.() ?? "auto";
					},
				}
			: { replyAsQuote: options.reply.replyAsQuote }),
		...(options?.reply?.splitMaxChars === undefined
			? {}
			: { splitMaxChars: options.reply.splitMaxChars }),
	});
	localRefs.replyDispatcher = replyDispatcher;

	return {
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
	};
}
