import type { AnyTextAdapter, AnyTool, ModelMessage } from "@tanstack/ai";
import {
	type AnyHarness,
	type HarnessHost,
	type HarnessHostOptions,
	type HarnessPersistence,
	type HarnessSession,
	type SessionEvent,
	type UserInput,
	createHarnessHost,
	defineHarness,
	retryTransientErrors,
} from "@tanstack/ai-harness";
import { type MetadataStore, memoryPersistence } from "@tanstack/ai-persistence";
import {
	type ConversationPolicy,
	type HarnessName,
	type HarnessSurface,
	type OutboundEmojiPolicy,
	conversationPolicyFromActivityAggregation,
	conversationPolicySchema,
	defaultConversationPolicy,
	durableDocumentKinds,
} from "@tsukaima/contracts";
import { harnessLoopStrategy } from "./chat-host-step-guard.ts";
import { resolveOutboundEmojiPolicy } from "../emoji-guard.ts";
import {
	ConversationExecutionLock,
	defaultConversationExecutionLock,
	withConversationLock,
} from "../execution-lock.ts";
import { type CoreLogger, createFallbackCoreLogger } from "../logger.ts";
import { type ModelPort, createFakeModel } from "../model.ts";
import { type EntryRecord, type Extension, type ToolRegistration } from "../model-types.ts";
import { waitForPendingTransactions } from "../persistence/transaction.ts";
import type { TurnFormatOptions } from "../turn-format.ts";
import { ChatHostActivityCoordinator } from "./chat-host-activity.ts";
import { ChatHostContextCoordinator } from "./chat-host-context.ts";
import {
	COMPACT_COMMAND_NAME,
	NS_META,
	NS_POLICY,
	NS_SUBMISSION,
	NS_TOOLS,
	NS_WINDOW,
	envelopesToText as formatStoredEnvelopesToText,
	envelopesToUserInput as formatStoredEnvelopesToUserInput,
	extractCompactionSummaryFromText,
	extractDiscoveredToolsFromMessages,
	modelMessageText,
	type ActivityWindowState,
	type StoredEnvelope,
	type StoredSubmissionState,
	type StoredThreadPolicyState,
} from "./chat-host-helpers.ts";
import { createDiscoveredToolInvalidator } from "./chat-host-runtime-epoch.ts";
import { ChatHostSessionPlugin } from "./chat-host-session-plugin.ts";
import { ChatHostTurnDispatcher } from "./chat-host-turn-dispatch.ts";
import type {
	ActivityWindowEvent,
	AppendConversationInput,
	AppendConversationResult,
	BackgroundTurnInput,
	BackgroundTurnResult,
	CompactConversationResult,
	ConversationAgentSettings,
	ConversationAnswer,
	ConversationContextInspection,
	DurableConversationHostOptions,
	InspectConversationContextOptions,
	LiveRunSnapshot,
	RawHostToolInfo,
	ResolveToolsForConversationOptions,
	SeedConversationBaselineResult,
	SubmissionAnswerResolution,
} from "./chat-host-types.ts";
import { imEnvelopeRecord, imLogState, imModelProjection, type ImLogState } from "./im-records.ts";
import { createFakeTextAdapter, modelPortToTextAdapter } from "./model-port-adapter.ts";
import { createRunProgressObserver } from "./run-progress.ts";
import { liveRunSnapshot } from "./run-track-state.ts";
import { ConversationSessionCache } from "./session-cache.ts";
import { ThreadEventBus } from "./thread-event-bus.ts";
import {
	TSUKAIMA_CHAT_HARNESS_NAME,
	assertNoCodingToolsOnChatSurface,
} from "./surface-isolation.ts";
import { ChatToolCatalog, type ThreadToolAccessState } from "./tool-bridge.ts";
import type {
	ResolveModelAdapterInput,
	ResolvedModelAdapter,
	TsukaimaConversationHostPort,
	TsukaimaToolRegistration,
} from "./types.ts";

export interface TanStackConversationHostOptions extends DurableConversationHostOptions {
	readonly adapter?: AnyTextAdapter | undefined;
	readonly hostOptions?: Omit<HarnessHostOptions, "harnesses" | "persistence"> | undefined;
	readonly maxOpenSessions?: number | undefined;
	readonly persistence?: HarnessPersistence | undefined;
	readonly resolveAdapter?:
		| ((input: ResolveModelAdapterInput) => Promise<ResolvedModelAdapter>)
		| undefined;
	readonly toolRegistrations?: readonly TsukaimaToolRegistration[] | undefined;
}

/**
 * Shared structural interface implemented by `TanStackConversationHost`, allowing server
 * services and lifecycle wiring to interact through a stable surface.
 */
