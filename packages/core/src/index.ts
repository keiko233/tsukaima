import type { ConversationPacingPolicy } from "@tsukaima/contracts";

type ActivityWindowLikePolicy = {
	readonly maxMessages?: number;
	readonly windowMs?: number;
	readonly burstSettleMs?: number;
	readonly burstMaxWaitMs?: number;
};

/**
 * Decide whether an activity window should submit. Legacy `windowMs` maps to the idle settle
 * window, while `burstMaxWaitMs` bounds the total time since the first message so a continuous
 * stream cannot postpone the model forever. `latestMessageAtMs` defaults to the first message,
 * preserving the legacy two-argument behavior where `windowMs` counted from the window opening.
 */
export function shouldCloseActivityWindow(
	firstMessageAtMs: number,
	candidateAtMs: number,
	policy: ActivityWindowLikePolicy = {
		maxMessages: 20,
		windowMs: 8_000,
	},
	latestMessageAtMs: number = firstMessageAtMs,
): boolean {
	const settleMs = policy.burstSettleMs ?? policy.windowMs ?? 8_000;
	const maxWaitMs = policy.burstMaxWaitMs ?? settleMs;
	const settledForMs = candidateAtMs - latestMessageAtMs;
	const elapsedMs = candidateAtMs - firstMessageAtMs;
	return settledForMs >= settleMs || elapsedMs >= maxWaitMs;
}

/** Convert a pacing policy into the fields consumed by {@link shouldCloseActivityWindow}. */
export function activityWindowPacing(
	pacing: ConversationPacingPolicy,
): Required<Pick<ConversationPacingPolicy, "burstMaxWaitMs" | "burstSettleMs">> {
	return {
		burstMaxWaitMs: pacing.burstMaxWaitMs,
		burstSettleMs: pacing.burstSettleMs,
	};
}

