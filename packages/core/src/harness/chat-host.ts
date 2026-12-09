import { randomUUID } from "node:crypto";
import {
	type EntryRecord,
	type Extension,
	type ModelThinkingLevel,
	type ToolRegistration,
} from "../model-types.ts";
import {
	type ConversationPolicy,
	type HarnessName,
	type HarnessSurface,
	type MessageEnvelope,
	type OutboundEmojiPolicy,
	conversationPolicyFromActivityAggregation,
	conversationPolicySchema,
	defaultConversationPolicy,
	durableDocumentKinds,
	messagePartModelText,
	messagePartSchema,
	messagePartText,
	messagePartsText,
} from "@tsukaima/contracts";
import { conversationSummarizer } from "@tanstack/ai-compaction";
import {
	type AnyTextAdapter,
	type ChatMiddleware,
	type ContentPart,
	EventType,
	type ModelMessage,
	type ReasoningRequest,
	type StreamChunk,
	type TextPart,
} from "@tanstack/ai";
import {
	type AnyHarness,
	type FinishContext,
	type HarnessHost,
	type HarnessHostOptions,
	type HarnessPersistence,
	type HarnessSession,
	type JoinContext,
	type SessionEvent,
	type TurnAdditions,
	type UserInput,
	createHarnessHost,
	defineHarness,
	definePlugin,
	retryTransientErrors,
} from "@tanstack/ai-harness";
import { type MetadataStore, memoryPersistence } from "@tanstack/ai-persistence";
import type { BusyArbitrationResult } from "../busy-arbiter.ts";
import {
	LENGTH_CONTINUATION_PROMPT,
	PERSONA_SECTION_KEY,
	POLICY_SECTION_KEY,
	SYSTEM_SECTION_KEY,
	TURN_CONTEXT_TAG,
	TURN_CONTEXT_SECTION_PREFIX,
	TURN_MEMORIES_KEY,
	type ContextPromptProvider,
	type TurnContextInput,
	type TurnContextSnapshot,
	type TurnTrigger,
	fallbackBaselineSummary,
	formatCompactionSummary,
	renderTurnContextBlock,
} from "../context.ts";
import {
	type ActivityWindowEvent,
	type AdmittedTurn,
	type AppendConversationInput,
	type AppendConversationResult,
	type BackgroundTurnInput,
	type BackgroundTurnOrigin,
	type BackgroundTurnResult,
	type CompactConversationResult,
	type ConversationAgentSettings,
	type ConversationAnswer,
	type ConversationContextInspection,
	type DurableConversationHostOptions,
	type InspectConversationContextOptions,
	type LiveRunSnapshot,
	type RawHostToolInfo,
	type SeedConversationBaselineResult,
	type SubmissionAnswerResolution,
	activityIdFromSubmissionRequestId,
	activitySubmissionRequestId,
} from "./chat-host-types.ts";
import { resolveOutboundEmojiPolicy, sanitizeOutboundEmojiText } from "../emoji-guard.ts";
import {
	ConversationExecutionLock,
	defaultConversationExecutionLock,
	withConversationLock,
} from "../execution-lock.ts";
import {
	REPETITION_REWRITE_PROMPT,
	RHYTHM_REWRITE_PROMPT,
	sanitizeOutboundMetaLeaks,
} from "../humanize.ts";
import { shouldCloseActivityWindow } from "../index.ts";
import { shouldInterject } from "../interject.ts";
import { type CoreLogger, createFallbackCoreLogger } from "../logger.ts";
import { type ModelPort, createFakeModel } from "../model.ts";
import { busyDisposition, directFlushDecision } from "../output-pacing.ts";
import {
	type ChatRunKind,
	isSilentBackgroundTool,
	isSubstantiveNarration,
	samplingOverrides,
} from "../run-hooks.ts";
import { flushStreamLines } from "../stream-lines.ts";
import { extractLurkMarker } from "../trigger.ts";
import {
	type RenderableEnvelope,
	type TurnFormatOptions,
	applyMentionLabels,
	envelopeHeader,
	formatEnvelopeLine,
} from "../turn-format.ts";
import { TSUKAIMA_CHAT_HARNESS_NAME, assertNoCodingToolsOnChatSurface } from "./index.ts";
import {
	imEnvelopeRecord,
	imLogState,
	imModelProjection,
	imTurnRecord,
	type ImLogState,
} from "./im-records.ts";
import { waitForPendingTransactions } from "../persistence/transaction.ts";
import { createFakeTextAdapter, modelPortToTextAdapter } from "./model-port-adapter.ts";
import { ChatToolCatalog, type ThreadToolAccessState } from "./tool-bridge.ts";
import type {
	ResolveModelAdapterInput,
	ResolvedModelAdapter,
	TsukaimaConversationHostPort,
	TsukaimaToolRegistration,
} from "./types.ts";

/**
 * Pinned in harness `systemPrompts` on every turn so compaction can never summarize away the
 * Unicode emoji prohibition rule.
 */
const PINNED_UNICODE_EMOJI_RULE =
	"Never output Unicode emoji characters (such as smiley faces, pictographs, hand gestures, or flag emoji) in chat text. Use an image sticker tool if one is available instead; never type Unicode emoji characters.";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const MIN_COMPACTION_RESERVE_TOKENS = 2_048;
const COMPACTION_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
const COMPACT_COMMAND_NAME = "tsukaima:compact";

const NS_WINDOW = "tsukaima:chat:window";
const NS_RECEIPT = "tsukaima:chat:receipt";
const NS_POLICY = "tsukaima:chat:policy";
const NS_SUBMISSION = "tsukaima:chat:submission";
const NS_TOOLS = "tsukaima:chat:tools";
const NS_META = "tsukaima:chat:meta";

interface TurnControl {
	readonly activityId: string;
	readonly conversationId: string;
	readonly inputs: readonly TurnContextInput[];
	readonly kind: ChatRunKind;
	readonly runningRequest: string;
	readonly triggers: readonly TurnTrigger[];
}

type StoredEnvelope = Record<string, unknown> & {
	readonly id: string;
	readonly source: {
		readonly messageId?: string | number | undefined;
		readonly receivedAtMs?: number | undefined;
		readonly timestampMs: number;
	};
	attachedContext?: string;
	sender?: {
		readonly displayName?: string;
		readonly id?: string;
		readonly platformId?: string;
	};
	triggerContext?: string;
	turnContext?: {
		classification?: "direct" | "soft" | "ambient";
		cue?: string;
		promptHooks?: string;
	};
};

interface ActivityWindowState {
	closedAtMs: number | null;
	envelopes: StoredEnvelope[];
	openedAtMs: number;
	status: "collecting" | "submitted" | "closed";
}

interface MessageReceiptState {
	readonly acceptedAtMs: number;
	readonly activityId: string;
	readonly messageId: string;
}

interface StoredThreadPolicyState {
	readonly model?: { readonly modelId: string; readonly providerId: string } | null | undefined;
	readonly policy: ConversationPolicy;
	readonly thinkingLevel?: ModelThinkingLevel | null | undefined;
}

interface StoredSubmissionState {
	readonly activityId: string;
	readonly entryId?: string | undefined;
	readonly kind: "background" | "chat";
	readonly reason?: string | undefined;
	readonly status: "answered" | "placed" | "queued" | "unanswered";
	readonly text?: string | undefined;
	readonly truncated?: boolean | undefined;
}

interface RunTrackState {
	attempt: number;
	currentCallText: string;
	currentCallToolNames: string[];
	draftTools: Map<string, { argumentsText: string; callId: string; toolName: string }>;
	failure: string | undefined;
	generationIndex: number;
	generationStartedAtMs: number | undefined;
	kind: ChatRunKind;
	lastFinishReason: string | null;
	lengthContinuations: number;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	narrationRound: number;
	operationId: string;
	partialText: string;
	partialThinking: string;
	rewriteContinuations: number;
	runningRequest: string;
	settled: boolean;
	startedAtMs: number;
	streamFlushAfterLineByGen: Map<number, number>;
	streamFlushQueue: Promise<void>;
	submissionRequestId: string | undefined;
	tools: Map<
		string,
		{
			argumentsText: string | undefined;
			callId: string;
			output: string | undefined;
			status: "done" | "pending" | "running";
			toolName: string;
		}
	>;
	turns: number;
}

export interface TanStackConversationHostOptions extends DurableConversationHostOptions {
	readonly adapter?: AnyTextAdapter | undefined;
	readonly hostOptions?: Omit<HarnessHostOptions, "harnesses" | "persistence"> | undefined;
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
	modelToolNamesNotForSurface(surface: "chat" | "coding"): readonly string[];
	rawTools(): readonly RawHostToolInfo[];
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

function senderExternalId(envelope: StoredEnvelope | undefined): string | undefined {
	const sender = envelope?.sender;
	if (typeof sender !== "object" || sender === null) return undefined;
	const platformId =
		"platformId" in sender && typeof sender.platformId === "string" ? sender.platformId : undefined;
	if (platformId !== undefined && platformId.trim().length > 0) return platformId;
	const id = "id" in sender && typeof sender.id === "string" ? sender.id : undefined;
	return id !== undefined && id.trim().length > 0 ? id : undefined;
}

function triggerSenderExternalId(envelopes: readonly StoredEnvelope[]): string | undefined {
	let trigger: string | undefined;
	for (const envelope of envelopes) {
		const sender = senderExternalId(envelope);
		if (sender === undefined) return undefined;
		if (trigger === undefined) {
			trigger = sender;
			continue;
		}
		if (sender !== trigger) return undefined;
	}
	return trigger;
}

const envelopeObservedAtMs = (envelope: StoredEnvelope | undefined): number | undefined =>
	envelope?.source.receivedAtMs ?? envelope?.source.timestampMs;

function estimateTextTokens(text: string): number {
	return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

function modelMessageText(message: ModelMessage): string {
	if (message.content === null) return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part): part is TextPart => part.type === "text")
		.map((part) => part.content)
		.join("\n");
}

function estimateModelMessageTokens(message: ModelMessage): number {
	const text = modelMessageText(message);
	const calls = (message.toolCalls ?? [])
		.map((call) => `${call.function.name}${call.function.arguments}`)
		.join("");
	return estimateTextTokens(text) + estimateTextTokens(calls) + 4;
}

function isResetMarker(message: ModelMessage): boolean {
	const meta = message.metadata as Record<string, unknown> | undefined;
	const harness = meta?.harness;
	return typeof harness === "object" && harness !== null && "reset" in harness;
}

function activeModelMessages(messages: readonly ModelMessage[]): ModelMessage[] {
	const lastReset = messages.findLastIndex((msg) => isResetMarker(msg));
	if (lastReset < 0) return [...messages];
	const marker = messages[lastReset];
	const note = marker === undefined ? "" : modelMessageText(marker).trim();
	return note.length > 0 ? messages.slice(lastReset) : messages.slice(lastReset + 1);
}

function extractCompactionSummaryFromText(text: string): string | undefined {
	if (!text.startsWith(COMPACTION_SUMMARY_PREFIX)) return undefined;
	const end = text.lastIndexOf(COMPACTION_SUMMARY_SUFFIX);
	if (end < COMPACTION_SUMMARY_PREFIX.length) return undefined;
	const inner = text.slice(COMPACTION_SUMMARY_PREFIX.length, end).trim();
	return inner.length === 0 ? undefined : inner;
}

function extractCompactionSummaryFromMessage(message: ModelMessage): string | undefined {
	if (message.role !== "user") return undefined;
	return extractCompactionSummaryFromText(modelMessageText(message));
}

function previousSummaryFromModelMessages(messages: readonly ModelMessage[]): string | undefined {
	const active = activeModelMessages(messages);
	for (const message of active) {
		const summary = extractCompactionSummaryFromMessage(message);
		if (summary !== undefined) return summary;
		if (message.role === "user" || message.role === "assistant") return undefined;
	}
	return undefined;
}

function chatTranscriptFromModelMessages(messages: readonly ModelMessage[]): string {
	const active = activeModelMessages(messages);
	const lines: string[] = [];
	let headConsumed = false;
	for (const message of active) {
		if (!headConsumed && extractCompactionSummaryFromMessage(message) !== undefined) {
			headConsumed = true;
			continue;
		}
		if (message.role === "user") {
			const text = modelMessageText(message).trim();
			if (text.length > 0 && text !== LENGTH_CONTINUATION_PROMPT) {
				lines.push(text.slice(0, 2_000));
			}
		} else if (message.role === "assistant") {
			const text = modelMessageText(message).trim();
			if (text.length > 0) lines.push(`(you): ${text.slice(0, 2_000)}`);
			const toolNames = (message.toolCalls ?? []).map((call) => call.function.name);
			if (toolNames.length > 0) lines.push(`(you used: ${toolNames.join(", ")})`);
		} else if (message.role === "tool") {
			const text = modelMessageText(message).trim();
			if (text.length > 0) {
				lines.push(`(result of ${message.name ?? "tool"}): ${text.slice(0, 600)}`);
			}
		}
	}
	return lines.join("\n");
}

function toReasoningRequest(
	level: ModelThinkingLevel | null | undefined,
): ReasoningRequest | undefined {
	if (level === undefined || level === null) return undefined;
	return { level, summary: true };
}

function emptyLiveRunSnapshot(conversationId: string, startedAtMs: number): LiveRunSnapshot {
	return {
		attempt: undefined,
		conversationId,
		draftTools: [],
		failure: undefined,
		generationStartedAtMs: undefined,
		model: undefined,
		partialText: undefined,
		partialThinking: undefined,
		retry: undefined,
		settled: true,
		startedAtMs,
		tools: [],
		turns: 0,
	};
}

