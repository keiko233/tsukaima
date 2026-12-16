import type {
	ChannelNotice,
	ChannelRequest,
	MessageEnvelope,
	RestartMode,
	RestartStatus,
	WorkspaceTaskStatus,
} from "@tsukaima/contracts";
import type {
	ConversationGatePort,
	DurableExtension,
	ModelPolicy,
	ModelPolicyRouter,
	TanStackConversationHost,
	TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { BackupDrillReport } from "@tsukaima/migration";
import type { AuditEntry } from "@tsukaima/sdk";
import type { McpOAuthCallbackOutcome, McpOAuthCallbackParams } from "@tsukaima/contracts";
import { loadConfig, type TsukaimaConfig } from "./config.ts";
import {
	lookupDurableConversationIdForSession,
	lookupSessionIdForDurableConversation,
	writeDomainAudit,
} from "./lifecycle/boot-storage.ts";
import {
	LifecycleServiceContainer,
	createLifecycleDomainGraph,
	type LifecycleDomainGraph,
} from "./lifecycle/domain-wiring.ts";
import {
	executeLifecycleBackupDrill,
	scheduleLifecycleRestart,
} from "./lifecycle/ops-coordinator.ts";
import {
	resolveMediaLocalFileAllowedRoots,
	type McpOAuthCallbackHandler,
} from "./lifecycle/plugin-bindings.ts";
import { startLifecycleRuntime, stopLifecycleRuntime } from "./lifecycle/runtime-runner.ts";
import { SessionConversationIndex } from "./lifecycle/session-id-index.ts";
import type { LifecycleOptions, LifecycleState } from "./lifecycle/types.ts";
import type { DailyFileLogSink } from "./logging.ts";
import type { RuntimeSettings } from "./runtime-settings.ts";
import { ChatSnapshotService } from "./services/chat-snapshot.ts";
import type { RestartIntent } from "./services/restart-coordinator.ts";
import type { SidechatService } from "./services/sidechat.ts";
import type { WorkspaceRunFinishedEvent } from "./services/workspace-native-runner.ts";

export { loadConfig, resolveMediaLocalFileAllowedRoots };
export type { LifecycleOptions, LifecycleState } from "./lifecycle/types.ts";

export class TsukaimaLifecycle extends LifecycleServiceContainer {
	conversationHost: TanStackConversationHost | undefined;
	domainDatabase: TsukaimaDatabase | undefined;
	harnessPersistence: TsukaimaPersistenceBundle | undefined;
	logLevel: TsukaimaConfig["logLevel"];

	private readonly chatSnapshotService: ChatSnapshotService;
	private readonly stopListeners = new Set<() => void>();
	private currentState: LifecycleState["state"] = "starting";
	private currentStage = "initialize";
	private failureReason: string | undefined;
	private dailyFileSink: DailyFileLogSink | undefined;
	private removeFileSink: (() => void) | undefined;
	private mcpOAuthCallbackHandler: McpOAuthCallbackHandler | undefined;
	private sidechatService: SidechatService | undefined;
	private conversationGateService: ConversationGatePort | undefined;
	private beforeReadyCallback: (() => Promise<void>) | undefined;

	constructor(config: TsukaimaConfig, options?: LifecycleOptions) {
		super(
			config,
			createLifecycleDomainGraph(config, options, {
				applyRuntimeSettings: (settings) => this.applyRuntimeSettings(settings),
				audit: (entry) => this.writeAudit(entry),
				cancelRestart: (reason) => this.cancelRestart(reason),
				conversationGateService: () => this.conversationGateService,
				conversationHost: () => this.conversationHost,
				currentState: () => this.currentState,
				domainDatabase: () => this.domainDatabase,
				harnessPersistence: () => this.harnessPersistence,
				mcpOAuthCallback: {
					get: () => this.mcpOAuthCallbackHandler,
					set: (handler) => {
						this.mcpOAuthCallbackHandler = handler;
					},
				},
				refreshActiveModelProvider: () => this.refreshActiveModelProvider(),
				runBackupDrill: (runId) => this.runBackupDrill(runId),
				scheduleRestart: (input) => this.scheduleRestart(input),
				sessionIdForDurableConversation: (id) => this.sessionIdForDurableConversation(id),
				setPluginEnabled: (pluginId, enabled) => this.setPluginEnabled(pluginId, enabled),
				updatePluginConfig: (pluginId, patch) => this.updatePluginConfig(pluginId, patch),
			}),
		);
		this.logLevel = config.logLevel;
		this.chatSnapshotService = new ChatSnapshotService(this);
	}
	get activeModelProviderId(): string | undefined {
		return this.graph.modelRuntime.activeProviderId;
	}
	get modelRouter(): ModelPolicyRouter | undefined {
		return this.graph.modelRuntime.modelRouter;
	}
	set modelRouter(value: ModelPolicyRouter | undefined) {
		this.graph.modelRuntime.modelRouter = value;
	}
	get providerRestartRequired(): boolean {
		return this.graph.modelRuntime.providerRestartRequired;
	}
	set providerRestartRequired(value: boolean) {
		this.graph.modelRuntime.providerRestartRequired = value;
	}
	get routingPolicies(): readonly ModelPolicy[] {
		return this.graph.modelRuntime.routingPolicies;
	}
	set routingPolicies(value: readonly ModelPolicy[]) {
		this.graph.modelRuntime.routingPolicies = value;
	}
	get lastProcessingError(): Error | undefined {
		return this.graph.channelIngress.lastProcessingError;
	}
	set lastProcessingError(value: Error | undefined) {
		this.graph.channelIngress.lastProcessingError = value;
	}
	get processedMessageCount(): number {
		return this.graph.channelIngress.processedMessageCount;
	}
	set processedMessageCount(value: number) {
		this.graph.channelIngress.processedMessageCount = value;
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
	get chatSnapshots(): ChatSnapshotService {
		return this.chatSnapshotService;
	}

	setRestartHandler(handler: (intent: RestartIntent) => Promise<void> | void): void {
		this.restartCoordinator.setHandler(handler);
	}

	scheduleRestart(
		input: {
			readonly delaySeconds?: number;
			readonly mode?: RestartMode;
			readonly reason?: string;
			readonly requestedBy?: string;
		} = {},
	): Promise<RestartStatus> {
		return scheduleLifecycleRestart(this.restartCoordinator, input);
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

	private transition(stage: string, state: LifecycleState["state"] = "starting"): void {
		this.currentStage = stage;
		this.currentState = state;
		this.graph.runtimeLog.info(state === "ready" ? "server ready" : "lifecycle stage", {
			stage,
			state,
		});
	}

	private setLogLevel(level: TsukaimaConfig["logLevel"]): void {
		this.logLevel = level;
		this.logger.setLevel(level);
	}

	async start(): Promise<void> {
		const started = await startLifecycleRuntime({
			audit: (entry) => this.writeAudit(entry),
			beforeReadyCallback: this.beforeReadyCallback,
			config: this.config,
			existingDailyFileSink: this.dailyFileSink,
			existingRemoveFileSink: this.removeFileSink,
			graph: this.graph,
			onDatabaseOpened: (storage) => {
				this.domainDatabase = storage.domainDatabase;
				this.harnessPersistence = storage.harnessPersistence;
			},
			onGatesReady: (gates) => {
				this.sidechatService = gates.sidechatService;
				this.conversationGateService = gates.conversationGateService;
			},
			onHostCreated: (host) => {
				this.conversationHost = host;
			},
			sessionIdForDurableConversation: (id) => this.sessionIdForDurableConversation(id),
			setLogLevel: (level) => this.setLogLevel(level),
			transition: (stage, state) => this.transition(stage, state),
		});
		this.dailyFileSink = started.dailyFileSink;
		this.removeFileSink = started.removeFileSink;
	}

	setBeforeReady(callback: () => Promise<void>): void {
		this.beforeReadyCallback = callback;
	}

	async handleMcpOAuthCallback(params: McpOAuthCallbackParams): Promise<McpOAuthCallbackOutcome> {
		if (this.mcpOAuthCallbackHandler === undefined) {
			return { error: "MCP OAuth handler is not active", ok: false };
		}
		return this.mcpOAuthCallbackHandler(params);
	}

	async runBackupDrill(runId?: string): Promise<BackupDrillReport> {
		return executeLifecycleBackupDrill({
			backupDrillRoot: this.graph.backupDrillRoot,
			dataDir: this.config.dataDir,
			runId,
		});
	}

	fail(reason: string): void {
		this.failureReason = reason;
		this.currentState = "failed";
		this.currentStage = "failed";
		this.graph.runtimeLog.error("lifecycle failed", { reason, stage: this.currentStage });
	}

	async refreshActiveModelProvider(): Promise<void> {
		await this.graph.modelRuntime.refreshModelPort();
	}

	async applyRuntimeSettings(settings: RuntimeSettings): Promise<void> {
		this.setLogLevel(settings.logLevel);
		await this.graph.modelRuntime.applyRuntimeModelSettings(settings);
		this.graph.runtimeLog.info("runtime settings applied", {
			logLevel: settings.logLevel,
			providerRestartRequired: this.providerRestartRequired,
		});
	}

	async updatePluginConfig(pluginId: string, patch: Record<string, unknown>): Promise<void> {
		await this.pluginHost.applySettings(pluginId, patch);
		await this.graph.modelRuntime.refreshModelPort();
	}

	async setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
		await this.pluginHost.setEnabled(pluginId, enabled);
		await this.graph.modelRuntime.refreshModelPort();
	}

	async pluginConfig(pluginId: string): Promise<Record<string, unknown>> {
		return this.pluginSettings.read(pluginId);
	}

	async pluginConfigView(pluginId: string) {
		return this.pluginSettings.publicView(pluginId);
	}

	readonly sessionIndex = new SessionConversationIndex();

	bindSessionConversation(sessionId: string, durableConversationId: string): void {
		this.sessionIndex.bind(sessionId, durableConversationId);
	}

	sessionIdForDurableConversation(durableConversationId: string): string | undefined {
		const cached = this.sessionIndex.sessionIdFor(durableConversationId);
		if (cached !== undefined) return cached;
		const found = lookupSessionIdForDurableConversation(this.domainDatabase, durableConversationId);
		if (found !== undefined) this.sessionIndex.bind(found, durableConversationId);
		return found;
	}

	durableConversationIdForSession(sessionId: string): string | undefined {
		const cached = this.sessionIndex.durableIdFor(sessionId);
		if (cached !== undefined) return cached;
		const found = lookupDurableConversationIdForSession(this.domainDatabase, sessionId);
		if (found !== undefined) this.sessionIndex.bind(sessionId, found);
		return found;
	}

	triggerStats() {
		return this.conversationRouter.triggerStats();
	}

	async processEnvelope(envelope: MessageEnvelope): Promise<void> {
		await this.graph.channelIngress.handleChannelEnvelope(envelope.channelId, envelope);
	}

	async processRequest(request: ChannelRequest): Promise<void> {
		await this.graph.channelIngress.handleChannelRequest(request.channelId, request);
	}

	async processNotice(notice: ChannelNotice): Promise<void> {
		await this.graph.channelIngress.handleChannelNotice(notice.channelId, notice);
	}

	async resolveChannelRequest(
		requestId: string,
		action: "approve" | "reject",
		reason?: string,
	): Promise<{ status: "approved" | "rejected" | "failed" | "uncertain" }> {
		return this.requestService.respond(requestId, action, reason);
	}

	async writeAudit(entry: AuditEntry): Promise<void> {
		await writeDomainAudit(this.domainDatabase, entry);
	}

	onStop(listener: () => void): () => void {
		this.stopListeners.add(listener);
		return () => this.stopListeners.delete(listener);
	}

	async stop(): Promise<void> {
		this.sessionIndex.clear();
		await stopLifecycleRuntime({
			conversationHost: this.conversationHost,
			dailyFileSink: this.dailyFileSink,
			domainDatabase: this.domainDatabase,
			graph: this.graph,
			removeFileSink: this.removeFileSink,
			stopListeners: this.stopListeners,
			transition: (stage, state) => this.transition(stage, state),
		});
		this.removeFileSink = undefined;
		this.dailyFileSink = undefined;
	}

	private get workspaceToolsExtension(): DurableExtension {
		return this.graph.toolExtensions.workspaceToolsExtension;
	}
	private get scheduleToolsExtension(): DurableExtension {
		return this.graph.toolExtensions.scheduleToolsExtension;
	}
	private get codingAgentToolsExtension(): DurableExtension {
		return this.graph.toolExtensions.codingAgentToolsExtension;
	}
	private get chatSelfTuneToolsExtension(): DurableExtension {
		return this.graph.toolExtensions.chatSelfTuneToolsExtension;
	}
	private get turnSenders() {
		return this.graph.turnAuth.turnSenders;
	}
	private get workspaceCompletionPrincipals() {
		return this.graph.turnAuth.workspaceCompletionPrincipals;
	}
	private applySessionToolPolicy(
		durableConversationId: string,
		policy: Parameters<LifecycleDomainGraph["turnAuth"]["applySessionToolPolicy"]>[1],
	): Promise<void> {
		return this.graph.turnAuth.applySessionToolPolicy(durableConversationId, policy);
	}
	private notifyWorkspaceParent(
		event: WorkspaceRunFinishedEvent,
		taskStatus?: WorkspaceTaskStatus | null,
	): Promise<void> {
		return this.graph.workspaceCoordinator.notifyWorkspaceParent(event, taskStatus);
	}
	private noteTurnSender(
		turn: Parameters<LifecycleDomainGraph["turnAuth"]["noteTurnSender"]>[0],
	): void {
		this.graph.turnAuth.noteTurnSender(turn);
	}
	private boundTurnSender(durableConversationId: string): string | null | undefined {
		return this.graph.turnAuth.boundTurnSender(durableConversationId);
	}
	private settleTurnSender(
		durableConversationId: string,
		submissionRequestId: string,
		preserveReplyState = false,
	): void {
		this.graph.turnAuth.settleTurnSender(
			durableConversationId,
			submissionRequestId,
			preserveReplyState,
		);
	}
	private handleChannelEnvelope(channelId: string, envelope: MessageEnvelope): Promise<void> {
		return this.graph.channelIngress.handleChannelEnvelope(channelId, envelope);
	}
}