import type { ToolRegistration } from "./model-types.ts";
export {
	BACKGROUND_CONTEXT,
	TOOL_SEARCH_TOOL_NAME,
	collapseSystemMessages,
	contentText,
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	estimateTextTokens,
	getSystemMessageText,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type ChordContext,
	type CompactionReason,
	type ConversationId,
	type EntryId,
	type EntryRecord,
	type Extension as DurableExtension,
	type HookApi,
	type ImageContent,
	type JsonObject,
	type JsonValue,
	type Message,
	type Model,
	type ModelContext,
	type ModelProvider,
	type ModelThinkingLevel,
	type Models,
	type ProviderStreams,
	type SimpleStreamOptions,
	type StopReason,
	type SystemMessage,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type ToolRegistration,
	type ToolResultMessage,
	type UserMessage,
	type Usage,
} from "./model-types.ts";
/** Tool registration plus the Tsukaima surface that may offer it. */
export type DurableToolRegistration = ToolRegistration & {
	readonly surface?: "chat" | "coding" | "both";
};
export {
	type BusyArbiter,
	type BusyArbitrationDecision,
	type BusyArbitrationInput,
	type BusyArbitrationResult,
} from "./busy-arbiter.ts";
export {
	CONTEXT_EXTENSION_NAME,
	PERSONA_SECTION_KEY,
	POLICY_SECTION_KEY,
	SYSTEM_SECTION_KEY,
	TURN_CONTEXT_MEMO,
	TURN_CONTEXT_SECTION_PREFIX,
	TURN_CONTEXT_TAG,
	TURN_MEMORIES_KEY,
	chatCompactionTranscript,
	collectRunInputs,
	collectRunTriggers,
	createContextExtension,
	fallbackBaselineSummary,
	formatCompactionSummary,
	injectTurnContext,
	previousCompactionSummary,
	renderTurnContextBlock,
	turnContextCacheKey,
	type ChatCompactionRequest,
	type ContextExtensionOptions,
	type ContextPromptProvider,
	type RunInputScanOptions,
	type TurnContextInput,
	type TurnContextRequest,
	type TurnContextSection,
	type TurnContextSnapshot,
	type TurnTrigger,
} from "./context.ts";
export {
	applyMentionLabels,
	envelopeHeader,
	envelopeSpeaker,
	envelopeTimeMs,
	formatEnvelopeLine,
	formatLocalClock,
	formatLocalDateTime,
	formatQuote,
	type RenderableEnvelope,
	type TurnFormatOptions,
} from "./turn-format.ts";
export {
	CHAT_RUN_EXTENSION_NAME,
	LENGTH_CONTINUATION_PROMPT,
	assistantMessageText,
	assistantToolNames,
	createChatRunExtension,
	narrationCandidate,
	runKindFromEntries,
	samplingOverrides,
	type ChatRunExtensionOptions,
	type ChatRunKind,
	type ConversationNarration,
	type RepetitionRewriteCheck,
} from "./run-hooks.ts";
export {
	ConversationExecutionLock,
	defaultConversationExecutionLock,
	withConversationLock,
} from "./execution-lock.ts";
export {
	createCompositeModelPort,
	createFakeModel,
	createSlowStreamingModel,
	type CompositeModelPreference,
	type ModelPort,
} from "./model.ts";
export {
	ModelPolicyRouter,
	ModelUsageLedger,
	type ModelCapability,
	type ModelPolicy,
	type ModelRef,
	type ModelUsageKind,
	type ModelUsageRecord,
	type RoutedModel,
	type RouteModelRequest,
} from "./model-routing.ts";
export { createFallbackCoreLogger, previewText, type CoreLogger } from "./logger.ts";
export {
	LURK_MARKER,
	buildTurnCue,
	classifyConversationTrigger,
	extractLurkMarker,
	mediaOnlyKind,
	type LurkDecision,
	type ResolvedReplyTarget,
	type TriggerClassificationInput,
	type TriggerClassificationResult,
	type TurnCueInput,
} from "./trigger.ts";
export {
	boundedReplyDelayMs,
	busyDisposition,
	directFlushDecision,
	prepareOutboundParts,
	prepareOutboundText,
	splitOnNewlines,
	stripMarkdownFormatting,
	type DirectFlushDecision,
	type DirectFlushInput,
	type PreparedOutput,
	type PreparedPartsOutput,
} from "./output-pacing.ts";
export {
	REPETITION_REWRITE_PROMPT,
	RHYTHM_REWRITE_PROMPT,
	countReplyBubbles,
	detectOverusedPhrases,
	detectRigidRhythm,
	extractPhraseCandidates,
	formatAvoidListNudge,
	isPostSendMetaReport,
	isPostSendMetaReportParts,
	needsRepetitionRewrite,
	sanitizeOutboundMetaLeaks,
	shapedReplyDelayMs,
	type DetectOverusedPhrasesOptions,
	type DetectRigidRhythmOptions,
	type MetaLeakSanitizeResult,
	type OverusedPhrase,
	type OverusedPhraseReport,
	type RhythmReport,
	type ShapedReplyDelayInput,
} from "./humanize.ts";
export {
	CONVERSATION_GATE_BINDING,
	FailOpenConversationGate,
	GateCircuitBreaker,
	type BurstCompletionGateDecision,
	type BurstCompletionGateInput,
	type ConversationGateDriver,
	type ConversationGatePort,
	type FailOpenConversationGateOptions,
	type GateCircuitBreakerOptions,
	type GateCircuitState,
	type GateDecisionSource,
	type ProactiveBubbleGateDecision,
	type ProactiveBubbleGateInput,
	type UndirectedGroupGateDecision,
	type UndirectedGroupGateInput,
} from "./gate.ts";
export {
	composeInterjectPrompt,
	isIdentityProbe,
	isTrailingFollowUp,
	shouldInterject,
	type ComposedInterjectPrompt,
	type FastLaneInterjectInput,
	type FastLaneInterjectResult,
	type FastLaneInterjector,
	type FastLaneReply,
	type InterjectDecision,
	type InterjectEvaluationInput,
	type InterjectPromptInput,
} from "./interject.ts";
export {
	containsUnicodeEmoji,
	extractUnicodeEmojis,
	resolveOutboundEmojiPolicy,
	sanitizeOutboundEmojiParts,
	sanitizeOutboundEmojiText,
	type OutboundEmojiGuardOptions,
	type OutboundEmojiPartsResult,
} from "./emoji-guard.ts";
export {
	RESERVED_CODING_TOOL_NAMES,
	SurfaceIsolationError,
	TSUKAIMA_CHAT_HARNESS_NAME,
	TSUKAIMA_WORKSPACE_HARNESS_NAME,
	TanStackConversationHost,
	activityIdFromSubmissionRequestId,
	activitySubmissionRequestId,
	assertNoCodingToolsOnChatSurface,
	createAdapterBackedModelPort,
	createFakeTextAdapter,
	filterToolsForSurface,
	modelPortToTextAdapter,
	type ActivityWindowEvent,
	type AdapterBackedModelEntry,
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
	type ConversationHostLike,
	type CreateAdapterBackedModelPortOptions,
	type DurableConversationHostOptions,
	type InspectConversationContextOptions,
	type LiveRunSnapshot,
	type OpenAIStreamSanitizerOptions,
	type RawHostToolInfo,
	type ResolveModelAdapterInput,
	type ResolvedModelAdapter,
	type SeedConversationBaselineResult,
	type SubmissionAnswerResolution,
	type TanStackConversationHostOptions,
	type ToolDescriptionResolver,
	type TsukaimaConversationHost,
	type TsukaimaConversationHostPort,
	type TsukaimaMcpMediaBridge,
	type TsukaimaModelAdapterPort,
	type TsukaimaPersistenceBundle,
	type TsukaimaToolRegistration,
	type TsukaimaToolSurface,
	type TsukaimaWorkspaceRunnerPort,
	type TsukaimaWorkspaceTurnInput,
	type TsukaimaWorkspaceTurnResult,
} from "./harness/index.ts";
export {
	createDrizzleHarnessPersistence,
	createDrizzleLogStore,
	createDrizzleMetadataStore,
	createDrizzleSessionIndexStore,
	type DrizzleHarnessPersistenceOptions,
	type DrizzleLogStoreOptions,
} from "./persistence/index.ts";
export {
	compatibleReasoningLevels,
	createAnthropicAdapter,
	createFakeAdapter,
	createGeminiAdapter,
	createOpenAICompatibleAdapter,
	createTanStackModelAdapterPort,
	DEEPSEEK_THINKING_LEVELS,
	DEFAULT_REQUEST_TIMEOUT_MS,
	GLM_THINKING_LEVELS,
	OPENAI_THINKING_LEVELS,
	OpenAIRequestTimeoutError,
	QWEN_THINKING_LEVELS,
	sanitizeStreamChunks,
	sanitizerOptionsFrom,
	thinkingLevelsFor,
	wrapAdapterWithStreamSanitizer,
	type CompatibleThinkingLevelMapping,
	type CreateTanStackModelAdapterPortOptions,
	type TanStackAnthropicConfig,
	type TanStackCompatibleApi,
	type TanStackGeminiConfig,
	type TanStackModelMetadata,
	type TanStackOpenAICompatibleConfig,
	type TanStackProviderConfig,
} from "./adapters/index.ts";
export {
	createChatCompactionMiddleware,
	createChatCompactionSummarizer,
	formatCompactionMessagesTranscript,
	resolveCompactionBackground,
	resolveCompactionMaxTokens,
	type ChatCompactionSummarizerOptions,
	type CreateChatCompactionMiddlewareOptions,
} from "./compaction/index.ts";
export {
	composeProgressPrompt,
	pickFallbackProgressText,
	sanitizeProgressDraft,
	type ComposedProgressPrompt,
	type ProgressPromptInput,
} from "./progress-prompt.ts";
export { RunWatchdog, spawnedWorkspaceId, type RunProgress } from "./run-watchdog.ts";