function argumentsTextOf(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	let text: string;
	try {
		text = typeof value === "string" ? value : JSON.stringify(value);
	} catch {
		return undefined;
	}
	if (text.length === 0 || text === "{}") return undefined;
	return text.length <= 400 ? text : `${text.slice(0, 400)}…`;
}

function toolResultOutputText(content: unknown): string | undefined {
	if (content === undefined || content === null) return undefined;
	if (typeof content === "string") return content;
	try {
		const text = JSON.stringify(content);
		return text === undefined ? String(content) : text;
	} catch {
		return String(content);
	}
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), Math.max(1, timeoutMs));
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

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
	private readonly logger: CoreLogger;
	private readonly policy: ConversationPolicy;
	private readonly executionLock: ConversationExecutionLock;
	private readonly steerGraceMs: number;
	private readonly toolCatalog: ChatToolCatalog;

	private modelPort: ModelPort | undefined;
	private baseAdapter: AnyTextAdapter;
	private nextFallbackConversationId = 1;

	private readonly activityTimers = new Map<string, { timer: ReturnType<typeof setTimeout> }>();
	private readonly activityFlushes = new Set<string>();
	private readonly pendingFlushes = new Set<Promise<void>>();
	private readonly activeRuns = new Map<string, RunTrackState>();
	private readonly runsByOperation = new Map<string, RunTrackState>();
	private readonly activeSubmissions = new Map<string, Map<string, { startedAtMs: number }>>();
	private readonly answerWaiters = new Map<
		string,
		{
			readonly promise: Promise<ConversationAnswer | undefined>;
			resolve: (answer: ConversationAnswer | undefined) => void;
		}
	>();
	private readonly busyHolds = new Map<
		string,
		{
			envelopeCount: number;
			since: number;
			timer?: ReturnType<typeof setTimeout>;
			updatedAt: number;
		}
	>();
	private readonly interruptTimes = new Map<string, number[]>();
	private readonly turnContextSnapshots = new Map<string, TurnContextSnapshot>();
	private readonly nativeJoinContexts = new Set<string>();
	private readonly runTurnMetadata = new Map<string, TurnControl>();
	private readonly discoveredToolsByThread = new Map<string, Set<string>>();
	private readonly toolAccessCache = new Map<string, ThreadToolAccessState>();
	private readonly conversationSessions = new Map<string, HarnessSession>();
	private readonly resolvedAdapterByThread = new Map<string, AnyTextAdapter>();
	private readonly operationToThread = new Map<string, string>();
	private readonly primaryRequestByOperation = new Map<string, string>();
	private readonly latestRequestByOperation = new Map<string, string>();
	private readonly recoveredTurns = new Map<
		string,
		{
			readonly activityId: string;
			readonly kind: ChatRunKind;
			readonly requestId: string;
			readonly threadId: string;
		}
	>();
	private readonly submissionWaiters = new Map<string, Promise<void>>();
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

		this.chatHarness = defineHarness({
			adapter: this.baseAdapter,
			name: TSUKAIMA_CHAT_HARNESS_NAME,
			plugins: () => [this.createChatSessionPlugin()],
			systemPrompts: [PINNED_UNICODE_EMOJI_RULE],
			durability: {
				addRecordsToModelContext: imModelProjection,
				logState: imLogState,
			},
			turn: {
				beforeFinish: (ctx) => this.handleBeforeFinish(ctx),
				canJoin: () => true,
				onJoin: async (ctx) => this.handleNativeJoin(ctx),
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
		const cached = this.conversationSessions.get(threadId);
		if (cached !== undefined) return cached;
		const session = await this.harnessHost.open(this.chatHarness, { threadId });
		this.conversationSessions.set(threadId, session);
		return session;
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
		let stopped = false;
		let unsubscribe: (() => void) | undefined;
		void this.openSession(threadId)
			.then((session) => {
				if (stopped) return;
				unsubscribe = session.onEvent((live) => {
					listener({
						cursor: "live",
						event: live.event,
						operationId: live.operationId,
						threadId,
					});
				});
			})
			.catch(() => undefined);
		return () => {
			stopped = true;
			unsubscribe?.();
		};
	}

	async waitForAnswer(
		conversationId: string,
		submissionId: string,
	): Promise<ConversationAnswer | undefined> {
		const key = `${conversationId}\0${submissionId}`;
		const waiter = this.answerWaiters.get(key);
		if (waiter !== undefined) return waiter.promise;
		const resolved = await this.resolveSubmissionAnswer(conversationId, submissionId);
		if (resolved.status === "answered") {
			return {
				activityId: activityIdFromSubmissionRequestId(submissionId),
				conversationId,
				entryId: resolved.entryId,
				submissionRequestId: submissionId,
				text: resolved.text,
				...(resolved.truncated === true ? { truncated: true } : {}),
			};
		}
		return undefined;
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
		return withConversationLock(
			input.conversationId,
			() => this.appendLocked(input),
			this.executionLock,
		);
	}

	private async appendAmbient(input: AppendConversationInput): Promise<AppendConversationResult> {
		const conversationId = input.conversationId;
		const storedEnvelope = this.toStoredEnvelope(input.envelope, input);
		const observed = await this.appendNativeEnvelope(
			conversationId,
			storedEnvelope,
			`${conversationId}:observed`,
		);
		return {
			activityId: `${conversationId}:observed`,
			deduplicated: observed === "duplicate",
			messageId: input.envelope.id,
			status: observed,
		};
	}

	private async turnControlsForOperation(
		threadId: string,
		operationId: string,
		joinedInputIds: readonly string[] = [],
		messages: readonly ModelMessage[] = [],
	): Promise<TurnControl | undefined> {
		const session = await this.openSession(threadId);
		const state = (await session.logState()) as ImLogState | undefined;
		if (state === undefined) return undefined;
		const run = this.activeRuns.get(threadId);
		const primaryInputId =
			this.primaryRequestByOperation.get(operationId) ??
			(run?.operationId === operationId ? run.submissionRequestId : undefined) ??
			this.latestRequestByOperation.get(operationId);
		const primaryIndex = state.turns.findIndex((turn) => turn.inputId === primaryInputId);
		if (primaryIndex < 0) return undefined;
		const primary = state.turns[primaryIndex];
		if (primary === undefined) return undefined;
		const latestInputId = this.latestRequestByOperation.get(operationId);
		const latestIndex = state.turns.findIndex((turn) => turn.inputId === latestInputId);
		const joined = new Set(joinedInputIds);
		const controls = state.turns
			.slice(primaryIndex, latestIndex < 0 ? undefined : latestIndex + 1)
			.filter((turn) => {
				if (turn.inputId === primary.inputId) return true;
				return (
					joined.has(turn.inputId) ||
					messages.some((message) => message.id === `user-${turn.inputId}`)
				);
			});
		return {
			...primary,
			inputs: controls.flatMap((turn) => turn.inputs),
			triggers: controls.flatMap((turn) => turn.triggers),
		};
	}

	private async appendLocked(input: AppendConversationInput): Promise<AppendConversationResult> {
		if (this.closed) throw new Error("Conversation host is closed");
		const conversationId = input.conversationId;
		if (input.classification === "ambient") return this.appendAmbient(input);
		await this.metadata.set(NS_META, `exists:${conversationId}`, true);

		const receiptKey = `${conversationId}\0${input.envelope.id}`;
		const existingReceipt = (await this.metadata.get(
			NS_RECEIPT,
			receiptKey,
		)) as MessageReceiptState | null;
		if (existingReceipt !== null) {
			this.logger.debug("Conversation message deduplicated", {
				activityId: existingReceipt.activityId,
				conversationId,
				messageId: existingReceipt.messageId,
			});
			return {
				activityId: existingReceipt.activityId,
				deduplicated: true,
				messageId: existingReceipt.messageId,
				status: "duplicate",
			};
		}

		const policyState = await this.readPolicyState(conversationId);
		const policy = policyState.policy;
		if (!policy.enabled) throw new Error(`Conversation disabled: ${conversationId}`);
		const pacing = policy.pacing;
		const isolated = input.isolated === true;
		const activityId = isolated
			? `${conversationId}:activity:${input.envelope.id}`
			: `${conversationId}:activity`;

		const existingWindow = isolated
			? null
			: ((await this.metadata.get(NS_WINDOW, conversationId)) as ActivityWindowState | null);
		const envelopes: StoredEnvelope[] = existingWindow?.envelopes ?? [];
		const shouldOpen = existingWindow === null || existingWindow.status !== "collecting";
		const storedEnvelope = this.toStoredEnvelope(input.envelope, input);
		const nextEnvelopes = shouldOpen ? [storedEnvelope] : [...envelopes, storedEnvelope];

		const firstMessageAtMs = envelopeObservedAtMs(nextEnvelopes[0]) ?? input.submittedAtMs;
		const latestMessageAtMs = envelopeObservedAtMs(nextEnvelopes.at(-1)) ?? input.submittedAtMs;
		const messageText = messagePartsText(input.envelope.parts);

		const directFlush = directFlushDecision({
			classification: input.classification ?? "direct",
			pacing,
			previousMessageAtMs: shouldOpen ? undefined : envelopeObservedAtMs(envelopes.at(-1)),
			submittedAtMs: input.submittedAtMs,
			text: messageText,
		});
		const longMessage =
			!pacing.directFlushEnabled && messageText.length >= pacing.burstLongMessageThreshold;
		const windowClosed = shouldCloseActivityWindow(
			firstMessageAtMs,
			input.submittedAtMs,
			pacing,
			latestMessageAtMs,
		);
		const burstWantsSubmit =
			input.collectOnly !== true &&
			(nextEnvelopes.length >= pacing.burstMaxMessages ||
				directFlush.flush ||
				longMessage ||
				windowClosed);

		const arbitrationEnabled = policy.sidechat.enabled && this.options.busyArbiter !== undefined;
		const forceSubmit = input.forceSubmit === true || isolated;
		let shouldSubmit = forceSubmit || burstWantsSubmit;

		if (
			shouldSubmit &&
			!forceSubmit &&
			!windowClosed &&
			nextEnvelopes.length < pacing.burstMaxMessages &&
			policy.gate.enabled &&
			policy.gate.burstCompletion &&
			this.options.conversationGate !== undefined &&
			input.submittedAtMs - firstMessageAtMs < pacing.burstMaxWaitMs
		) {
			const gateDecision = await this.options.conversationGate.decideBurstCompletion({
				conversationId,
				elapsedMs: Math.max(0, input.submittedAtMs - firstMessageAtMs),
				envelopeCount: nextEnvelopes.length,
				messages: nextEnvelopes.map((env) =>
					this.envelopeToText(env as unknown as MessageEnvelope),
				),
				policy: policy.gate,
			});
			if (gateDecision.decision === "WAIT") shouldSubmit = false;
		}

		const working = await this.isConversationWorking(conversationId);
		if (shouldSubmit && !forceSubmit && arbitrationEnabled && working) {
			shouldSubmit = false;
		}

		const activeSinceMs = this.activeRunSince(conversationId);
		const midRun = activeSinceMs !== undefined || working;
		const disposition = busyDisposition(activeSinceMs, input.submittedAtMs, this.steerGraceMs);
		const whenBusy: "follow-up" | "steer" =
			(isolated ? "follow-up" : input.whenBusy) ??
			(disposition === "steer"
				? policy.steerWhenBusy === "steer"
					? "steer"
					: "follow-up"
				: "follow-up");

		if (shouldSubmit && !isolated) this.clearActivityTimer(conversationId);

		await this.metadata.set(NS_RECEIPT, receiptKey, {
			acceptedAtMs: input.submittedAtMs,
			activityId,
			messageId: input.envelope.id,
		} satisfies MessageReceiptState);

		if (!isolated) {
			await this.metadata.set(NS_WINDOW, conversationId, {
				closedAtMs: shouldSubmit ? Date.now() : null,
				envelopes: nextEnvelopes,
				openedAtMs: shouldOpen ? input.submittedAtMs : existingWindow.openedAtMs,
				status: shouldSubmit ? "submitted" : "collecting",
			} satisfies ActivityWindowState);
		}

		if (shouldOpen) {
			this.emitActivityEvent({
				activityId,
				conversationId,
				envelopeCount: nextEnvelopes.length,
				type: "opened",
			});
		}

		const requestId = input.requestId ?? activitySubmissionRequestId(activityId, input.envelope.id);

		if (!shouldSubmit) {
			this.scheduleActivityFlush(conversationId, pacing.burstSettleMs);
			return {
				activityId,
				deduplicated: false,
				messageId: input.envelope.id,
				status: "queued",
			};
		}

		const status = await this.dispatchTurnSubmission({
			activityId,
			conversationId,
			envelopes: nextEnvelopes,
			kind: "chat",
			midRun,
			requestId,
			whenBusy,
			working,
		});

		this.emitActivityEvent({
			activityId,
			conversationId,
			envelopeCount: nextEnvelopes.length,
			type: "closed",
		});

		return {
			activityId,
			deduplicated: false,
			messageId: input.envelope.id,
			status,
		};
	}

	private async handleNativeJoin(ctx: JoinContext): Promise<TurnAdditions | undefined> {
		const threadId = ctx.session.threadId;
		const provider = this.options.contextProvider;
		if (provider?.renderTurnContext === undefined) return undefined;
		const control = await this.turnControlsForOperation(
			threadId,
			ctx.operationId,
			ctx.inputs.map((input) => input.inputId),
		);
		if (control === undefined) return undefined;
		const sections = await provider.renderTurnContext({
			conversationId: threadId,
			inputs: control.inputs,
			nativeEnvelopeIds: await this.nativeEnvelopeIds(threadId),
			nowMs: Date.now(),
			triggers: control.triggers,
		});
		this.nativeJoinContexts.add(ctx.operationId);
		const content = renderTurnContextBlock(
			sections.map((section) => ({
				key: `${TURN_CONTEXT_SECTION_PREFIX}${section.key}`,
				text: section.text,
			})),
		);
		return content === undefined ? undefined : { ephemeral: [{ content, role: "user" }] };
	}

	async flushActivityWindow(conversationId: string): Promise<ActivityWindowEvent | undefined> {
		let emitted: ActivityWindowEvent | undefined;
		await withConversationLock(
			conversationId,
			async () => {
				emitted = await this.flushActivityLocked(conversationId);
			},
			this.executionLock,
		);
		return emitted;
	}

	scheduleActivityFlushAfter(conversationId: string, delayMs: number): void {
		this.scheduleActivityFlush(conversationId, Math.max(0, delayMs));
	}

	private scheduleActivityFlush(
		conversationId: string,
		delayMs = this.policy.pacing.burstSettleMs,
	): void {
		this.clearActivityTimer(conversationId);
		const timer = setTimeout(() => {
			this.activityTimers.delete(conversationId);
			if (this.closed) return;
			const flushing = this.flushActivity(conversationId).catch((error: unknown) => {
				if (this.closed) return;
				this.logger.error("Failed to flush activity window", { conversationId, error });
			});
			this.pendingFlushes.add(flushing);
			void flushing.finally(() => this.pendingFlushes.delete(flushing));
		}, delayMs);
		timer.unref?.();
		this.activityTimers.set(conversationId, { timer });
	}

	private clearActivityTimer(conversationId: string): void {
		const scheduled = this.activityTimers.get(conversationId);
		if (scheduled === undefined) return;
		clearTimeout(scheduled.timer);
		this.activityTimers.delete(conversationId);
	}

	private async flushActivity(conversationId: string): Promise<void> {
		if (this.closed) return;
		if (this.activityFlushes.has(conversationId)) return;
		this.activityFlushes.add(conversationId);
		try {
			await withConversationLock(
				conversationId,
				() => this.flushActivityLocked(conversationId),
				this.executionLock,
			);
		} finally {
			this.activityFlushes.delete(conversationId);
		}
	}

	private async flushActivityLocked(
		conversationId: string,
	): Promise<ActivityWindowEvent | undefined> {
		if (this.closed) return undefined;
		const window = (await this.metadata.get(
			NS_WINDOW,
			conversationId,
		)) as ActivityWindowState | null;
		if (window === null || window.status !== "collecting" || window.envelopes.length === 0) {
			return undefined;
		}
		const policyState = await this.readPolicyState(conversationId);
		const policy = policyState.policy;
		if (!policy.enabled) return undefined;

		const envelopes = window.envelopes;
		const activityId = `${conversationId}:activity`;
		const now = Date.now();
		const working = await this.isConversationWorking(conversationId);
		const arbitrationEnabled = policy.sidechat.enabled && this.options.busyArbiter !== undefined;
		const interjectEnabled =
			policy.sidechat.interjectEnabled && this.options.fastLaneInterjector !== undefined;

		if (
			!working &&
			policy.gate.enabled &&
			policy.gate.burstCompletion &&
			this.options.conversationGate !== undefined &&
			envelopes.length < policy.pacing.burstMaxMessages &&
			now - window.openedAtMs < policy.pacing.burstMaxWaitMs
		) {
			const gateDecision = await this.options.conversationGate.decideBurstCompletion({
				conversationId,
				elapsedMs: Math.max(0, now - window.openedAtMs),
				envelopeCount: envelopes.length,
				messages: envelopes.map((env) => this.envelopeToText(env as unknown as MessageEnvelope)),
				policy: policy.gate,
			});
			if (gateDecision.decision === "WAIT") {
				const remaining = Math.max(1, policy.pacing.burstMaxWaitMs - (now - window.openedAtMs));
				this.scheduleActivityFlush(
					conversationId,
					Math.min(policy.pacing.burstSettleMs, remaining),
				);
				return undefined;
			}
		}

		// Optional fast-lane busy interjection
		if (working && interjectEnabled && envelopes.length === 1) {
			const latest = envelopes.at(-1);
			const latestText =
				latest === undefined ? "" : messagePartsText((latest as unknown as MessageEnvelope).parts);
			const runAgeMs = now - (this.activeRunSince(conversationId) ?? now);
			const eligibility = shouldInterject({
				classification: latest?.turnContext?.classification,
				policy,
				runAgeMs,
				text: latestText,
			});
			if (
				eligibility.interject &&
				this.options.fastLaneInterjector !== undefined &&
				this.canInterrupt(conversationId, policy.sidechat.maxInterruptsPerMinute, now)
			) {
				const activeRun = this.activeRuns.get(conversationId);
				const senderName = latest?.sender?.displayName;
				const fastResult = await withTimeout(
					Promise.resolve(
						this.options.fastLaneInterjector({
							conversationId,
							messageText: latestText,
							policy,
							recentLines: [],
							runAgeMs,
							runningRequest: activeRun?.runningRequest ?? "",
							...(senderName === undefined ? {} : { senderName }),
						}),
					).catch(() => undefined),
					Math.max(100, policy.sidechat.interjectTimeoutMs) + 250,
					undefined,
				);
				const replyText = fastResult?.text?.trim();
				if (fastResult?.handled === true && replyText !== undefined && replyText.length > 0) {
					await this.metadata.set(NS_WINDOW, conversationId, {
						closedAtMs: Date.now(),
						envelopes,
						openedAtMs: window.openedAtMs,
						status: "closed",
					} satisfies ActivityWindowState);
					this.clearBusyHold(conversationId);
					this.recordInterrupt(conversationId, now);
					const interjectId = `interject:${activityId}:${latest?.id ?? String(now)}`;
					const emojiPolicy = await this.effectiveEmojiPolicy(conversationId, policy);
					const sanitized = sanitizeOutboundEmojiText(replyText, { policy: emojiPolicy });
					if (!sanitized.becameEmpty) {
						void Promise.resolve(
							this.options.onFastLaneReply?.({
								conversationId,
								interjectId,
								text: sanitized.text,
							}),
						).catch((error: unknown) => {
							this.logger.warn("Fast-lane reply delivery failed", {
								conversationId,
								error,
								interjectId,
							});
						});
					}
					const closedEvent: ActivityWindowEvent = {
						activityId,
						conversationId,
						envelopeCount: envelopes.length,
						type: "closed",
					};
					this.emitActivityEvent(closedEvent);
					return closedEvent;
				}
			}
		}

		let whenBusy: "follow-up" | "steer" =
			busyDisposition(this.activeRunSince(conversationId), now, this.steerGraceMs) === "steer" &&
			policy.steerWhenBusy === "steer"
				? "steer"
				: "follow-up";
		let isWorkingNow = working;
		const midRun = this.activeRunSince(conversationId) !== undefined || working;

		if (working && arbitrationEnabled) {
			const hold = this.busyHolds.get(conversationId);
			const holdExpired = hold !== undefined && now - hold.since >= policy.sidechat.maxHoldMs;
			if (holdExpired) {
				this.clearBusyHold(conversationId);
				whenBusy = "follow-up";
			} else {
				const runAgeMs = now - (this.activeRunSince(conversationId) ?? now);
				const result =
					runAgeMs < policy.sidechat.minRunAgeMs
						? undefined
						: await this.arbitrateBusy(conversationId, envelopes, policy);
				const decision = result?.decision ?? "wait";
				if (decision === "interrupt") {
					if (this.canInterrupt(conversationId, policy.sidechat.maxInterruptsPerMinute, now)) {
						const aborted = await this.abortWorkingRun(conversationId);
						if (!aborted) {
							this.holdBusyWindow(conversationId, envelopes.length, now, policy);
							return undefined;
						}
						isWorkingNow = false;
						this.recordInterrupt(conversationId, now);
						try {
							await this.options.onRunInterrupted?.({ conversationId });
						} catch (error) {
							this.logger.warn("Run interrupt observer failed", { conversationId, error });
						}
						this.clearBusyHold(conversationId);
						whenBusy = "follow-up";
					} else {
						this.holdBusyWindow(conversationId, envelopes.length, now, policy);
						return undefined;
					}
				} else if (decision === "steer") {
					whenBusy = "steer";
					this.clearBusyHold(conversationId);
				} else {
					this.holdBusyWindow(conversationId, envelopes.length, now, policy);
					return undefined;
				}
			}
		} else if (!working) {
			this.clearBusyHold(conversationId);
		}

		await this.metadata.set(NS_WINDOW, conversationId, {
			closedAtMs: Date.now(),
			envelopes,
			openedAtMs: window.openedAtMs,
			status: "submitted",
		} satisfies ActivityWindowState);

		const requestId = activitySubmissionRequestId(activityId, envelopes[0]?.id ?? "window");
		await this.dispatchTurnSubmission({
			activityId,
			conversationId,
			envelopes,
			kind: "chat",
			midRun,
			requestId,
			whenBusy,
			working: isWorkingNow,
		});

		const closedEvent: ActivityWindowEvent = {
			activityId,
			conversationId,
			envelopeCount: envelopes.length,
			type: "closed",
		};
		this.emitActivityEvent(closedEvent);
		return closedEvent;
	}

	private async dispatchTurnSubmission(input: {
		readonly activityId: string;
		readonly backgroundPrompt?: string | undefined;
		readonly conversationId: string;
		readonly envelopes: readonly StoredEnvelope[];
		readonly kind: ChatRunKind;
		readonly midRun: boolean;
		readonly origin?: BackgroundTurnOrigin | undefined;
		readonly requestId: string;
		readonly whenBusy: "follow-up" | "steer";
		readonly working: boolean;
	}): Promise<string> {
		const { conversationId, requestId } = input;
		const triggerSenderId =
			input.kind === "chat" ? triggerSenderExternalId(input.envelopes) : undefined;
		const session = await this.openSession(conversationId);
		const resolvedAdapter = await this.resolveAdapterForThread(conversationId);
		const policyState = await this.readPolicyState(conversationId);
		const reasoning = toReasoningRequest(policyState.thinkingLevel);
		const triggers = input.envelopes
			.map((env) => this.envelopeTrigger(env))
			.filter((trigger): trigger is TurnTrigger => trigger !== undefined);
		const inputs = input.envelopes
			.map((env) => this.envelopeTurnInput(env))
			.filter((item): item is TurnContextInput => item !== undefined);

		const control: TurnControl = {
			activityId: input.activityId,
			conversationId,
			inputs,
			kind: input.kind,
			runningRequest: input.backgroundPrompt ?? this.envelopesToText(input.envelopes),
			triggers,
		};
		this.runTurnMetadata.set(requestId, control);

		const waiter = this.createAnswerWaiter(conversationId, requestId);

		let admitted = false;
		try {
			const turn: AdmittedTurn = {
				activityId: input.activityId,
				conversationId,
				...(input.midRun ? { midRun: true } : {}),
				...(input.origin === undefined ? {} : { origin: input.origin }),
				...(triggerSenderId === undefined ? {} : { senderExternalId: triggerSenderId }),
				submissionRequestId: requestId,
				whenBusy: input.whenBusy,
			};
			admitted = true;
			if (input.kind === "background") {
				await this.options.onBackgroundTurnAdmitted?.(turn);
			} else {
				await this.options.onTurnAdmitted?.(turn);
			}

			await this.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
				activityId: input.activityId,
				kind: input.kind,
				status: "queued",
			} satisfies StoredSubmissionState);
			await session.appendRecords({
				inputId: `turn:${requestId}`,
				records: [imTurnRecord({ ...control, inputId: requestId })],
			});

			const sendMode = input.working
				? input.whenBusy === "steer"
					? "steer"
					: "followUp"
				: "prompt";
			const turnOptions = {
				context: {
					activityId: input.activityId,
					inputs,
					kind: input.kind,
					requestId,
					runningRequest: control.runningRequest,
					triggers,
				},
				inputId: requestId,
				overrides: {
					adapter: resolvedAdapter.adapter,
					...(reasoning === undefined ? {} : { reasoning }),
				},
			};
			const message =
				input.backgroundPrompt ??
				(await this.envelopesToUserInput(input.envelopes, resolvedAdapter.adapter));
			const op = session.send(message, { ...turnOptions, mode: sendMode });

			const receipt = await op.receipt;
			if (receipt.status === "rejected") {
				this.settleAdmittedSubmission(conversationId, requestId);
				waiter.resolve(undefined);
				throw new Error(`Submission rejected: ${receipt.reason}`);
			}

			await this.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
				activityId: input.activityId,
				kind: input.kind,
				status: "placed",
			} satisfies StoredSubmissionState);

			let joinedExisting = false;
			if (receipt.operationId !== undefined) {
				this.operationToThread.set(receipt.operationId, conversationId);
				this.latestRequestByOperation.set(receipt.operationId, requestId);
				if (this.primaryRequestByOperation.has(receipt.operationId)) {
					joinedExisting = true;
				} else {
					this.primaryRequestByOperation.set(receipt.operationId, requestId);
				}
			}

			this.trackSubmission(conversationId, requestId);
			const observation = this.observeTurnOperation({
				activityId: input.activityId,
				conversationId,
				joinedExisting,
				kind: input.kind,
				operation: op,
				...(receipt.operationId === undefined ? {} : { operationId: receipt.operationId }),
				requestId,
				waiterResolve: waiter.resolve,
			});
			this.submissionWaiters.set(`${conversationId}\0${requestId}`, observation);
			void observation.finally(() => {
				this.submissionWaiters.delete(`${conversationId}\0${requestId}`);
			});
			return receipt.status;
		} catch (error) {
			if (admitted) this.settleAdmittedSubmission(conversationId, requestId);
			waiter.resolve(undefined);
			throw error;
		}
	}

	private createAnswerWaiter(conversationId: string, submissionId: string) {
		const key = `${conversationId}\0${submissionId}`;
		let resolveFn!: (answer: ConversationAnswer | undefined) => void;
		const promise = new Promise<ConversationAnswer | undefined>((resolve) => {
			resolveFn = resolve;
		});
		this.answerWaiters.set(key, { promise, resolve: resolveFn });
		return {
			promise,
			resolve: (answer: ConversationAnswer | undefined) => {
				this.answerWaiters.delete(key);
				resolveFn(answer);
			},
		};
	}

	private observeTurnOperation(input: {
		readonly activityId: string;
		readonly conversationId: string;
		readonly joinedExisting?: boolean;
		readonly kind: ChatRunKind;
		readonly operation: PromiseLike<{ readonly text: string }>;
		readonly operationId?: string;
		readonly requestId: string;
		readonly waiterResolve: (answer: ConversationAnswer | undefined) => void;
	}): Promise<void> {
		const {
			activityId,
			conversationId,
			joinedExisting = false,
			kind,
			operation,
			operationId,
			requestId,
			waiterResolve,
		} = input;
		return (async () => {
			let settledNotified = false;
			const notifySettled = (preserveReplyState?: boolean) => {
				if (settledNotified) return;
				settledNotified = true;
				this.settleAdmittedSubmission(conversationId, requestId, preserveReplyState);
			};

			try {
				const result = await Promise.resolve(operation);
				const run = operationId === undefined ? undefined : this.runsByOperation.get(operationId);
				if (run !== undefined) {
					await run.streamFlushQueue.catch(() => undefined);
				}

				const policyState = await this.readPolicyState(conversationId);
				const emojiPolicy = await this.effectiveEmojiPolicy(conversationId, policyState.policy);
				const rawText = (run?.currentCallText.trim() || result.text.trim()).trim();
				const sanitized =
					rawText.length === 0
						? undefined
						: sanitizeOutboundEmojiText(rawText, { policy: emojiPolicy });
				const truncated = run?.lastFinishReason === "length";
				const entryId = joinedExisting ? requestId : (run?.operationId ?? operationId ?? requestId);

				if (!joinedExisting) {
					this.finishActiveRun(conversationId, undefined, operationId);
				}

				if (rawText.length === 0 || sanitized === undefined || sanitized.becameEmpty) {
					await this.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
						activityId,
						entryId,
						kind,
						reason: "answer_has_no_text",
						status: "unanswered",
					} satisfies StoredSubmissionState);
					notifySettled();
					waiterResolve(undefined);
					return;
				}

				await this.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
					activityId,
					entryId,
					kind,
					status: "answered",
					text: sanitized.text,
					...(truncated ? { truncated: true } : {}),
				} satisfies StoredSubmissionState);

				const answer: ConversationAnswer = {
					activityId,
					conversationId,
					entryId,
					submissionRequestId: requestId,
					text: sanitized.text,
					...(truncated ? { truncated: true } : {}),
				};
				waiterResolve(answer);

				if (!joinedExisting && kind === "chat" && this.options.onAnswer !== undefined) {
					notifySettled(true);
					await this.options.onAnswer(answer);
				} else {
					notifySettled(joinedExisting);
				}
			} catch (error) {
				this.finishActiveRun(
					conversationId,
					error instanceof Error ? error.message : String(error),
					operationId,
				);
				if (!this.closed) {
					const reason = error instanceof Error ? error.message : String(error);
					await this.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
						activityId,
						kind,
						reason,
						status: "unanswered",
					} satisfies StoredSubmissionState);
					const aborted =
						error instanceof Error &&
						(error.name === "AbortError" || error.message === "Cancelled.");
					if (aborted) {
						this.logger.debug("Conversation turn aborted before completion", {
							conversationId,
							requestId,
						});
					} else {
						this.logger.error("Failed to observe conversation answer", {
							conversationId,
							error,
							requestId,
						});
					}
				}
				notifySettled();
				waiterResolve(undefined);
			} finally {
				if (!joinedExisting && operationId !== undefined) {
					this.primaryRequestByOperation.delete(operationId);
					this.latestRequestByOperation.delete(operationId);
				}
				notifySettled();
				this.untrackSubmission(conversationId, requestId);
				this.runTurnMetadata.delete(requestId);
			}
		})();
	}

	async runBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult> {
		return this.submitBackgroundTurn(input);
	}

	async submitBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult> {
		return withConversationLock(
			input.conversationId,
			() => this.submitBackgroundTurnLocked(input),
			this.executionLock,
		);
	}

	private async submitBackgroundTurnLocked(
		input: BackgroundTurnInput,
	): Promise<BackgroundTurnResult> {
		const conversationId = input.conversationId;
		await this.metadata.set(NS_META, `exists:${conversationId}`, true);
		const policyState = await this.readPolicyState(conversationId);
		if (!policyState.policy.enabled) {
			throw new Error(`Conversation disabled: ${conversationId}`);
		}
		const content = [input.context?.trim(), input.prompt.trim()]
			.filter((value): value is string => value !== undefined && value.length > 0)
			.join("\n\n");
		if (content.length === 0) {
			throw new Error("Background turn prompt must not be empty");
		}
		const activityId = `${conversationId}:background`;
		const requestId = input.requestId ?? `${activityId}:${randomUUID()}`;
		const working = await this.isConversationWorking(conversationId);
		const midRun = this.activeRunSince(conversationId) !== undefined || working;

		await this.dispatchTurnSubmission({
			activityId,
			backgroundPrompt: content,
			conversationId,
			envelopes: [],
			kind: "background",
			midRun,
			...(input.origin === undefined ? {} : { origin: input.origin }),
			requestId,
			whenBusy: "follow-up",
			working,
		});

		const waiter = this.submissionWaiters.get(`${conversationId}\0${requestId}`);
		if (waiter !== undefined) await waiter;

		const stored = (await this.metadata.get(
			NS_SUBMISSION,
			`${conversationId}\0${requestId}`,
		)) as StoredSubmissionState | null;
		if (stored === null || (stored.status !== "answered" && stored.status !== "unanswered")) {
			throw new Error("Background turn did not settle successfully");
		}
		return {
			activityId,
			entryId: stored.entryId ?? requestId,
			requestId,
			submissionRequestId: requestId,
			text: stored.text ?? "",
		};
	}

	private createChatSessionPlugin() {
		return definePlugin({
			lifetime: "session",
			name: "tsukaima:chat-orchestration",
			setup: async (ctx) => {
				const threadId = ctx.session.threadId;
				await this.resolveAdapterForThread(threadId).catch(() => undefined);

				const middleware: ChatMiddleware = {
					name: "tsukaima:chat-middleware",
					onConfig: async (mwCtx, config) => {
						if (mwCtx.phase !== "beforeModel") return undefined;
						const [policyState, kind] = await Promise.all([
							this.readPolicyState(threadId),
							this.safeReadConversationKind(threadId),
						]);
						const emojiPolicy = await this.effectiveEmojiPolicy(threadId, policyState.policy);

						// Discover any tools already returned by tool_search in earlier transcript messages
						const discovered = this.scanDiscoveredToolsFromMessages(threadId, config.messages);
						const access = await this.readToolAccessState(threadId, discovered);
						const tools = this.toolCatalog.buildChatToolsForThread({
							access,
							onDiscovered: async (names) => {
								await this.recordDiscoveredTools(threadId, names);
							},
							surface: kind === "workspace" ? "workspace" : "chat",
							threadId,
						});

						// Build system prompts with pinned emoji prohibition
						const nextSystemPrompts: string[] = [];
						const provider = this.options.contextProvider;
						if (provider !== undefined) {
							const [systemRaw, personaRaw, policyRaw] = await Promise.all([
								provider.renderSystem?.(threadId).catch(() => undefined),
								provider.renderPersona(threadId).catch(() => undefined),
								provider.renderPolicy?.(threadId).catch(() => undefined),
							]);
							if (systemRaw !== undefined && systemRaw.trim().length > 0) {
								nextSystemPrompts.push(
									`<${SYSTEM_SECTION_KEY}>\n${systemRaw}\n</${SYSTEM_SECTION_KEY}>`,
								);
							}
							if (personaRaw !== undefined && personaRaw.trim().length > 0) {
								nextSystemPrompts.push(
									`<${PERSONA_SECTION_KEY}>\n${personaRaw}\n</${PERSONA_SECTION_KEY}>`,
								);
							}
							if (policyRaw !== undefined && policyRaw.trim().length > 0) {
								nextSystemPrompts.push(
									`<${POLICY_SECTION_KEY}>\n${policyRaw}\n</${POLICY_SECTION_KEY}>`,
								);
							}
						}
						if (
							emojiPolicy === "forbid" &&
							!nextSystemPrompts.some((p) => p.includes("Never output Unicode emoji characters"))
						) {
							nextSystemPrompts.push(PINNED_UNICODE_EMOJI_RULE);
						}

						// Preserve thread instructions or other existing non-duplicate system prompts
						const settings = await this.safeThreadSettings(threadId);
						if (settings?.instructions !== undefined && settings.instructions.trim().length > 0) {
							nextSystemPrompts.push(settings.instructions.trim());
						}

						// Render ephemeral <turn-context> into providerMessages only before actual model calls
						let providerMessages = config.providerMessages ?? config.messages;
						if (providerMessages !== config.messages) {
							providerMessages = this.mergeNativeModelContext(providerMessages, config.messages);
						}
						if (
							mwCtx.phase === "beforeModel" &&
							provider?.renderTurnContext !== undefined &&
							!this.nativeJoinContexts.has(mwCtx.runId)
						) {
							const turnMeta = await this.turnControlsForOperation(
								threadId,
								mwCtx.runId,
								[],
								config.messages,
							);
							const turnSnapshot = await this.resolveTurnContextSnapshot(
								threadId,
								mwCtx.runId,
								provider,
								turnMeta?.inputs ?? [],
								turnMeta?.triggers ?? [],
								await this.nativeEnvelopeIds(threadId),
							);
							if (turnSnapshot !== undefined) {
								const block = renderTurnContextBlock(turnSnapshot.sections);
								if (block !== undefined) {
									providerMessages = this.injectTurnContextMessage(providerMessages, block);
								}
							}
						}

						const sampling = samplingOverrides(policyState.policy.generation);
						const mergedModelOptions =
							sampling === undefined
								? config.modelOptions
								: { ...config.modelOptions, ...sampling };

						return {
							...(mergedModelOptions === undefined ? {} : { modelOptions: mergedModelOptions }),
							providerMessages,
							systemPrompts: nextSystemPrompts,
							tools,
						};
					},
					onStart: (mwCtx) => {
						this.ensureActiveRun(threadId, mwCtx.runId, mwCtx.provider, mwCtx.model);
					},
					onChunk: (mwCtx, chunk) => {
						this.handleStreamChunk(threadId, mwCtx.runId, chunk);
					},
					onBeforeToolCall: (mwCtx, hookCtx) => {
						this.handleToolExecuting(threadId, mwCtx.runId, hookCtx.toolCallId, hookCtx.toolName);
					},
					onError: (mwCtx, info) => {
						this.finishActiveRun(
							threadId,
							info.error instanceof Error ? info.error.message : String(info.error),
							mwCtx.runId,
						);
						this.recoveredTurns.delete(mwCtx.runId);
						this.operationToThread.delete(mwCtx.runId);
					},
					onAbort: (mwCtx) => {
						this.finishActiveRun(threadId, undefined, mwCtx.runId);
						this.recoveredTurns.delete(mwCtx.runId);
						this.operationToThread.delete(mwCtx.runId);
					},
				};

				return {
					adapter: (turn) => {
						if (turn.overrides?.adapter !== undefined) return turn.overrides.adapter;
						return this.resolvedAdapterByThread.get(threadId) ?? this.baseAdapter;
					},
					commands: {
						[COMPACT_COMMAND_NAME]: {
							description: "Compact conversation transcript",
							run: async (cmdInput: unknown) => {
								const instructions =
									typeof cmdInput === "object" &&
									cmdInput !== null &&
									"instructions" in cmdInput &&
									typeof (cmdInput as { instructions?: unknown }).instructions === "string"
										? (cmdInput as { instructions: string }).instructions
										: undefined;
								const result = await this.executeCompactionInSession(
									threadId,
									ctx.session,
									instructions,
								);
								return result;
							},
						},
					},
					middleware: [middleware],
					onTurnStart: (turn) => {
						this.operationToThread.set(turn.operationId, threadId);
						if (turn.inputId !== undefined) {
							const turnContext = turn.context as
								| { readonly activityId?: string; readonly kind?: ChatRunKind }
								| undefined;
							const kind = turnContext?.kind ?? "chat";
							this.ensureActiveRun(threadId, turn.operationId, undefined, undefined, {
								kind,
								submissionRequestId: turn.inputId,
							});
							if (!this.submissionWaiters.has(`${threadId}\0${turn.inputId}`)) {
								this.recoveredTurns.set(turn.operationId, {
									activityId:
										turnContext?.activityId ?? activityIdFromSubmissionRequestId(turn.inputId),
									kind,
									requestId: turn.inputId,
									threadId,
								});
								this.options.onSubmissionResumed?.({
									conversationId: threadId,
									placed: true,
									requestId: turn.inputId,
								});
							}
						}
					},
				};
			},
		});
	}

	private async handleBeforeFinish(ctx: FinishContext): Promise<TurnAdditions | undefined> {
		const threadId = ctx.session.threadId;
		const run = this.activeRuns.get(threadId);
		if (run === undefined) return undefined;

		const policyState = await this.readPolicyState(threadId);
		const policy = policyState.policy;

		if (run.kind === "chat" && run.lastFinishReason === "length") {
			if (policy.generation.lengthTruncation !== "continue") {
				return undefined;
			}
			const budget = policy.generation.maxLengthContinuations;
			if (run.lengthContinuations >= budget) {
				return undefined;
			}
			run.lengthContinuations += 1;
			const prefixText = sanitizeOutboundMetaLeaks(run.currentCallText).text;
			const lurk = extractLurkMarker(prefixText);
			if (
				!lurk.lurk &&
				lurk.text.length > 0 &&
				isSubstantiveNarration(lurk.text) &&
				this.options.onNarration !== undefined &&
				this.options.hasDirectSend?.(threadId) !== true
			) {
				const emojiPolicy = await this.effectiveEmojiPolicy(threadId, policy);
				const sanitized = sanitizeOutboundEmojiText(lurk.text, { policy: emojiPolicy });
				if (!sanitized.becameEmpty) {
					const narrationId = `length:${ctx.operationId}:${run.lengthContinuations}`;
					void Promise.resolve(
						this.options.onNarration({
							conversationId: threadId,
							kind: "length-prefix",
							narrationId,
							text: sanitized.text,
							toolNames: [],
						}),
					).catch(() => undefined);
				}
			}
			return {
				messages: [{ content: LENGTH_CONTINUATION_PROMPT, role: "user" }],
			};
		}

		if (
			run.kind === "chat" &&
			this.options.checkRepetitionRewrite !== undefined &&
			(policy.humanization.repetitionRewriteEnabled || policy.humanization.rhythmVarietyEnabled) &&
			run.rewriteContinuations < 1
		) {
			const cleanText = extractLurkMarker(sanitizeOutboundMetaLeaks(run.currentCallText).text).text;
			if (cleanText.length > 0) {
				try {
					const check = await this.options.checkRepetitionRewrite(threadId, cleanText);
					if (check?.rewrite === true) {
						run.rewriteContinuations += 1;
						const prompt =
							check.reason === "rhythm" ? RHYTHM_REWRITE_PROMPT : REPETITION_REWRITE_PROMPT;
						return {
							messages: [{ content: prompt, role: "user" }],
						};
					}
				} catch {
					// Fail open on rewrite check errors
				}
			}
		}

		const recovered = this.recoveredTurns.get(ctx.operationId);
		if (recovered !== undefined) {
			this.recoveredTurns.delete(ctx.operationId);
			await this.finalizeRecoveredTurn(recovered, run, ctx.messages);
		}

		return undefined;
	}

	private async finalizeRecoveredTurn(
		recovered: {
			readonly activityId: string;
			readonly kind: ChatRunKind;
			readonly requestId: string;
			readonly threadId: string;
		},
		run: RunTrackState,
		messages: readonly ModelMessage[],
	): Promise<void> {
		const { activityId, kind, requestId, threadId } = recovered;
		await run.streamFlushQueue.catch(() => undefined);

		const lastAssistant = messages.toReversed().find((message) => message.role === "assistant");
		const fallbackText = lastAssistant === undefined ? "" : modelMessageText(lastAssistant).trim();
		const rawText = (run.currentCallText.trim() || fallbackText).trim();

		const policyState = await this.readPolicyState(threadId);
		const emojiPolicy = await this.effectiveEmojiPolicy(threadId, policyState.policy);
		const sanitized =
			rawText.length === 0
				? undefined
				: sanitizeOutboundEmojiText(rawText, { policy: emojiPolicy });
		const truncated = run.lastFinishReason === "length";
		const entryId = run.operationId;

		this.finishActiveRun(threadId);

		if (rawText.length === 0 || sanitized === undefined || sanitized.becameEmpty) {
			await this.metadata.set(NS_SUBMISSION, `${threadId}\0${requestId}`, {
				activityId,
				entryId,
				kind,
				reason: "answer_has_no_text",
				status: "unanswered",
			} satisfies StoredSubmissionState);
			this.settleAdmittedSubmission(threadId, requestId);
			return;
		}

		await this.metadata.set(NS_SUBMISSION, `${threadId}\0${requestId}`, {
			activityId,
			entryId,
			kind,
			status: "answered",
			text: sanitized.text,
			...(truncated ? { truncated: true } : {}),
		} satisfies StoredSubmissionState);

		const answer: ConversationAnswer = {
			activityId,
			conversationId: threadId,
			entryId,
			submissionRequestId: requestId,
			text: sanitized.text,
			...(truncated ? { truncated: true } : {}),
		};
		if (kind === "chat" && this.options.onAnswer !== undefined) {
			this.settleAdmittedSubmission(threadId, requestId, true);
			await Promise.resolve(this.options.onAnswer(answer)).catch(() => undefined);
		} else {
			this.settleAdmittedSubmission(threadId, requestId);
		}
	}

	private ensureActiveRun(
		threadId: string,
		operationId: string,
		provider?: string,
		model?: string,
		extra?: { readonly kind?: ChatRunKind; readonly submissionRequestId?: string },
	): RunTrackState {
		const existing = this.runsByOperation.get(operationId);
		if (existing !== undefined && existing.operationId === operationId) {
			if (extra?.submissionRequestId !== undefined && existing.submissionRequestId === undefined) {
				existing.submissionRequestId = extra.submissionRequestId;
			}
			const currentMeta = this.runTurnMetadata.get(existing.submissionRequestId ?? "");
			if (currentMeta !== undefined) existing.runningRequest = currentMeta.runningRequest;
			if (provider !== undefined && model !== undefined) {
				existing.model = { modelId: model, providerId: provider };
			}
			return existing;
		}
		const meta =
			extra?.submissionRequestId === undefined
				? undefined
				: this.runTurnMetadata.get(extra.submissionRequestId);
		const created: RunTrackState = {
			attempt: 1,
			currentCallText: "",
			currentCallToolNames: [],
			draftTools: new Map(),
			failure: undefined,
			generationIndex: 0,
			generationStartedAtMs: undefined,
			kind: extra?.kind ?? meta?.kind ?? "chat",
			lastFinishReason: null,
			lengthContinuations: 0,
			model:
				provider !== undefined && model !== undefined
					? { modelId: model, providerId: provider }
					: undefined,
			narrationRound: 0,
			operationId,
			partialText: "",
			partialThinking: "",
			rewriteContinuations: 0,
			runningRequest: meta?.runningRequest ?? "",
			settled: false,
			startedAtMs: this.activeRunSince(threadId) ?? Date.now(),
			streamFlushAfterLineByGen: new Map(),
			streamFlushQueue: Promise.resolve(),
			submissionRequestId: extra?.submissionRequestId,
			tools: new Map(),
			turns: 0,
		};
		this.runsByOperation.set(operationId, created);
		this.activeRuns.set(threadId, created);
		return created;
	}

	private handleStreamChunk(threadId: string, operationId: string, chunk: StreamChunk): void {
		const run = this.ensureActiveRun(threadId, operationId);
		switch (chunk.type) {
			case EventType.RUN_STARTED: {
				run.turns += 1;
				run.generationIndex += 1;
				run.generationStartedAtMs = chunk.timestamp ?? Date.now();
				run.lastFinishReason = null;
				run.currentCallText = "";
				run.currentCallToolNames = [];
				run.partialText = "";
				run.partialThinking = "";
				run.draftTools.clear();
				run.tools.clear();
				this.emitLiveRunSnapshot(threadId, run);
				break;
			}
			case EventType.TEXT_MESSAGE_CONTENT: {
				run.currentCallText += chunk.delta;
				run.partialText += chunk.delta;
				this.emitLiveRunSnapshot(threadId, run);
				if (this.options.onNarration !== undefined) {
					const partialSnapshot = run.partialText;
					const genIndex = run.generationIndex;
					run.streamFlushQueue = run.streamFlushQueue
						.then(() => this.flushStreamLinesForRun(threadId, run, partialSnapshot, genIndex))
						.catch(() => undefined);
				}
				break;
			}
			case EventType.REASONING_MESSAGE_CONTENT: {
				run.partialThinking += chunk.delta;
				this.emitLiveRunSnapshot(threadId, run);
				break;
			}
			case EventType.TOOL_CALL_START: {
				run.currentCallToolNames.push(chunk.toolCallName);
				run.draftTools.set(chunk.toolCallId, {
					argumentsText: "",
					callId: chunk.toolCallId,
					toolName: chunk.toolCallName,
				});
				this.emitLiveRunSnapshot(threadId, run);
				break;
			}
			case EventType.TOOL_CALL_ARGS: {
				const draft = run.draftTools.get(chunk.toolCallId);
				if (draft !== undefined) {
					draft.argumentsText += chunk.delta;
					this.emitLiveRunSnapshot(threadId, run);
				}
				break;
			}
			case EventType.TOOL_CALL_END: {
				const draft = run.draftTools.get(chunk.toolCallId);
				if (draft !== undefined) {
					run.draftTools.delete(chunk.toolCallId);
					run.tools.set(chunk.toolCallId, {
						argumentsText: argumentsTextOf(draft.argumentsText),
						callId: draft.callId,
						output: undefined,
						status: "pending",
						toolName: draft.toolName,
					});
					this.emitLiveRunSnapshot(threadId, run);
				}
				break;
			}
			case EventType.TOOL_CALL_RESULT: {
				const slot = run.tools.get(chunk.toolCallId);
				if (slot !== undefined) {
					slot.status = "done";
					slot.output = toolResultOutputText(chunk.content);
					const errorFlag =
						(chunk as { readonly error?: unknown }).error !== undefined ||
						(
							chunk as {
								readonly metadata?: {
									readonly tanstack?: { readonly toolResultOutcome?: unknown };
								};
							}
						).metadata?.tanstack?.toolResultOutcome !== undefined;
					if (errorFlag) {
						(slot as { isError?: boolean }).isError = true;
					}
					this.emitLiveRunSnapshot(threadId, run);
				}
				break;
			}
			case EventType.RUN_FINISHED: {
				const finishReason =
					(chunk as { readonly finishReason?: string | null }).finishReason ?? null;
				run.lastFinishReason = finishReason;
				if (finishReason === "tool_calls" && this.options.onNarration !== undefined) {
					const callText = run.currentCallText;
					const toolNames = [...run.currentCallToolNames];
					run.streamFlushQueue = run.streamFlushQueue
						.then(() => this.emitToolPreambleNarration(threadId, run, callText, toolNames))
						.catch(() => undefined);
				}
				break;
			}
			case EventType.RUN_ERROR: {
				run.failure = chunk.message;
				run.attempt += 1;
				this.emitLiveRunSnapshot(threadId, run);
				break;
			}
		}
	}

	private handleToolExecuting(
		threadId: string,
		operationId: string,
		toolCallId: string,
		toolName: string,
	): void {
		const run = this.ensureActiveRun(threadId, operationId);
		const existing = run.tools.get(toolCallId);
		if (existing !== undefined) {
			existing.status = "running";
		} else {
			run.tools.set(toolCallId, {
				argumentsText: undefined,
				callId: toolCallId,
				output: undefined,
				status: "running",
				toolName,
			});
		}
		this.emitLiveRunSnapshot(threadId, run);
	}

	private finishActiveRun(threadId: string, failure?: string, operationId?: string): void {
		const run = this.runsByOperation.get(operationId ?? "") ?? this.activeRuns.get(threadId);
		if (run === undefined) return;
		this.runsByOperation.delete(run.operationId);
		this.nativeJoinContexts.delete(run.operationId);
		if (this.activeRuns.get(threadId) === run) {
			const replacement = [...this.runsByOperation.values()]
				.filter((candidate) => this.operationToThread.get(candidate.operationId) === threadId)
				.at(-1);
			if (replacement === undefined) this.activeRuns.delete(threadId);
			else this.activeRuns.set(threadId, replacement);
		}
		if (this.options.onLiveRun !== undefined) {
			this.options.onLiveRun({
				...emptyLiveRunSnapshot(threadId, run.startedAtMs),
				...(failure === undefined ? {} : { failure }),
			});
		}
	}

	private emitLiveRunSnapshot(threadId: string, run: RunTrackState): void {
		const onLiveRun = this.options.onLiveRun;
		if (onLiveRun === undefined) return;
		onLiveRun({
			attempt: run.attempt,
			conversationId: threadId,
			draftTools: [...run.draftTools.values()].map((draft) => ({
				argumentsText: argumentsTextOf(draft.argumentsText),
				callId: draft.callId,
				toolName: draft.toolName,
			})),
			failure: run.failure,
			generationStartedAtMs: run.generationStartedAtMs,
			model: run.model,
			partialText: run.partialText.length === 0 ? undefined : run.partialText,
			partialThinking: run.partialThinking.length === 0 ? undefined : run.partialThinking,
			retry: undefined,
			runId: run.operationId,
			settled: false,
			startedAtMs: run.startedAtMs,
			tools: [...run.tools.values()],
			turns: run.turns,
		});
	}

	private async flushStreamLinesForRun(
		threadId: string,
		run: RunTrackState,
		partialText: string,
		generationIndex: number,
	): Promise<void> {
		const onNarration = this.options.onNarration;
		if (onNarration === undefined || this.closed) return;
		const policyState = await this.readPolicyState(threadId);
		if (!policyState.policy.pacing.streamingLineFlushEnabled) return;
		const kind = await this.safeReadConversationKind(threadId);
		if (kind === "workspace" || kind === "task" || kind === "plugin") return;
		const emojiPolicy = resolveOutboundEmojiPolicy(
			kind ?? "",
			policyState.policy.pacing.emojiPolicy,
		);
		const flushed = flushStreamLines({
			afterLine: run.streamFlushAfterLineByGen.get(generationIndex) ?? 0,
			enabled: true,
			emojiPolicy,
			partialText,
			repetitionRewriteEnabled:
				policyState.policy.humanization.repetitionRewriteEnabled ||
				policyState.policy.humanization.rhythmVarietyEnabled,
		});
		run.streamFlushAfterLineByGen.set(generationIndex, flushed.afterLine);
		for (const line of flushed.lines) {
			if (this.closed) return;
			await onNarration({
				conversationId: threadId,
				kind: "stream-line",
				narrationId: `stream:${run.operationId}:g${generationIndex}:${line.index}`,
				text: line.text,
				toolNames: [],
			});
		}
	}

	private async emitToolPreambleNarration(
		threadId: string,
		run: RunTrackState,
		callText: string,
		toolNames: readonly string[],
	): Promise<void> {
		const onNarration = this.options.onNarration;
		if (onNarration === undefined || this.closed) return;
		const policyState = await this.readPolicyState(threadId);
		const policy = policyState.policy;
		if (!policy.pacing.narrationEnabled || run.kind !== "chat") return;
		if (toolNames.length > 0 && toolNames.every((name) => isSilentBackgroundTool(name))) {
			return;
		}
		if (toolNames.some((name) => this.options.isDirectSendTool?.(name) === true)) {
			return;
		}
		if (this.options.hasDirectSend?.(threadId) === true) return;

		const raw = sanitizeOutboundMetaLeaks(callText).text.trim();
		const lurk = extractLurkMarker(raw);
		if (lurk.lurk || lurk.text.length === 0 || !isSubstantiveNarration(lurk.text)) return;

		const emojiPolicy = await this.effectiveEmojiPolicy(threadId, policy);
		const sanitized = sanitizeOutboundEmojiText(lurk.text, { policy: emojiPolicy });
		if (sanitized.becameEmpty || !isSubstantiveNarration(sanitized.text)) return;

		run.narrationRound += 1;
		const narrationId = `narration:${run.operationId}:${run.narrationRound}`;
		await Promise.resolve(
			onNarration({
				conversationId: threadId,
				kind: "tool-preamble",
				narrationId,
				text: sanitized.text,
				toolNames: [...toolNames],
			}),
		).catch(() => undefined);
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

	private async executeCompactionInSession(
		conversationId: string,
		sessionApi: {
			replaceTranscript: (
				messages: Array<ModelMessage>,
				options?: { compaction?: boolean },
			) => Promise<void>;
			transcript: () => Promise<Array<ModelMessage>>;
		},
		instructions?: string,
	): Promise<CompactConversationResult> {
		const messages = await sessionApi.transcript();
		const active = activeModelMessages(messages);
		if (active.length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}
		const previousSummary = previousSummaryFromModelMessages(messages);
		const transcript = chatTranscriptFromModelMessages(messages).trim();
		if (transcript.length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}

		let summary: string | undefined;
		let summarizeFailed = false;
		const summarize = this.options.contextProvider?.summarizeCompaction;
		if (summarize !== undefined) {
			const modelRef = await this.effectiveModelRefForThread(conversationId);
			try {
				summary = await summarize.call(this.options.contextProvider, {
					conversationId,
					...(instructions === undefined ? {} : { instructions }),
					model: modelRef,
					reason: "manual",
					transcript,
					...(previousSummary === undefined ? {} : { previousSummary }),
				});
			} catch {
				summarizeFailed = true;
			}
		}
		if (summarizeFailed) {
			const isChat = await this.options.contextProvider
				?.isChatConversation?.(conversationId)
				.catch(() => false);
			if (isChat === true) {
				return { compacted: false, entryId: null, submissionId: null };
			}
		}
		if (
			(summary === undefined || summary.trim().length === 0) &&
			this.options.contextProvider?.isChatConversation !== undefined
		) {
			const isChat = await this.options.contextProvider
				.isChatConversation(conversationId)
				.catch(() => false);
			if (!isChat) {
				try {
					const resolved = await this.resolveAdapterForThread(conversationId);
					const summarizer = conversationSummarizer({ adapter: resolved.adapter });
					const result = await summarizer(active, {
						...(previousSummary === undefined ? {} : { previousSummary }),
						threadId: conversationId,
					});
					const rawSummary = (typeof result === "string" ? result : result.summary).trim();
					if (rawSummary.length > 0) {
						summary = rawSummary;
					}
				} catch {
					// Fall through to deterministic baseline summary on workspace summarization failure.
				}
			}
		}
		if (summary === undefined || summary.trim().length === 0) {
			summary = fallbackBaselineSummary(previousSummary, transcript);
		}
		if (summary === undefined || summary.trim().length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}

		const summaryMessage: ModelMessage = {
			content: formatCompactionSummary(summary),
			role: "user",
		};
		const policyState = await this.readPolicyState(conversationId);
		const keepTokens = policyState.policy.compaction.keepRecentTokens;
		const kept: ModelMessage[] = [];
		let acc = 0;
		for (let i = active.length - 1; i >= 0; i -= 1) {
			const msg = active[i]!;
			if (extractCompactionSummaryFromMessage(msg) !== undefined) continue;
			const tokens = estimateModelMessageTokens(msg);
			if (acc + tokens > keepTokens && kept.length > 0) break;
			kept.unshift(msg);
			acc += tokens;
		}
		await sessionApi.replaceTranscript([summaryMessage, ...kept], { compaction: true });
		return {
			compacted: true,
			entryId: `compact:${Date.now()}`,
			submissionId: null,
		};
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
	}

	private async readStoredBaseline(conversationId: string): Promise<string | undefined> {
		const raw = await this.metadata.get(NS_META, `baseline:${conversationId}`).catch(() => null);
		if (typeof raw !== "string") return undefined;
		const trimmed = raw.trim();
		return trimmed.length === 0 ? undefined : trimmed;
	}

	async seedBaseline(
		conversationId: string,
		summary: string,
	): Promise<SeedConversationBaselineResult> {
		const trimmed = summary.trim();
		if (trimmed.length === 0) return { method: "none", seeded: false, summaryChars: 0 };
		await this.resetConversation(conversationId, formatCompactionSummary(trimmed));
		return { method: "carry-forward", seeded: true, summaryChars: trimmed.length };
	}

	async seedConversationBaseline(
		targetConversationId: string,
		sourceConversationId: string,
		options: {
			readonly carryForwardPreviousSummary?: boolean;
			readonly instructions?: string;
		} = {},
	): Promise<SeedConversationBaselineResult> {
		const sourceSession = await this.openSession(sourceConversationId).catch(() => undefined);
		if (sourceSession === undefined) return { method: "none", seeded: false, summaryChars: 0 };
		const messages = await sourceSession.transcript().catch(() => []);
		const previousSummary =
			options.carryForwardPreviousSummary === false
				? undefined
				: (previousSummaryFromModelMessages(messages) ??
					(await this.readStoredBaseline(sourceConversationId)));
		const transcript = chatTranscriptFromModelMessages(messages).trim();

		if (transcript.length === 0) {
			if (previousSummary !== undefined && previousSummary.length > 0) {
				await this.resetConversation(
					targetConversationId,
					formatCompactionSummary(previousSummary),
				);
				return {
					method: "carry-forward",
					seeded: true,
					summaryChars: previousSummary.length,
				};
			}
			return { method: "none", seeded: false, summaryChars: 0 };
		}

		const summarize = this.options.contextProvider?.summarizeCompaction;
		if (summarize !== undefined) {
			try {
				const modelRef = await this.effectiveModelRefForThread(sourceConversationId);
				const instructions = options.instructions?.trim();
				const summary = await summarize.call(this.options.contextProvider, {
					conversationId: sourceConversationId,
					...(instructions === undefined || instructions.length === 0 ? {} : { instructions }),
					model: modelRef,
					reason: "manual",
					transcript,
					...(previousSummary === undefined ? {} : { previousSummary }),
				});
				const trimmed = summary?.trim();
				if (trimmed !== undefined && trimmed.length > 0) {
					await this.resetConversation(targetConversationId, formatCompactionSummary(trimmed));
					return { method: "llm", seeded: true, summaryChars: trimmed.length };
				}
			} catch (error) {
				this.logger.warn("Baseline compaction summary failed; falling back to excerpt", {
					error: error instanceof Error ? error.message : String(error),
					sourceConversationId,
					targetConversationId,
				});
			}
		}

		const fallback = fallbackBaselineSummary(previousSummary, transcript);
		if (fallback === undefined || fallback.length === 0) {
			return { method: "none", seeded: false, summaryChars: 0 };
		}
		await this.resetConversation(targetConversationId, formatCompactionSummary(fallback));
		return { method: "fallback", seeded: true, summaryChars: fallback.length };
	}

	async readBaselineSummary(conversationId: string): Promise<string | null> {
		const session = await this.openSession(conversationId).catch(() => undefined);
		const messages =
			session === undefined ? [] : await session.transcript().catch(() => [] as ModelMessage[]);
		return (
			previousSummaryFromModelMessages(messages) ??
			(await this.readStoredBaseline(conversationId)) ??
			null
		);
	}

	async interruptConversation(conversationId: string, _reason?: string): Promise<boolean> {
		const working = await this.isConversationWorking(conversationId);
		await this.abortConversation(conversationId);
		return working;
	}

	async abortConversation(conversationId: string): Promise<void> {
		this.clearActivityTimer(conversationId);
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
		this.finishActiveRun(conversationId);
	}

	async disposeConversation(conversationId: string): Promise<void> {
		this.clearActivityTimer(conversationId);
		this.clearBusyHold(conversationId);
		this.activeSubmissions.delete(conversationId);
		this.activityFlushes.delete(conversationId);
		this.interruptTimes.delete(conversationId);
		this.discoveredToolsByThread.delete(conversationId);
		this.turnContextSnapshots.delete(conversationId);
		await this.abortConversation(conversationId).catch(() => undefined);
		const session = this.conversationSessions.get(conversationId);
		if (session !== undefined) {
			this.conversationSessions.delete(conversationId);
			await session.close().catch(() => undefined);
		}
	}

	async inspectContext(
		conversationId: string,
		options?: InspectConversationContextOptions,
	): Promise<ConversationContextInspection> {
		const inspected = await this.inspectConversationContext(conversationId, options);
		if (inspected !== undefined) return inspected;
		const modelRef = this.defaultModelRef;
		return {
			autocompact: {
				backgroundTokens: 0,
				bufferTokens: 0,
				enabled: false,
				keepRecentTokens: 0,
			},
			baselineSummary: null,
			categories: {
				memoriesTokens: 0,
				messagesTokens: 0,
				otherSystemTokens: 0,
				personaTokens: 0,
				policyTokens: 0,
				toolsTokens: 0,
				turnContextTokens: 0,
			},
			compacted: false,
			contextWindow: DEFAULT_CONTEXT_WINDOW,
			deferredToolsTokens: 0,
			freeSpaceTokens: DEFAULT_CONTEXT_WINDOW,
			measuredUsageTokens: null,
			messageCount: 0,
			model: modelRef,
			sections: [],
			tokenSource: "estimated",
			tools: [],
			usedPercent: 0,
			usedTokens: 0,
		};
	}

	async inspectConversationContext(
		conversationId: string,
		options: InspectConversationContextOptions = {},
	): Promise<ConversationContextInspection | undefined> {
		const exists = await this.metadata.get(NS_META, `exists:${conversationId}`);
		const sessionEntry = await this.persistence.stores.sessions
			?.get({ threadId: conversationId })
			.catch(() => undefined);
		if (
			exists !== true &&
			sessionEntry === undefined &&
			!this.conversationSessions.has(conversationId)
		) {
			return undefined;
		}

		const session = await this.openSession(conversationId);
		const [messages, policyState, access, settings, kind] = await Promise.all([
			session.transcript().catch(() => [] as ModelMessage[]),
			this.readPolicyState(conversationId),
			this.readToolAccessState(conversationId),
			this.safeThreadSettings(conversationId),
			this.safeReadConversationKind(conversationId),
		]);
		const modelRef = await this.effectiveModelRefForThread(conversationId);
		const resolvedPiModel = this.modelPort?.models.getModel(modelRef.providerId, modelRef.modelId);
		const contextWindow = resolvedPiModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

		const comp = policyState.policy.compaction;
		const reserveTokens =
			comp.triggerTokens > 0 && contextWindow > 0
				? Math.max(MIN_COMPACTION_RESERVE_TOKENS, contextWindow - comp.triggerTokens)
				: comp.reserveTokens;
		const bufferTokens = comp.enabled
			? Math.min(reserveTokens, contextWindow > 0 ? contextWindow : reserveTokens)
			: 0;

		const { deferred, offered } = this.toolCatalog.inspectForThread(
			access,
			options.omittedTools,
			kind === "workspace" ? "workspace" : "chat",
		);
		const toolsTokens = offered.length === 0 ? 0 : estimateTextTokens(JSON.stringify(offered));
		const deferredToolsTokens =
			deferred.length === 0 ? 0 : estimateTextTokens(JSON.stringify(deferred));
		const toolItems = [
			...offered.map((item) => ({
				deferred: false,
				description: item.description,
				name: item.name,
				tokens: estimateTextTokens(JSON.stringify(item)),
			})),
			...deferred.map((item) => ({
				deferred: true,
				description: item.description,
				name: item.name,
				tokens: estimateTextTokens(JSON.stringify(item)),
			})),
		];

		const sectionItems: { key: string; text: string; tokens: number }[] = [];
		let personaTokens = 0;
		let policyTokens = 0;
		let memoriesTokens = 0;
		let turnContextTokens = 0;
		let otherSystemTokens = 0;

		const provider = this.options.contextProvider;
		if (provider !== undefined) {
			const [systemRaw, personaRaw, policyRaw, turnRaw] = await Promise.all([
				provider.renderSystem?.(conversationId).catch(() => undefined),
				provider.renderPersona(conversationId).catch(() => undefined),
				provider.renderPolicy?.(conversationId).catch(() => undefined),
				this.turnContextSnapshots.get(conversationId) !== undefined
					? Promise.resolve(this.turnContextSnapshots.get(conversationId)?.sections)
					: provider
							.renderTurnContext?.({
								conversationId,
								inputs: [],
								nowMs: Date.now(),
								triggers: [],
							})
							.catch(() => undefined),
			]);
			const addSection = (key: string, value: string | undefined) => {
				if (value === undefined || value.trim().length === 0) return;
				const text = `<${key}>\n${value}\n</${key}>`;
				const tokens = estimateTextTokens(text);
				if (tokens <= 0) return;
				sectionItems.push({ key, text, tokens });
				if (key === PERSONA_SECTION_KEY) personaTokens += tokens;
				else if (key === POLICY_SECTION_KEY) policyTokens += tokens;
				else otherSystemTokens += tokens;
			};
			addSection(SYSTEM_SECTION_KEY, systemRaw);
			addSection(PERSONA_SECTION_KEY, personaRaw);
			addSection(POLICY_SECTION_KEY, policyRaw);
			if (turnRaw !== undefined && turnRaw.length > 0) {
				turnContextTokens += estimateTextTokens(`<${TURN_CONTEXT_TAG}>\n</${TURN_CONTEXT_TAG}>`);
				for (const entry of turnRaw) {
					const block = renderTurnContextBlock([entry]);
					if (block === undefined) continue;
					const tokens = estimateTextTokens(block);
					const key = `${TURN_CONTEXT_SECTION_PREFIX}${entry.key}`;
					sectionItems.push({ key, text: block, tokens });
					if (entry.key === TURN_MEMORIES_KEY) memoriesTokens += tokens;
					else turnContextTokens += tokens;
				}
			}
		}

		if (settings?.instructions !== undefined && settings.instructions.trim().length > 0) {
			const text = `<instructions>\n${settings.instructions}\n</instructions>`;
			const tokens = estimateTextTokens(text);
			sectionItems.push({ key: "instructions", text, tokens });
			otherSystemTokens += tokens;
		}

		const active = activeModelMessages(messages);
		const messageBaseline = previousSummaryFromModelMessages(messages);
		const storedBaseline =
			messageBaseline === undefined ? await this.readStoredBaseline(conversationId) : undefined;
		const baselineSummary = messageBaseline ?? storedBaseline ?? null;
		const hasStoredBaselineOnly =
			active.length === 0 && messageBaseline === undefined && storedBaseline !== undefined;
		const messagesTokens =
			active.reduce((sum, msg) => sum + estimateModelMessageTokens(msg), 0) +
			(hasStoredBaselineOnly ? estimateTextTokens(formatCompactionSummary(storedBaseline)) : 0);
		const usedTokens =
			toolsTokens +
			personaTokens +
			policyTokens +
			memoriesTokens +
			turnContextTokens +
			otherSystemTokens +
			messagesTokens;
		const freeSpaceTokens =
			contextWindow > 0 ? Math.max(0, contextWindow - usedTokens - bufferTokens) : 0;
		const usedPercent = contextWindow > 0 ? Math.min(100, (usedTokens / contextWindow) * 100) : 0;

		return {
			autocompact: {
				backgroundTokens: comp.backgroundTokens,
				bufferTokens,
				enabled: comp.enabled,
				keepRecentTokens: comp.keepRecentTokens,
			},
			baselineSummary,
			categories: {
				memoriesTokens,
				messagesTokens,
				otherSystemTokens,
				personaTokens,
				policyTokens,
				toolsTokens,
				turnContextTokens,
			},
			compacted: baselineSummary !== null,
			contextWindow,
			deferredToolsTokens,
			freeSpaceTokens,
			measuredUsageTokens: null,
			messageCount: active.length + (hasStoredBaselineOnly ? 1 : 0),
			model: modelRef,
			sections: sectionItems,
			tokenSource: "estimated",
			tools: toolItems,
			usedPercent,
			usedTokens,
		};
	}

	async conversationActivity(
		conversationId: string,
	): Promise<{ busy: boolean; pendingSubmissions: number } | undefined> {
		if (this.activeRuns.has(conversationId) || this.activeSubmissions.has(conversationId)) {
			const session = this.conversationSessions.get(conversationId);
			const queued = session?.snapshot().queuedTurns ?? 0;
			return { busy: true, pendingSubmissions: queued };
		}
		const session = this.conversationSessions.get(conversationId);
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
		const window = (await this.metadata.get(
			NS_WINDOW,
			conversationId,
		)) as ActivityWindowState | null;
		if (window === null || window.status !== "collecting" || window.envelopes.length === 0) {
			return;
		}
		const policyState = await this.readPolicyState(conversationId);
		const latest = envelopeObservedAtMs(window.envelopes.at(-1)) ?? window.openedAtMs;
		const remainingMs = policyState.policy.pacing.burstSettleMs - (Date.now() - latest);
		this.scheduleActivityFlush(conversationId, Math.max(0, remainingMs));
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
		await withConversationLock(
			conversationId,
			async () => {
				let existing: ThreadToolAccessState | null = null;
				try {
					existing = (await this.metadata.get(
						NS_TOOLS,
						conversationId,
					)) as ThreadToolAccessState | null;
				} catch {
					existing = this.toolAccessCache.get(conversationId) ?? null;
				}
				if (existing === null) {
					existing = this.toolAccessCache.get(conversationId) ?? null;
				}
				const next: ThreadToolAccessState = {
					...(existing?.allowlist === undefined ? {} : { allowlist: existing.allowlist }),
					...(existing?.discovered === undefined ? {} : { discovered: existing.discovered }),
					removed: [...options.remove],
				};
				this.toolAccessCache.set(conversationId, next);
				await this.metadata.set(NS_TOOLS, conversationId, next);
			},
			this.executionLock,
		);
	}

	modelToolNamesNotForSurface(surface: "chat" | "coding"): readonly string[] {
		return this.toolCatalog.modelToolNamesNotForSurface(surface);
	}

	async setModelToolAllowlist(
		conversationId: string,
		allowedNames: readonly string[],
	): Promise<void> {
		await withConversationLock(
			conversationId,
			async () => {
				let existing: ThreadToolAccessState | null = null;
				try {
					existing = (await this.metadata.get(
						NS_TOOLS,
						conversationId,
					)) as ThreadToolAccessState | null;
				} catch {
					existing = this.toolAccessCache.get(conversationId) ?? null;
				}
				if (existing === null) {
					existing = this.toolAccessCache.get(conversationId) ?? null;
				}
				const next: ThreadToolAccessState = {
					allowlist: [...allowedNames],
					...(existing?.discovered === undefined ? {} : { discovered: existing.discovered }),
				};
				this.toolAccessCache.set(conversationId, next);
				await this.metadata.set(NS_TOOLS, conversationId, next);
			},
			this.executionLock,
		);
	}

	installExtensions(next: readonly Extension[]): void {
		this.toolCatalog.replaceLegacyExtensions(next);
	}

	rawTools(): readonly RawHostToolInfo[] {
		return this.toolCatalog.rawTools();
	}

	async shutdown(options?: { readonly recoverable?: boolean | undefined }): Promise<void> {
		await this.close(options);
	}

	async close(options?: { readonly recoverable?: boolean | undefined }): Promise<void> {
		this.closed = true;
		for (const scheduled of this.activityTimers.values()) clearTimeout(scheduled.timer);
		this.activityTimers.clear();
		for (const hold of this.busyHolds.values()) {
			if (hold.timer !== undefined) clearTimeout(hold.timer);
		}
		this.busyHolds.clear();
		await Promise.allSettled(Array.from(this.pendingFlushes));
		await this.harnessHost.close({ recoverable: options?.recoverable === true });
		await Promise.allSettled(Array.from(this.submissionWaiters.values()));
		await waitForPendingTransactions();
		this.conversationSessions.clear();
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

	private async readToolAccessState(
		conversationId: string,
		extraDiscovered: readonly string[] = [],
	): Promise<ThreadToolAccessState> {
		let stored: ThreadToolAccessState | null = null;
		try {
			stored = (await this.metadata.get(NS_TOOLS, conversationId)) as ThreadToolAccessState | null;
		} catch {
			stored = this.toolAccessCache.get(conversationId) ?? null;
		}
		if (stored === null) {
			stored = this.toolAccessCache.get(conversationId) ?? null;
		} else {
			this.toolAccessCache.set(conversationId, stored);
		}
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
		let mem = this.discoveredToolsByThread.get(conversationId);
		if (mem === undefined) {
			mem = new Set();
			this.discoveredToolsByThread.set(conversationId, mem);
		}
		for (const name of names) mem.add(name);
		const existing = (await this.metadata.get(
			NS_TOOLS,
			conversationId,
		)) as ThreadToolAccessState | null;
		const merged = new Set([...(existing?.discovered ?? []), ...mem]);
		await this.metadata.set(NS_TOOLS, conversationId, {
			...(existing?.allowlist === undefined ? {} : { allowlist: existing.allowlist }),
			discovered: [...merged],
			...(existing?.removed === undefined ? {} : { removed: existing.removed }),
		} satisfies ThreadToolAccessState);
	}

	private scanDiscoveredToolsFromMessages(
		conversationId: string,
		messages: readonly ModelMessage[],
	): string[] {
		const searchCallIds = new Set<string>();
		for (const msg of messages) {
			if (msg.role !== "assistant" || msg.toolCalls === undefined) continue;
			for (const call of msg.toolCalls) {
				if (call.function.name === "tool_search") searchCallIds.add(call.id);
			}
		}
		if (searchCallIds.size === 0) return [];
		const discovered: string[] = [];
		for (const msg of messages) {
			if (
				msg.role !== "tool" ||
				msg.toolCallId === undefined ||
				!searchCallIds.has(msg.toolCallId)
			) {
				continue;
			}
			try {
				const parsed = JSON.parse(modelMessageText(msg)) as { tools?: unknown };
				if (Array.isArray(parsed.tools)) {
					for (const item of parsed.tools) {
						if (
							typeof item === "object" &&
							item !== null &&
							"name" in item &&
							typeof (item as { name: unknown }).name === "string"
						) {
							discovered.push((item as { name: string }).name);
						}
					}
				}
			} catch {}
		}
		if (discovered.length > 0) {
			let mem = this.discoveredToolsByThread.get(conversationId);
			if (mem === undefined) {
				mem = new Set();
				this.discoveredToolsByThread.set(conversationId, mem);
			}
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
			const session = this.conversationSessions.get(threadId);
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

	private mergeNativeModelContext(
		providerMessages: readonly ModelMessage[],
		modelMessages: readonly ModelMessage[],
	): ModelMessage[] {
		const known = new Set(providerMessages.map((message) => message.id));
		const hasNewContext = modelMessages.some(
			(message, index) => message.id !== providerMessages[index]?.id,
		);
		if (!hasNewContext) return [...providerMessages];
		const missing = modelMessages.filter((message) => !known.has(message.id));
		const lastProviderMessage = providerMessages.at(-1);
		const lastModelIndex = modelMessages.findLastIndex(
			(message) =>
				message.id !== undefined &&
				lastProviderMessage?.id !== undefined &&
				message.id === lastProviderMessage.id,
		);
		if (lastModelIndex < 0) return [...providerMessages, ...missing];
		return [...modelMessages.slice(0, lastModelIndex + 1), ...providerMessages.slice(0, -1)];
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

	private async resolveTurnContextSnapshot(
		threadId: string,
		operationId: string,
		provider: ContextPromptProvider,
		inputs: readonly TurnContextInput[],
		triggers: readonly TurnTrigger[],
		nativeEnvelopeIds: readonly string[] = [],
	): Promise<TurnContextSnapshot | undefined> {
		if (provider.renderTurnContext === undefined) return undefined;
		const cacheKey = `${threadId}:${operationId}`;
		if (provider.refreshTurnContext !== true) {
			const cached = this.turnContextSnapshots.get(cacheKey);
			if (cached !== undefined) return cached;
		}
		try {
			const nowMs = Date.now();
			const sections = await provider.renderTurnContext({
				conversationId: threadId,
				inputs,
				nativeEnvelopeIds,
				nowMs,
				triggers,
			});
			const snapshot: TurnContextSnapshot = {
				renderedAtMs: nowMs,
				sections: sections.map((entry) => ({ key: entry.key, text: entry.text })),
			};
			this.turnContextSnapshots.set(threadId, snapshot);
			this.turnContextSnapshots.set(cacheKey, snapshot);
			return snapshot;
		} catch {
			return undefined;
		}
	}

	private injectTurnContextMessage(
		messages: readonly ModelMessage[],
		block: string,
	): ModelMessage[] {
		let index = messages.length;
		while (index > 0) {
			const previous = messages[index - 1];
			if (previous === undefined) break;
			if (previous.role === "assistant" && (previous.toolCalls?.length ?? 0) === 0) break;
			index -= 1;
		}
		while (index < messages.length && messages[index]?.role !== "user") index += 1;
		if (index >= messages.length) index = messages.length;
		const ephemeralMsg: ModelMessage = { content: block, role: "user" };
		return [...messages.slice(0, index), ephemeralMsg, ...messages.slice(index)];
	}

	private async isConversationWorking(conversationId: string): Promise<boolean> {
		if (this.activeRuns.has(conversationId) || this.activeSubmissions.has(conversationId)) {
			return true;
		}
		const session = this.conversationSessions.get(conversationId);
		if (session === undefined) return false;
		return session.snapshot().status === "running";
	}

	private async arbitrateBusy(
		conversationId: string,
		envelopes: readonly StoredEnvelope[],
		policy: ConversationPolicy,
	): Promise<BusyArbitrationResult | undefined> {
		const arbiter = this.options.busyArbiter;
		if (arbiter === undefined) return undefined;
		const activeRun = this.activeRuns.get(conversationId);
		const input = {
			conversationId,
			partialAnswer: activeRun?.partialText ?? "",
			pendingText: this.envelopesForArbitration(envelopes),
			policy,
			runAgeMs: Date.now() - (this.activeRunSince(conversationId) ?? Date.now()),
			runningRequest: activeRun?.runningRequest ?? "",
			toolsActive: (activeRun?.tools.size ?? 0) > 0,
			turns: activeRun?.turns ?? 0,
		};
		return withTimeout(
			Promise.resolve()
				.then(() => arbiter(input))
				.catch(() => undefined),
			Math.max(100, policy.sidechat.timeoutMs) + 250,
			undefined,
		);
	}

	private async abortWorkingRun(conversationId: string): Promise<boolean> {
		const session = await this.openSession(conversationId).catch(() => undefined);
		if (session === undefined) return false;
		try {
			await session.cancel();
			await session.whenIdle({ signal: AbortSignal.timeout(5_000) });
			return true;
		} catch {
			return false;
		}
	}

	private holdBusyWindow(
		conversationId: string,
		envelopeCount: number,
		nowMs: number,
		policy: ConversationPolicy,
	): void {
		const existing = this.busyHolds.get(conversationId);
		if (existing !== undefined) {
			existing.envelopeCount = envelopeCount;
			existing.updatedAt = nowMs;
			return;
		}
		const hold: {
			envelopeCount: number;
			since: number;
			timer?: ReturnType<typeof setTimeout>;
			updatedAt: number;
		} = { envelopeCount, since: nowMs, updatedAt: nowMs };
		this.busyHolds.set(conversationId, hold);
		const timer = setTimeout(() => {
			if (this.closed || this.busyHolds.get(conversationId) !== hold) return;
			this.scheduleActivityFlush(conversationId, 0);
		}, policy.sidechat.maxHoldMs);
		timer.unref?.();
		hold.timer = timer;

		const session = this.conversationSessions.get(conversationId);
		if (session !== undefined) {
			void session
				.whenIdle()
				.then(() => {
					if (this.closed || this.busyHolds.get(conversationId) !== hold) return;
					this.busyHolds.delete(conversationId);
					this.scheduleActivityFlush(conversationId, 0);
				})
				.catch(() => undefined);
		}
	}

	private clearBusyHold(conversationId: string): void {
		const hold = this.busyHolds.get(conversationId);
		if (hold?.timer !== undefined) clearTimeout(hold.timer);
		this.busyHolds.delete(conversationId);
	}

	private canInterrupt(conversationId: string, limit: number, nowMs: number): boolean {
		if (limit <= 0) return false;
		const recent = (this.interruptTimes.get(conversationId) ?? []).filter(
			(ts) => nowMs - ts < 60_000,
		);
		this.interruptTimes.set(conversationId, recent);
		return recent.length < limit;
	}

	private recordInterrupt(conversationId: string, nowMs: number): void {
		const recent = (this.interruptTimes.get(conversationId) ?? []).filter(
			(ts) => nowMs - ts < 60_000,
		);
		recent.push(nowMs);
		this.interruptTimes.set(conversationId, recent);
	}

	private trackSubmission(conversationId: string, requestId: string): void {
		const map = this.activeSubmissions.get(conversationId) ?? new Map();
		map.set(requestId, { startedAtMs: Date.now() });
		this.activeSubmissions.set(conversationId, map);
	}

	private untrackSubmission(conversationId: string, requestId: string): void {
		const map = this.activeSubmissions.get(conversationId);
		if (map === undefined) return;
		map.delete(requestId);
		if (map.size === 0) this.activeSubmissions.delete(conversationId);
	}

	private activeRunSince(conversationId: string): number | undefined {
		const map = this.activeSubmissions.get(conversationId);
		if (map === undefined || map.size === 0) return undefined;
		let earliest: number | undefined;
		for (const item of map.values()) {
			if (earliest === undefined || item.startedAtMs < earliest) earliest = item.startedAtMs;
		}
		return earliest;
	}

	private settleAdmittedSubmission(
		conversationId: string,
		submissionRequestId: string | undefined,
		preserveReplyState?: boolean,
	): void {
		if (submissionRequestId === undefined) return;
		try {
			this.options.onSubmissionSettled?.({
				conversationId,
				...(preserveReplyState === true ? { preserveReplyState: true } : {}),
				submissionRequestId,
			});
		} catch (error) {
			if (this.closed) return;
			this.logger.error("Failed to settle admitted submission", {
				conversationId,
				error,
				submissionRequestId,
			});
		}
	}

	private emitActivityEvent(event: ActivityWindowEvent): void {
		try {
			this.options.onActivityEvent?.(event);
		} catch (error) {
			this.logger.error("Activity event callback failed", {
				activityId: event.activityId,
				conversationId: event.conversationId,
				error,
				type: event.type,
			});
		}
	}

	private get turnFormat(): TurnFormatOptions {
		return this.options.timeZone === undefined ? {} : { timeZone: this.options.timeZone };
	}

	private envelopeToText(envelope: MessageEnvelope): string {
		return messagePartsText(envelope.parts);
	}

	private envelopesToText(envelopes: readonly StoredEnvelope[]): string {
		const attached = [
			...new Set(
				envelopes
					.map((env) => env.attachedContext)
					.filter((value): value is string => typeof value === "string" && value.length > 0),
			),
		];
		const text = envelopes
			.map((envelope) => {
				const parts = Array.isArray(envelope.parts) ? envelope.parts : [];
				const content = parts
					.map((part) => {
						const parsed = messagePartSchema.safeParse(part);
						if (parsed.success) return messagePartModelText(parsed.data);
						return typeof part === "object" && part !== null && "type" in part
							? `[${String((part as { type: unknown }).type)}]`
							: "";
					})
					.filter(Boolean)
					.join(" ");
				return formatEnvelopeLine(
					envelope as unknown as RenderableEnvelope,
					content,
					this.turnFormat,
				);
			})
			.join("\n");
		return attached.length === 0 ? text : `${attached.join("\n\n")}\n\n${text}`;
	}

	private async envelopesToUserInput(
		envelopes: readonly StoredEnvelope[],
		adapter: AnyTextAdapter,
	): Promise<UserInput> {
		const resolve = this.options.resolveImage;
		const acceptsImages = adapter.inputModalities?.includes("image") === true;
		if (resolve === undefined || !acceptsImages) {
			return this.envelopesToText(envelopes);
		}

		const contentParts: ContentPart[] = [];
		const attached = [
			...new Set(
				envelopes
					.map((env) => env.attachedContext)
					.filter((value): value is string => typeof value === "string" && value.length > 0),
			),
		];
		if (attached.length > 0) {
			contentParts.push({ content: attached.join("\n\n"), type: "text" });
		}

		let sawMedia = false;
		for (const envelope of envelopes) {
			let textParts: string[] = [
				`${envelopeHeader(envelope as unknown as RenderableEnvelope, this.turnFormat)}:`,
			];
			const flushText = () => {
				const text = applyMentionLabels(
					textParts.join(" ").trim(),
					(envelope as unknown as RenderableEnvelope).mentions,
				);
				if (text.length > 0) contentParts.push({ content: text, type: "text" });
				textParts = [];
			};
			const parts = Array.isArray(envelope.parts) ? envelope.parts : [];
			for (const part of parts) {
				const parsed = messagePartSchema.safeParse(part);
				if (!parsed.success) {
					if (typeof part === "object" && part !== null && "type" in part) {
						textParts.push(`[${String((part as { type: unknown }).type)}]`);
					}
					continue;
				}
				const messagePart = parsed.data;
				if (messagePart.type !== "image" && messagePart.type !== "sticker") {
					textParts.push(messagePartModelText(messagePart));
					continue;
				}
				sawMedia = true;
				let resolved: { data: string; mimeType: string } | undefined;
				try {
					resolved = await resolve(messagePart);
				} catch {}
				if (resolved === undefined) {
					textParts.push(
						messagePart.type === "sticker" && messagePart.channelRef?.startsWith("face:") === true
							? messagePartText(messagePart)
							: `[${messagePart.type} unavailable${messagePart.mediaId === undefined ? "" : ` mediaId=${messagePart.mediaId}`}]`,
					);
					continue;
				}
				if (messagePart.mediaId !== undefined) {
					textParts.push(`[${messagePart.type} mediaId=${messagePart.mediaId}]`);
				}
				flushText();
				contentParts.push({
					source: {
						mimeType: resolved.mimeType,
						type: "data",
						value: resolved.data,
					},
					type: "image",
				});
			}
			flushText();
		}
		return sawMedia ? contentParts : this.envelopesToText(envelopes);
	}

	private envelopesForArbitration(envelopes: readonly StoredEnvelope[]): string {
		return envelopes
			.map((envelope) => {
				const parts = Array.isArray(envelope.parts) ? envelope.parts : [];
				const content = parts
					.map((part) => {
						const parsed = messagePartSchema.safeParse(part);
						return parsed.success ? messagePartText(parsed.data) : "";
					})
					.filter((value) => value.length > 0)
					.join(" ");
				const sender = envelope.sender?.displayName ?? "Unknown";
				return `${sender}: ${content}`;
			})
			.join("\n");
	}

	private envelopeTrigger(envelope: StoredEnvelope): TurnTrigger | undefined {
		const turn = envelope.turnContext;
		if (turn === undefined) return undefined;
		if (
			turn.classification === undefined &&
			turn.cue === undefined &&
			turn.promptHooks === undefined
		) {
			return undefined;
		}
		return {
			...(turn.classification === undefined ? {} : { classification: turn.classification }),
			...(turn.cue === undefined ? {} : { cue: turn.cue }),
			...(turn.promptHooks === undefined ? {} : { promptHooks: turn.promptHooks }),
		};
	}

	private envelopeTurnInput(envelope: StoredEnvelope): TurnContextInput | undefined {
		const envelopeId = envelope.id.length > 0 ? envelope.id : undefined;
		const rawPlatformId = envelope.source.messageId;
		const platformMessageId =
			typeof rawPlatformId === "string" || typeof rawPlatformId === "number"
				? String(rawPlatformId)
				: undefined;
		const parts = Array.isArray((envelope as unknown as { parts?: unknown }).parts)
			? (envelope as unknown as { parts: unknown[] }).parts
			: [];
		const text = parts
			.flatMap((part) => {
				if (
					typeof part === "object" &&
					part !== null &&
					"type" in part &&
					(part as { type: unknown }).type === "text" &&
					"text" in part &&
					typeof (part as { text: unknown }).text === "string"
				) {
					return [(part as { text: string }).text];
				}
				return [];
			})
			.join("\n")
			.trim();
		if (envelopeId === undefined && platformMessageId === undefined) return undefined;
		return {
			...(envelopeId === undefined ? {} : { envelopeId }),
			...(platformMessageId === undefined ? {} : { platformMessageId }),
			...(text.length === 0 ? {} : { text }),
		};
	}

	private toStoredEnvelope(
		envelope: MessageEnvelope,
		input: Pick<AppendConversationInput, "attachedContext" | "turnContext">,
	): StoredEnvelope {
		const stored = JSON.parse(JSON.stringify(envelope)) as StoredEnvelope;
		const turn = input.turnContext;
		if (turn !== undefined) {
			const turnContext: NonNullable<StoredEnvelope["turnContext"]> = {};
			if (turn.classification !== undefined) turnContext.classification = turn.classification;
			if (turn.cue !== undefined && turn.cue.trim().length > 0) turnContext.cue = turn.cue;
			if (turn.promptHooks !== undefined && turn.promptHooks.trim().length > 0) {
				turnContext.promptHooks = turn.promptHooks;
			}
			if (Object.keys(turnContext).length > 0) stored.turnContext = turnContext;
		}
		if (input.attachedContext !== undefined && input.attachedContext.trim().length > 0) {
			stored.attachedContext = input.attachedContext;
		}
		return stored;
	}
}