export interface ConversationHostLike {
	readonly defaultModelRef: { readonly modelId: string; readonly providerId: string };
	readonly registry: {
		snapshot(): {
			extension(name: string): unknown;
			tools(): readonly { readonly tool: ToolRegistration }[];
		};
	};
	abortConversation(conversationId: string): Promise<void>;
	activeOperationId?(conversationId: string): string | undefined;
	cancelWaitingInput?(id: string, inputId: string): Promise<"cancelled" | "already_started" | "not_found">;
	listWaitingInputs?(id: string): Promise<readonly { readonly delivery: "queue" | "steer"; readonly id: string; readonly text: string }[]>;
	promoteWaitingInput?(id: string, inputId: string): Promise<"promoted" | "already_started" | "not_found">;
	append(input: AppendConversationInput): Promise<AppendConversationResult>;
	close(options?: { readonly recoverable?: boolean | undefined }): Promise<void>;
	compactConversation(
		conversationId: string,
		instructions?: string,
	): Promise<CompactConversationResult>;
	conversationActivity(
		conversationId: string,
	): Promise<{ busy: boolean; pendingSubmissions: number } | undefined>;
	createConversation(): Promise<string>;
	discoverTools(conversationId: string, names: readonly string[]): Promise<void>;
	disposeConversation(conversationId: string): Promise<void>;
	inspectConversationContext(
		conversationId: string,
		options?: InspectConversationContextOptions,
	): Promise<ConversationContextInspection | undefined>;
	installExtensions(next: readonly Extension[]): void;
	listEntries(
		conversationId: string,
		limit?: number,
		throughEntryId?: string,
	): Promise<EntryRecord[]>;
	modelToolNamesNotForSurface(surface: "chat" | "coding" | "goal"): readonly string[];
	rawTools(): readonly RawHostToolInfo[];
	resolveToolsForConversation?(
		conversationId: string,
		options?: ResolveToolsForConversationOptions,
	): Promise<readonly AnyTool[]>;
	readBaselineSummary(conversationId: string): Promise<string | null>;
	resetConversation(conversationId: string, handoff?: string): Promise<void>;
	resolveModelRef(ref: {
		readonly modelId: string;
		readonly providerId?: string;
	}): { readonly modelId: string; readonly providerId: string } | undefined;
	resolveSubmissionAnswer(
		conversationId: string,
		submissionRequestId: string,
	): Promise<SubmissionAnswerResolution>;
	resumeActivityWindow(conversationId: string): Promise<void>;
	resumePendingRuns(): Promise<number>;
	scheduleActivityFlushAfter(conversationId: string, delayMs: number): void;
	seedConversationBaseline(
		targetConversationId: string,
		sourceConversationId: string,
		options?: {
			readonly carryForwardPreviousSummary?: boolean;
			readonly instructions?: string;
		},
	): Promise<SeedConversationBaselineResult>;
	setModel(model: ModelPort): void;
	setModelToolAllowlist(conversationId: string, allowedNames: readonly string[]): Promise<void>;
	submitBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult>;
	updateModelTools(
		conversationId: string,
		options: { readonly remove: readonly string[] },
	): Promise<void>;
	updatePolicy(
		conversationId: string,
		policy: ConversationPolicy,
		agentSettings?: ConversationAgentSettings,
	): Promise<void>;
	updateToolAccess(
		conversationId: string,
		options: { readonly remove: readonly string[] },
	): Promise<void>;
}

export type TsukaimaConversationHost = ConversationHostLike;

export class TanStackConversationHost
	implements TsukaimaConversationHostPort, ConversationHostLike
{
	readonly harnessName: HarnessName = TSUKAIMA_CHAT_HARNESS_NAME;
	readonly surface: HarnessSurface = "chat";
	readonly chatHarness: AnyHarness;
	readonly harnessHost: HarnessHost;
	readonly options: TanStackConversationHostOptions;

	private readonly persistence: HarnessPersistence;
	private readonly metadata: MetadataStore;
	readonly logger: CoreLogger; readonly policy: ConversationPolicy; readonly executionLock: ConversationExecutionLock; readonly steerGraceMs: number;
	readonly toolCatalog: ChatToolCatalog; readonly runProgress: ReturnType<typeof createRunProgressObserver>;
	readonly contextCoordinator: ChatHostContextCoordinator; readonly sessionPlugin: ChatHostSessionPlugin;
	readonly turnDispatcher: ChatHostTurnDispatcher; readonly activityCoordinator: ChatHostActivityCoordinator;

	private modelPort: ModelPort | undefined;
	private baseAdapter: AnyTextAdapter;
	private nextFallbackConversationId = 1;

	private readonly discoveredToolsByThread = new Map<string, Set<string>>();
	private readonly toolAccessCache = new Map<string, ThreadToolAccessState>();
	private readonly sessionCache: ConversationSessionCache;
	private readonly threadEvents = new ThreadEventBus();
	private readonly resolvedAdapterByThread = new Map<string, AnyTextAdapter>();
	private explicitAdapter = false;
	private closed = false;

	constructor(options: TanStackConversationHostOptions = {}) {
		this.options = options;
		this.logger = options.logger ?? createFallbackCoreLogger();
		this.persistence = options.persistence ?? memoryPersistence();
		this.metadata = this.persistence.stores.metadata ?? memoryPersistence().stores.metadata;
		this.policy =
			options.policy === undefined
				? defaultConversationPolicy
				: conversationPolicyFromActivityAggregation(options.policy);
		this.executionLock = options.executionLock ?? defaultConversationExecutionLock;
		this.steerGraceMs = options.steerGraceMs ?? 3_000;
		this.toolCatalog = new ChatToolCatalog(options.resolveToolDescription);
		this.runProgress = createRunProgressObserver({
			activeRun: (conversationId) => this.sessionPlugin.getActiveRun(conversationId),
			options,
		});

		if (options.toolRegistrations !== undefined) {
			assertNoCodingToolsOnChatSurface(options.toolRegistrations);
			this.toolCatalog.setNativeRegistrations(options.toolRegistrations);
		}
		if (options.extensions !== undefined) {
			this.toolCatalog.replaceLegacyExtensions(options.extensions);
		}

		if (options.adapter !== undefined) {
			this.baseAdapter = options.adapter;
			this.modelPort = options.model;
		} else if (options.model !== undefined) {
			this.modelPort = options.model;
			this.baseAdapter = modelPortToTextAdapter(options.model);
		} else if (options.responses !== undefined) {
			this.baseAdapter = createFakeTextAdapter(options.responses);
			this.modelPort = createFakeModel({ responses: options.responses });
		} else {
			this.baseAdapter = createFakeTextAdapter(["ok"]);
			this.modelPort = createFakeModel();
		}

		this.sessionCache = new ConversationSessionCache({
			isActive: (threadId) =>
				this.sessionPlugin.hasActiveRun(threadId) ||
				this.turnDispatcher.hasActiveSubmissions(threadId),
			maxOpenSessions: options.maxOpenSessions,
			onEvict: (threadId) => {
				this.threadEvents.detachSession(threadId);
				this.resolvedAdapterByThread.delete(threadId);
				this.contextCoordinator.clearConversation(threadId);
			},
		});

		this.contextCoordinator = new ChatHostContextCoordinator({
			effectiveModelRefForThread: (conversationId) =>
				this.effectiveModelRefForThread(conversationId),
			getDefaultModelRef: () => this.defaultModelRef,
			getModelPort: () => this.modelPort,
			getSession: (conversationId) => this.sessionCache.get(conversationId),
			hasSession: (conversationId) => this.sessionCache.has(conversationId),
			logger: this.logger,
			metadata: this.metadata,
			openSession: (conversationId) => this.openSession(conversationId),
			options: this.options,
			persistence: this.persistence,
			readPolicyState: (conversationId) => this.readPolicyState(conversationId),
			readToolAccessState: (conversationId, extraDiscovered) =>
				this.readToolAccessState(conversationId, extraDiscovered),
			resetConversation: (conversationId, handoff) =>
				this.resetConversation(conversationId, handoff),
			resolveAdapterForThread: (conversationId) => this.resolveAdapterForThread(conversationId),
			safeReadConversationKind: (conversationId) => this.safeReadConversationKind(conversationId),
			safeThreadSettings: (threadId) => this.safeThreadSettings(threadId),
			toolCatalog: this.toolCatalog,
		});

		this.sessionPlugin = new ChatHostSessionPlugin({
			activeRunSince: (conversationId) => this.turnDispatcher.activeRunSince(conversationId),
			buildSystemPrompts: (threadId, emojiPolicy) =>
				this.contextCoordinator.buildSystemPrompts(threadId, emojiPolicy),
			deleteOperationThread: (operationId) =>
				this.turnDispatcher.deleteOperationThread(operationId),
			effectiveEmojiPolicy: (conversationId, policy) =>
				this.effectiveEmojiPolicy(conversationId, policy),
			executeCompactionInSession: (conversationId, sessionApi, instructions) =>
				this.contextCoordinator.executeCompactionInSession(
					conversationId,
					sessionApi,
					instructions,
				),
			getBaseAdapter: () => this.baseAdapter,
			getOperationThread: (operationId) => this.turnDispatcher.getOperationThread(operationId),
			getResolvedAdapterForThread: (threadId) => this.resolvedAdapterByThread.get(threadId),
			hasSubmissionWaiter: (key) => this.turnDispatcher.hasSubmissionWaiter(key),
			injectTurnContextForRun: (
				threadId,
				operationId,
				providerMessages,
				turnMeta,
				nativeEnvelopeIds,
			) =>
				this.contextCoordinator.injectTurnContextForRun(
					threadId,
					operationId,
					providerMessages,
					turnMeta,
					nativeEnvelopeIds,
				),
			isClosed: () => this.closed,
			metadata: this.metadata,
			nativeEnvelopeIds: (threadId) => this.nativeEnvelopeIds(threadId),
			options: this.options,
			readPolicyState: (conversationId) => this.readPolicyState(conversationId),
			readToolAccessState: (conversationId, extraDiscovered) =>
				this.readToolAccessState(conversationId, extraDiscovered),
			recordDiscoveredTools: (conversationId, names) =>
				this.recordDiscoveredTools(conversationId, names),
			resolveAdapterForThread: (conversationId) => this.resolveAdapterForThread(conversationId),
			runProgress: this.runProgress,
			safeReadConversationKind: (conversationId) => this.safeReadConversationKind(conversationId),
			scanDiscoveredToolsFromMessages: (conversationId, messages) =>
				this.scanDiscoveredToolsFromMessages(conversationId, messages),
			setOperationThread: (operationId, threadId) =>
				this.turnDispatcher.setOperationThread(operationId, threadId),
			settleAdmittedSubmission: (conversationId, submissionRequestId, preserveReplyState, joined) =>
				this.turnDispatcher.settleAdmittedSubmission(
					conversationId,
					submissionRequestId,
					preserveReplyState,
					joined,
				),
			toolCatalog: this.toolCatalog,
			turnControlsForOperation: (threadId, operationId, joinedInputIds, messages) =>
				this.turnDispatcher.turnControlsForOperation(
					threadId,
					operationId,
					joinedInputIds,
					messages,
				),
		});

		this.turnDispatcher = new ChatHostTurnDispatcher({
			deleteRunTurnMetadata: (requestId) => this.sessionPlugin.deleteRunTurnMetadata(requestId),
			effectiveEmojiPolicy: (conversationId, policy) =>
				this.effectiveEmojiPolicy(conversationId, policy),
			envelopesToText: (envelopes) => this.envelopesToText(envelopes),
			envelopesToUserInput: (envelopes, adapter) => this.envelopesToUserInput(envelopes, adapter),
			executionLock: this.executionLock,
			finishActiveRun: (threadId, failure, operationId) =>
				this.sessionPlugin.finishActiveRun(threadId, failure, operationId),
			getActiveRun: (conversationId) => this.sessionPlugin.getActiveRun(conversationId),
			getRunByOperation: (operationId) => this.sessionPlugin.getRunByOperation(operationId),
			invalidateDiscoveredTools: createDiscoveredToolInvalidator(
				this.discoveredToolsByThread,
				this.metadata,
				this.toolAccessCache,
			),
			isClosed: () => this.closed,
			isConversationWorking: (conversationId) => this.isConversationWorking(conversationId),
			logger: this.logger,
			metadata: this.metadata,
			openSession: (conversationId) => this.openSession(conversationId),
			options: this.options,
			readPolicyState: (conversationId) => this.readPolicyState(conversationId),
			resolveAdapterForThread: (conversationId) => this.resolveAdapterForThread(conversationId),
			resolveSubmissionAnswer: (conversationId, submissionRequestId) =>
				this.resolveSubmissionAnswer(conversationId, submissionRequestId),
			runProgress: this.runProgress,
			setRunTurnMetadata: (requestId, control) =>
				this.sessionPlugin.setRunTurnMetadata(requestId, control),
		});

		this.activityCoordinator = new ChatHostActivityCoordinator({
			activeRunSince: (conversationId) => this.turnDispatcher.activeRunSince(conversationId),
			appendNativeEnvelope: (conversationId, envelope, activityId) =>
				this.appendNativeEnvelope(conversationId, envelope, activityId),
			dispatchTurnSubmission: (input) => this.turnDispatcher.dispatchTurnSubmission(input),
			executionLock: this.executionLock,
			getActiveRun: (conversationId) => this.sessionPlugin.getActiveRun(conversationId),
			getSession: (conversationId) => this.sessionCache.get(conversationId),
			isClosed: () => this.closed,
			isConversationWorking: (conversationId) => this.isConversationWorking(conversationId),
			logger: this.logger,
			markNativeJoinContext: (operationId) => this.sessionPlugin.markNativeJoinContext(operationId),
			metadata: this.metadata,
			nativeEnvelopeIds: (threadId) => this.nativeEnvelopeIds(threadId),
			openSession: (conversationId) => this.openSession(conversationId),
			options: this.options,
			policy: this.policy,
			readPolicyState: (conversationId) => this.readPolicyState(conversationId),
			steerGraceMs: this.steerGraceMs,
			turnControlsForOperation: (threadId, operationId, joinedInputIds, messages) =>
				this.turnDispatcher.turnControlsForOperation(
					threadId,
					operationId,
					joinedInputIds,
					messages,
				),
		});

		this.chatHarness = defineHarness({
			adapter: this.baseAdapter,
			agentLoopStrategy: harnessLoopStrategy(this.options.maxChatToolSteps),
			name: TSUKAIMA_CHAT_HARNESS_NAME,
			plugins: () => [this.sessionPlugin.createChatSessionPlugin()],
			systemPrompts: [],
			durability: {
				addRecordsToModelContext: imModelProjection,
				logState: imLogState,
			},
			turn: {
				beforeFinish: (ctx) => this.sessionPlugin.handleBeforeFinish(ctx),
				canJoin: () => true,
				onJoin: async (ctx) => this.activityCoordinator.handleNativeJoin(ctx),
				onModelError: retryTransientErrors({ maxRetries: 2 }),
			},
		});

		this.harnessHost = createHarnessHost({
			...options.hostOptions,
			harnesses: [this.chatHarness],
			persistence: this.persistence,
		});
	}

	get host(): HarnessHost {
		return this.harnessHost;
	}

	/** Compatibility shim for callers/tests inspecting registered extensions & tools. */
	readonly registry = {
		snapshot: () => ({
			extension: (name: string) => {
				if (name === "tsukaima-context" && this.options.contextProvider !== undefined) {
					return { name };
				}
				return this.options.extensions?.find((ext) => ext.name === name);
			},
			tools: () =>
				this.toolCatalog.allEntries().map((entry) => ({
					tool: {
						description: entry.description,
						name: entry.name,
						parameters: entry.parameters,
					} as unknown as ToolRegistration,
				})),
		}),
	};

	get defaultModelRef(): { readonly modelId: string; readonly providerId: string } {
		if (this.modelPort !== undefined) {
			return { modelId: this.modelPort.modelId, providerId: this.modelPort.providerId };
		}
		return {
			modelId: this.baseAdapter.model,
			providerId: this.baseAdapter.provider ?? this.baseAdapter.name,
		};
	}

	setModel(model: ModelPort): void {
		this.explicitAdapter = false;
		this.modelPort = model;
		this.baseAdapter = modelPortToTextAdapter(model);
		this.resolvedAdapterByThread.clear();
	}

	setAdapter(adapter: AnyTextAdapter): void {
		this.explicitAdapter = true;
		this.modelPort = undefined;
		this.baseAdapter = adapter;
		this.resolvedAdapterByThread.clear();
	}

	resolveModelRef(ref: {
		readonly modelId: string;
		readonly providerId?: string;
	}): { readonly modelId: string; readonly providerId: string } | undefined {
		if (this.modelPort !== undefined) {
			const providerId = ref.providerId ?? this.modelPort.providerId;
			const found = this.modelPort.models.getModel(providerId, ref.modelId);
			if (found !== undefined) {
				return { modelId: found.id, providerId: found.provider };
			}
		}
		if (this.modelPort === undefined && this.options.resolveAdapter !== undefined) {
			return {
				modelId: ref.modelId,
				providerId: ref.providerId ?? this.defaultModelRef.providerId,
			};
		}
		return this.options.resolveFallbackModelRef?.(ref);
	}

	async openSession(threadId: string): Promise<HarnessSession> {
		return this.sessionCache.open(
			threadId,
			async () => {
				const session = await this.harnessHost.open(this.chatHarness, { threadId });
				this.threadEvents.attachSession(threadId, (handler) => session.onEvent(handler));
				return session;
			},
			() => this.closed,
		);
	}

	private async appendNativeEnvelope(
		conversationId: string,
		envelope: StoredEnvelope,
		activityId = `${conversationId}:observed:${envelope.id}`,
	): Promise<"duplicate" | "observed"> {
		const session = await this.openSession(conversationId);
		const state = (await session.logState()) as ImLogState | undefined;
		const inputId = `im:${conversationId}:${envelope.id}`;
		if (state?.messages?.some((message) => message.id === inputId) === true) return "duplicate";
		const resolved = await this.resolveAdapterForThread(conversationId);
		const content =
			(await this.envelopesToUserInput([envelope], resolved.adapter)) ??
			this.envelopesToText([envelope]);
		const receipt = await session.appendRecords({
			inputId,
			records: [
				imEnvelopeRecord({
					content,
					id: inputId,
					metadata: { tsukaima: { activityId, envelopeId: envelope.id } },
					role: "user",
				}),
			],
		});
		return receipt.status === "accepted" ? "observed" : "duplicate";
	}

	subscribeEvents(threadId: string, listener: (event: SessionEvent) => void): () => void {
		const unsubscribe = this.threadEvents.subscribe(threadId, listener);
		const releasePin = this.sessionCache.addSubscriber(threadId);
		void this.openSession(threadId).catch(() => undefined);
		return () => {
			unsubscribe();
			releasePin();
		};
	}

	getActiveRunSnapshot(conversationId: string): LiveRunSnapshot | undefined {
		const run = this.sessionPlugin.getActiveRun(conversationId);
		return run === undefined ? undefined : liveRunSnapshot(conversationId, run);
	}
	activeOperationId(conversationId: string): string | undefined { return this.sessionPlugin.getActiveRun(conversationId)?.operationId; }
	listWaitingInputs(id: string) { return this.turnDispatcher.listWaitingInputs(id); }
	cancelWaitingInput(id: string, inputId: string) { return this.turnDispatcher.cancelWaitingInput(id, inputId); }
	promoteWaitingInput(id: string, inputId: string) { return this.turnDispatcher.promoteWaitingInput(id, inputId); }

	listActiveRunSnapshots(): LiveRunSnapshot[] {
		return this.sessionPlugin
			.listActiveRuns()
			.map(([conversationId, run]) => liveRunSnapshot(conversationId, run));
	}

	async waitForAnswer(
		conversationId: string,
		submissionId: string,
	): Promise<ConversationAnswer | undefined> {
		return this.turnDispatcher.waitForAnswer(conversationId, submissionId);
	}

	async createConversation(): Promise<string> {
		const id = await this.allocateConversationId();
		await this.metadata.set(NS_META, `exists:${id}`, true);
		await this.openSession(id);
		return id;
	}

	private async allocateConversationId(): Promise<string> {
		const getVersioned = this.metadata.getVersioned?.bind(this.metadata);
		const setIf = this.metadata.setIf?.bind(this.metadata);
		if (getVersioned !== undefined && setIf !== undefined) {
			for (let attempt = 0; attempt < 16; attempt += 1) {
				const current = await getVersioned(NS_META, "next-conversation-id");
				const nextNum =
					typeof current?.value === "number" && Number.isSafeInteger(current.value)
						? current.value
						: 1;
				const write = await setIf(
					NS_META,
					"next-conversation-id",
					nextNum + 1,
					current?.revision ?? null,
				);
				if (write.ok) return String(nextNum);
			}
		}
		const stored = await this.metadata.get(NS_META, "next-conversation-id");
		const candidate =
			typeof stored === "number" && Number.isSafeInteger(stored)
				? stored
				: this.nextFallbackConversationId;
		this.nextFallbackConversationId = candidate + 1;
		await this.metadata.set(NS_META, "next-conversation-id", candidate + 1);
		return String(candidate);
	}

	async appendInbound(input: AppendConversationInput): Promise<AppendConversationResult> {
		return this.append(input);
	}

	async append(input: AppendConversationInput): Promise<AppendConversationResult> {
		return this.activityCoordinator.append(input);
	}

	async flushActivityWindow(conversationId: string): Promise<ActivityWindowEvent | undefined> {
		return this.activityCoordinator.flushActivityWindow(conversationId);
	}

	scheduleActivityFlushAfter(conversationId: string, delayMs: number): void {
		this.activityCoordinator.scheduleActivityFlushAfter(conversationId, delayMs);
	}

	async runBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult> {
		return this.submitBackgroundTurn(input);
	}

	async submitBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult> {
		return this.turnDispatcher.submitBackgroundTurn(input);
	}

	async listEntries(
		conversationId: string,
		limit = 500,
		throughEntryId?: string,
	): Promise<EntryRecord[]> {
		const session = await this.openSession(conversationId).catch(() => undefined);
		const messages = session === undefined ? [] : await session.transcript().catch(() => []);
		const windowState = (await this.metadata.get(
			NS_WINDOW,
			conversationId,
		)) as ActivityWindowState | null;
		const windowEntry: EntryRecord | undefined =
			windowState !== null && windowState.envelopes.length > 0
				? ({
						data: { envelopes: windowState.envelopes },
						id: messages.length + 1,
						kind: durableDocumentKinds.activityWindow,
					} as unknown as EntryRecord)
				: undefined;

		if (messages.length > 0 || windowEntry !== undefined) {
			const maxId = throughEntryId === undefined ? undefined : Number(throughEntryId);
			const mapped = messages.map((message, index) => {
				const text = modelMessageText(message);
				const modelRole =
					message.role === "assistant"
						? "assistant"
						: message.role === "tool"
							? "toolResult"
							: "user";
				return {
					id: index + 1,
					kind:
						message.role === "assistant"
							? "pi.assistant"
							: message.role === "tool"
								? "pi.toolResult"
								: "pi.user",
					model: [{ content: text, role: modelRole }],
				} as unknown as EntryRecord;
			});
			if (windowEntry !== undefined) mapped.push(windowEntry);
			const bounded =
				maxId !== undefined && Number.isSafeInteger(maxId)
					? mapped.filter((entry) => Number(entry.id) <= maxId)
					: mapped;
			return bounded.slice(-Math.min(Math.max(limit, 1), 1_000));
		}

		return [];
	}

	async resolveSubmissionAnswer(
		conversationId: string,
		submissionRequestId: string,
	): Promise<SubmissionAnswerResolution> {
		const stored = (await this.metadata.get(
			NS_SUBMISSION,
			`${conversationId}\0${submissionRequestId}`,
		)) as StoredSubmissionState | null;
		if (stored !== null) {
			if (stored.status === "queued" || stored.status === "placed") {
				return { status: "pending" };
			}
			if (stored.status === "unanswered") {
				return { reason: stored.reason ?? "unanswered", status: "unanswered" };
			}
			if (stored.status === "answered" && stored.text !== undefined) {
				return {
					entryId: stored.entryId ?? submissionRequestId,
					status: "answered",
					text: stored.text,
					...(stored.truncated === true ? { truncated: true } : {}),
				};
			}
		}

		return { status: "missing" };
	}

	async compactConversation(
		conversationId: string,
		instructions?: string,
	): Promise<CompactConversationResult> {
		const session = await this.openSession(conversationId);
		const result = (await session.runCommand({
			input: instructions === undefined ? {} : { instructions },
			name: COMPACT_COMMAND_NAME,
		})) as CompactConversationResult | undefined;
		return (
			result ?? {
				compacted: false,
				entryId: null,
				submissionId: null,
			}
		);
	}

	async resetConversation(conversationId: string, handoff?: string): Promise<void> {
		const session = await this.openSession(conversationId);
		const trimmed = handoff?.trim();
		const hasHandoff = trimmed !== undefined && trimmed.length > 0;
		await session.reset(hasHandoff ? { note: trimmed } : undefined);
		await session.whenIdle();
		await this.metadata.set(NS_META, `exists:${conversationId}`, true);
		if (hasHandoff) {
			const summary = extractCompactionSummaryFromText(trimmed) ?? trimmed;
			await this.metadata.set(NS_META, `baseline:${conversationId}`, summary);
		} else {
			await this.metadata.set(NS_META, `baseline:${conversationId}`, null);
		}
		await this.metadata
			.set(NS_META, `context-stats:${conversationId}`, null)
			.catch(() => undefined);
	}

	async seedBaseline(
		conversationId: string,
		summary: string,
	): Promise<SeedConversationBaselineResult> {
		return this.contextCoordinator.seedBaseline(conversationId, summary);
	}

	async seedConversationBaseline(
		targetConversationId: string,
		sourceConversationId: string,
		options?: {
			readonly carryForwardPreviousSummary?: boolean;
			readonly instructions?: string;
		},
	): Promise<SeedConversationBaselineResult> {
		return this.contextCoordinator.seedConversationBaseline(
			targetConversationId,
			sourceConversationId,
			options,
		);
	}

	async readBaselineSummary(conversationId: string): Promise<string | null> {
		return this.contextCoordinator.readBaselineSummary(conversationId);
	}

	async interruptConversation(conversationId: string, _reason?: string): Promise<boolean> {
		const working = await this.isConversationWorking(conversationId);
		await this.abortConversation(conversationId);
		return working;
	}

	async abortConversation(conversationId: string): Promise<void> {
		this.runProgress.stop(conversationId);
		this.activityCoordinator.clearActivityTimer(conversationId);
		const window = (await this.metadata.get(
			NS_WINDOW,
			conversationId,
		)) as ActivityWindowState | null;
		if (window !== null && window.status === "collecting") {
			await this.metadata.set(NS_WINDOW, conversationId, {
				...window,
				closedAtMs: Date.now(),
				status: "closed",
			} satisfies ActivityWindowState);
		}
		const session = await this.openSession(conversationId).catch(() => undefined);
		if (session !== undefined) {
			await session.cancel().catch(() => undefined);
			await session.whenIdle({ signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
		}
		this.sessionPlugin.finishActiveRun(conversationId);
	}

	async disposeConversation(conversationId: string): Promise<void> {
		this.activityCoordinator.disposeConversation(conversationId);
		this.turnDispatcher.disposeConversation(conversationId);
		this.discoveredToolsByThread.delete(conversationId);
		this.contextCoordinator.clearConversation(conversationId);
		await this.abortConversation(conversationId).catch(() => undefined);
		const session = this.sessionCache.delete(conversationId);
		if (session !== undefined) await session.close().catch(() => undefined);
	}

	async inspectContext(
		conversationId: string,
		options?: InspectConversationContextOptions,
	): Promise<ConversationContextInspection> {
		return this.contextCoordinator.inspectContext(conversationId, options);
	}

	async inspectConversationContext(
		conversationId: string,
		options?: InspectConversationContextOptions,
	): Promise<ConversationContextInspection | undefined> {
		return this.contextCoordinator.inspectConversationContext(conversationId, options);
	}

	async conversationActivity(
		conversationId: string,
	): Promise<{ busy: boolean; pendingSubmissions: number } | undefined> {
		if (
			this.sessionPlugin.hasActiveRun(conversationId) ||
			this.turnDispatcher.hasActiveSubmissions(conversationId)
		) {
			const session = this.sessionCache.get(conversationId);
			const queued = session?.snapshot().queuedTurns ?? 0;
			return { busy: true, pendingSubmissions: queued };
		}
		const session = this.sessionCache.get(conversationId);
		if (session !== undefined) {
			const snap = session.snapshot();
			return {
				busy: snap.status === "running" || snap.queuedTurns > 0,
				pendingSubmissions: snap.queuedTurns,
			};
		}
		return { busy: false, pendingSubmissions: 0 };
	}

	async resumeActivityWindow(conversationId: string): Promise<void> {
		return this.activityCoordinator.resumeActivityWindow(conversationId);
	}

	async resumePending(): Promise<readonly string[]> {
		if (this.closed) return [];
		const resumed = await this.harnessHost.resumePending({
			close: "never",
			harnesses: [this.chatHarness],
		});
		const threadIds = resumed.map((item) => item.threadId);
		for (const threadId of threadIds) {
			const session = await this.openSession(threadId).catch(() => undefined);
			if (session !== undefined) {
				await session.whenIdle().catch(() => undefined);
			}
		}
		return threadIds;
	}

	async resumePendingRuns(): Promise<number> {
		if (this.closed) return 0;
		const resumed = await this.harnessHost.resumePending({
			close: "never",
			harnesses: [this.chatHarness],
		});
		return resumed.length;
	}

	async setConversationPolicy(conversationId: string, policy: ConversationPolicy): Promise<void> {
		await this.updatePolicy(conversationId, policy);
	}

	async updatePolicy(
		conversationId: string,
		policy: ConversationPolicy,
		agentSettings?: ConversationAgentSettings,
	): Promise<void> {
		const parsed = conversationPolicySchema.parse(policy);
		await withConversationLock(
			conversationId,
			async () => {
				const previous = (await this.metadata.get(
					NS_POLICY,
					conversationId,
				)) as StoredThreadPolicyState | null;
				const nextModel =
					agentSettings?.model === undefined
						? previous?.model
						: agentSettings.model === null
							? null
							: (this.resolveModelRef(agentSettings.model) ?? null);
				const nextThinking =
					agentSettings?.thinkingLevel === undefined
						? previous?.thinkingLevel
						: agentSettings.thinkingLevel;
				await this.metadata.set(NS_POLICY, conversationId, {
					...(nextModel === undefined ? {} : { model: nextModel }),
					policy: parsed,
					...(nextThinking === undefined ? {} : { thinkingLevel: nextThinking }),
				} satisfies StoredThreadPolicyState);
				await this.metadata.set(NS_META, `exists:${conversationId}`, true);
			},
			this.executionLock,
		);
	}

	async updateModelTools(
		conversationId: string,
		options: { readonly remove: readonly string[] },
	): Promise<void> {
		await this.updateToolAccess(conversationId, options);
	}

	async updateToolAccess(
		conversationId: string,
		options: { readonly remove: readonly string[] },
	): Promise<void> {
		await this.mutateToolAccess(conversationId, (existing) => ({
			...(existing?.allowlist === undefined ? {} : { allowlist: existing.allowlist }),
			...(existing?.discovered === undefined ? {} : { discovered: existing.discovered }),
			removed: [...options.remove],
		}));
	}

	modelToolNamesNotForSurface(surface: "chat" | "coding" | "goal"): readonly string[] {
		return this.toolCatalog.modelToolNamesNotForSurface(surface);
	}

	async setModelToolAllowlist(
		conversationId: string,
		allowedNames: readonly string[],
	): Promise<void> {
		await this.mutateToolAccess(conversationId, (existing) => ({
			allowlist: [...allowedNames],
			...(existing?.discovered === undefined ? {} : { discovered: existing.discovered }),
		}));
	}

	installExtensions(next: readonly Extension[]): void {
		this.toolCatalog.replaceLegacyExtensions(next);
	}

	rawTools(): readonly RawHostToolInfo[] {
		return this.toolCatalog.rawTools();
	}

	async discoverTools(conversationId: string, names: readonly string[]): Promise<void> {
		if (names.length > 0) await this.recordDiscoveredTools(conversationId, names);
	}
	async resolveToolsForConversation(
		conversationId: string,
		options?: ResolveToolsForConversationOptions,
	): Promise<readonly AnyTool[]> {
		const [access, kind] = await Promise.all([
			this.readToolAccessState(conversationId),
			this.safeReadConversationKind(conversationId),
		]);
		const surface =
			options?.surface ?? (kind === "workspace" ? "workspace" : kind === "goal" ? "goal" : "chat");
		return this.toolCatalog.buildChatToolsForThread({
			access,
			onDiscovered: (names) => this.recordDiscoveredTools(conversationId, names),
			onEphemeralToolImages: options?.onEphemeralToolImages,
			surface,
			threadId: conversationId,
		});
	}

	async shutdown(options?: { readonly recoverable?: boolean | undefined }): Promise<void> {
		await this.close(options);
	}

	async close(options?: { readonly recoverable?: boolean | undefined }): Promise<void> {
		this.closed = true;
		this.runProgress.stop();
		await this.activityCoordinator.close();
		await this.harnessHost.close({ recoverable: options?.recoverable === true });
		await this.turnDispatcher.waitForPendingSubmissions();
		await waitForPendingTransactions();
		this.threadEvents.clear();
		this.sessionCache.clear();
	}

	private async readPolicyState(conversationId: string): Promise<StoredThreadPolicyState> {
		const raw = (await this.metadata.get(
			NS_POLICY,
			conversationId,
		)) as StoredThreadPolicyState | null;
		if (raw !== null) {
			const parsed = conversationPolicySchema.safeParse(raw.policy);
			if (parsed.success) {
				return {
					...(raw.model === undefined ? {} : { model: raw.model }),
					policy: parsed.data,
					...(raw.thinkingLevel === undefined ? {} : { thinkingLevel: raw.thinkingLevel }),
				};
			}
		}
		return { policy: this.policy };
	}

	private async mutateToolAccess(
		conversationId: string,
		build: (existing: ThreadToolAccessState | null) => ThreadToolAccessState,
	): Promise<void> {
		await withConversationLock(
			conversationId,
			async () => {
				const next = build(await this.readStoredToolAccess(conversationId));
				this.toolAccessCache.set(conversationId, next);
				await this.metadata.set(NS_TOOLS, conversationId, next);
			},
			this.executionLock,
		);
	}

	private async readStoredToolAccess(id: string): Promise<ThreadToolAccessState | null> {
		try {
			const stored = (await this.metadata.get(NS_TOOLS, id)) as ThreadToolAccessState | null;
			if (stored !== null) {
				this.toolAccessCache.set(id, stored);
				return stored;
			}
		} catch {}
		return this.toolAccessCache.get(id) ?? null;
	}

	private async readToolAccessState(
		conversationId: string,
		extraDiscovered: readonly string[] = [],
	): Promise<ThreadToolAccessState> {
		const stored = await this.readStoredToolAccess(conversationId);
		const memDiscovered = this.discoveredToolsByThread.get(conversationId);
		const discovered = new Set<string>([
			...(stored?.discovered ?? []),
			...(memDiscovered ?? []),
			...extraDiscovered,
		]);
		return {
			...(stored?.allowlist === undefined ? {} : { allowlist: stored.allowlist }),
			...(discovered.size === 0 ? {} : { discovered: [...discovered] }),
			...(stored?.removed === undefined ? {} : { removed: stored.removed }),
		};
	}

	private async recordDiscoveredTools(
		conversationId: string,
		names: readonly string[],
	): Promise<void> {
		const mem = this.discoveredToolsByThread.get(conversationId) ?? new Set<string>();
		this.discoveredToolsByThread.set(conversationId, mem);
		for (const name of names) mem.add(name);
		await this.mutateToolAccess(conversationId, (existing) => ({
			...(existing?.allowlist === undefined ? {} : { allowlist: existing.allowlist }),
			discovered: [...new Set([...(existing?.discovered ?? []), ...mem])],
			...(existing?.removed === undefined ? {} : { removed: existing.removed }),
		}));
	}

	private scanDiscoveredToolsFromMessages(
		conversationId: string,
		messages: readonly ModelMessage[],
	): string[] {
		const discovered = extractDiscoveredToolsFromMessages(messages);
		if (discovered.length > 0) {
			const mem = this.discoveredToolsByThread.get(conversationId) ?? new Set<string>();
			this.discoveredToolsByThread.set(conversationId, mem);
			for (const name of discovered) mem.add(name);
		}
		return discovered;
	}

	private async safeReadConversationKind(conversationId: string): Promise<string | undefined> {
		try {
			return await this.options.readConversationKind?.(conversationId);
		} catch {
			return undefined;
		}
	}

	private async effectiveEmojiPolicy(
		conversationId: string,
		policy?: ConversationPolicy,
	): Promise<OutboundEmojiPolicy> {
		const effective = policy ?? (await this.readPolicyState(conversationId)).policy;
		const kind = await this.safeReadConversationKind(conversationId);
		return resolveOutboundEmojiPolicy(kind ?? "", effective.pacing.emojiPolicy);
	}

	private async safeThreadSettings(threadId: string) {
		try {
			const session = this.sessionCache.get(threadId);
			return await session?.threadSettings();
		} catch {
			return undefined;
		}
	}

	private async effectiveModelRefForThread(
		conversationId: string,
	): Promise<{ readonly modelId: string; readonly providerId: string }> {
		const policyState = await this.readPolicyState(conversationId);
		if (policyState.model !== undefined && policyState.model !== null) {
			const resolved = this.resolveModelRef(policyState.model);
			if (resolved !== undefined) return resolved;
		}
		return this.defaultModelRef;
	}

	private async resolveAdapterForThread(conversationId: string): Promise<{
		readonly adapter: AnyTextAdapter;
		readonly modelRef: { readonly modelId: string; readonly providerId: string };
	}> {
		const policyState = await this.readPolicyState(conversationId);
		const modelRef = await this.effectiveModelRefForThread(conversationId);
		if (this.explicitAdapter) {
			this.resolvedAdapterByThread.set(conversationId, this.baseAdapter);
			return { adapter: this.baseAdapter, modelRef };
		}
		if (this.options.resolveAdapter !== undefined) {
			const resolved = await this.options.resolveAdapter({
				modelId: modelRef.modelId,
				providerId: modelRef.providerId,
				...(policyState.thinkingLevel === undefined || policyState.thinkingLevel === null
					? {}
					: { thinking: policyState.thinkingLevel }),
			});
			this.resolvedAdapterByThread.set(conversationId, resolved.adapter);
			return { adapter: resolved.adapter, modelRef };
		}
		if (this.modelPort !== undefined) {
			const thinkingOpt =
				policyState.thinkingLevel === undefined || policyState.thinkingLevel === null
					? undefined
					: { thinking: policyState.thinkingLevel };
			const adapter = modelPortToTextAdapter(this.modelPort, modelRef, thinkingOpt);
			this.resolvedAdapterByThread.set(conversationId, adapter);
			return { adapter, modelRef };
		}
		this.resolvedAdapterByThread.set(conversationId, this.baseAdapter);
		return { adapter: this.baseAdapter, modelRef };
	}

	private async nativeEnvelopeIds(threadId: string): Promise<readonly string[]> {
		const session = await this.openSession(threadId);
		const state = (await session.logState()) as ImLogState | undefined;
		return (state?.messages ?? []).flatMap((message) => {
			const value = message.metadata?.tsukaima;
			if (typeof value !== "object" || value === null || !("envelopeId" in value)) return [];
			const envelopeId = (value as { readonly envelopeId?: unknown }).envelopeId;
			return typeof envelopeId === "string" ? [envelopeId] : [];
		});
	}

	private async isConversationWorking(conversationId: string): Promise<boolean> {
		if (
			this.sessionPlugin.hasActiveRun(conversationId) ||
			this.turnDispatcher.hasActiveSubmissions(conversationId)
		) {
			return true;
		}
		const session = this.sessionCache.get(conversationId);
		if (session === undefined) return false;
		return session.snapshot().status === "running";
	}

	private get turnFormat(): TurnFormatOptions {
		return this.options.timeZone === undefined ? {} : { timeZone: this.options.timeZone };
	}

	private envelopesToText(envelopes: readonly StoredEnvelope[]): string {
		return formatStoredEnvelopesToText(envelopes, this.turnFormat);
	}

	private async envelopesToUserInput(
		envelopes: readonly StoredEnvelope[],
		adapter: AnyTextAdapter,
	): Promise<UserInput> {
		return formatStoredEnvelopesToUserInput(
			envelopes,
			adapter,
			this.turnFormat,
			this.options.resolveImage,
		);
	}
}
