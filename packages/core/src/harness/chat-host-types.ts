import type { AnyTool, ContentPart } from "@tanstack/ai";
import type {
	ActivityAggregationPolicy,
	ConversationPolicy,
	MessageEnvelope,
	MessagePart,
	RunRound,
	TriggerClassification,
} from "@tsukaima/contracts";
import type { BusyArbiter } from "../busy-arbiter.ts";
import type { ContextPromptProvider, TurnTrigger } from "../context.ts";
import type { ConversationExecutionLock } from "../execution-lock.ts";
import type { ConversationGatePort } from "../gate.ts";
import type { CoreLogger } from "../logger.ts";
import type { ModelPort } from "../model.ts";
import type {
	EntryRecord,
	Extension,
	ModelThinkingLevel,
	ToolRegistration,
} from "../model-types.ts";
import type { ChatRunKind, CheckRepetitionRewriteFn, ConversationNarration } from "../run-hooks.ts";
import type { RunProgress } from "../run-watchdog-types.ts";
import type { RuntimeCapabilitySnapshot } from "./chat-host-runtime-epoch.ts";

const ACTIVITY_REQUEST_SEPARATOR = "#";

export function activitySubmissionRequestId(activityId: string, envelopeId: string): string {
	return `${activityId}${ACTIVITY_REQUEST_SEPARATOR}${envelopeId}`;
}

export function activityIdFromSubmissionRequestId(requestId: string): string {
	const separator = requestId.lastIndexOf(ACTIVITY_REQUEST_SEPARATOR);
	return separator < 0 ? requestId : requestId.slice(0, separator);
}

/**
 * Agent settings applied alongside a policy sync. `undefined` leaves the current value in
 * place, `null` resets it to the host default, and a concrete value overrides it.
 */
export interface ConversationAgentSettings {
	readonly model?: { readonly modelId: string; readonly providerId: string } | null;
	readonly thinkingLevel?: ModelThinkingLevel | null;
}

export type AppendConversationResult = {
	readonly activityId: string;
	readonly deduplicated: boolean;
	readonly messageId: string;
	readonly status: string;
};

export interface AppendConversationInput {
	readonly attachedContext?: string;
	readonly classification?: TriggerClassification;
	readonly collectOnly?: boolean;
	readonly conversationId: string;
	readonly envelope: MessageEnvelope;
	readonly forceSubmit?: boolean;
	readonly isolated?: boolean;
	readonly requestId?: string;
	readonly submittedAtMs: number;
	readonly turnContext?: TurnTrigger;
	readonly whenBusy?: "steer" | "follow-up";
}

export interface ConversationAnswer {
	readonly activityId?: string;
	readonly conversationId: string;
	readonly entryId: string;
	readonly recovered?: boolean;
	readonly submissionRequestId?: string;
	readonly text: string;
	readonly truncated?: boolean;
}

export type SubmissionAnswerResolution =
	| { readonly status: "missing" }
	| { readonly status: "pending" }
	| { readonly status: "unanswered"; readonly reason: string }
	| {
			readonly status: "answered";
			readonly entryId: string;
			readonly text: string;
			readonly truncated?: boolean;
	  };

export interface ActivityWindowEvent {
	readonly activityId: string;
	readonly conversationId: string;
	readonly envelopeCount: number;
	readonly type: "opened" | "closed";
}

export interface BackgroundTurnImage {
	readonly data: string;
	readonly mimeType: string;
}

export interface BackgroundTurnInput {
	readonly context?: string;
	readonly conversationId: string;
	readonly images?: readonly BackgroundTurnImage[];
	readonly kind: "scheduled" | "proactive";
	readonly origin?: BackgroundTurnOrigin;
	readonly prompt: string;
	readonly requestId?: string;
}

export interface BackgroundTurnOrigin {
	readonly followUpKind?: string;
	readonly pluginId: string;
	readonly sourceTaskId?: string;
}

export interface BackgroundTurnResult {
	readonly activityId: string;
	readonly entryId: string;
	readonly requestId: string;
	readonly submissionRequestId: string;
	readonly text: string;
}

export interface DurableConversationHostOptions {
	readonly busyArbiter?: BusyArbiter;
	readonly checkRepetitionRewrite?: CheckRepetitionRewriteFn;
	readonly contextProvider?: ContextPromptProvider;
	readonly conversationGate?: ConversationGatePort;
	readonly consumeGoalNudge?: ((conversationId: string) => string | undefined) | undefined;
	readonly executionLock?: ConversationExecutionLock;
	readonly extensions?: readonly Extension[];
	readonly getRuntimeCapabilitySnapshot?: () =>
		| RuntimeCapabilitySnapshot
		| Promise<RuntimeCapabilitySnapshot | undefined>
		| undefined;
	readonly hasDirectSend?: (conversationId: string) => boolean;
	readonly isDirectSendTool?: (toolName: string) => boolean;
	readonly isSilentBackgroundTool?: (toolName: string) => boolean;
	readonly logger?: CoreLogger;
	readonly maxChatToolSteps?: number;
	readonly model?: ModelPort;
	readonly onActivityEvent?: (event: ActivityWindowEvent) => void;
	readonly onAnswer?: (answer: ConversationAnswer) => Promise<void> | void;
	readonly onBackgroundTurnAdmitted?: (turn: AdmittedTurn) => Promise<void> | void;
	readonly onLiveRun?: (state: LiveRunSnapshot) => void;
	readonly onNarration?: (narration: ConversationNarration) => Promise<void> | void;
	readonly onQueueChanged?: (conversationId: string) => void;
	readonly onRunInterrupted?: (input: { readonly conversationId: string }) => Promise<void> | void;
	readonly onSubmissionResumed?: (input: {
		readonly conversationId: string;
		readonly placed: boolean;
		readonly requestId: string;
	}) => void;
	readonly onSubmissionSettled?: (event: {
		readonly conversationId: string;
		/** A steer shares the primary run's answer and must not owe a second delivery. */
		readonly joined?: boolean;
		readonly preserveReplyState?: boolean;
		readonly submissionRequestId: string;
	}) => void;
	readonly onProgress?: (input: {
		readonly conversationId: string;
		readonly isStillPending?: () => boolean;
		readonly progress: RunProgress;
		readonly runningRequest?: string;
		readonly submissionRequestId: string;
		readonly toolNames: readonly string[];
	}) => Promise<boolean>;
	readonly onTurnUnanswered?: (input: {
		readonly cancelled: boolean;
		readonly conversationId: string;
		readonly kind: ChatRunKind;
		readonly reason: string;
		readonly submissionRequestId: string;
	}) => Promise<void> | void;
	readonly onTurnAdmitted?: (turn: AdmittedTurn) => Promise<void> | void;
	readonly policy?: ActivityAggregationPolicy;
	readonly progressNoticeMs?: number;
	readonly readConversationKind?: (conversationId: string) => Promise<string | undefined>;
	readonly resolveFallbackModelRef?: (ref: {
		readonly modelId: string;
		readonly providerId?: string;
	}) => { readonly modelId: string; readonly providerId: string } | undefined;
	readonly resolveImage?: (
		part: MessagePart,
	) => Promise<{ data: string; mimeType: string } | undefined>;
	readonly episodeStore?: import("./microcompact.ts").EpisodeStorePort | undefined;
	readonly resolveToolDescription?: ToolDescriptionResolver;
	readonly responses?: readonly string[];
	readonly steerGraceMs?: number;
	readonly timeZone?: string;
}

export type ToolDescriptionResolver = (tool: {
	readonly canonicalName?: string;
	readonly description: string;
	readonly name: string;
}) => string | undefined;

export interface RawHostToolInfo {
	readonly canonicalName?: string;
	readonly deferred: boolean;
	readonly description: string;
	readonly extensionName: string;
	readonly name: string;
	readonly parameters: unknown;
	readonly surface: "chat" | "coding" | "workspace" | "goal" | "maintenance" | "realtime" | "both";
}

export interface AdmittedTurn {
	readonly activityId: string;
	readonly conversationId: string;
	readonly midRun?: boolean;
	readonly origin?: BackgroundTurnOrigin;
	readonly senderExternalId?: string;
	readonly submissionRequestId: string;
	readonly whenBusy?: "steer" | "follow-up";
}

export type LiveRunSnapshot = {
	readonly attempt: number | undefined;
	readonly conversationId: string;
	readonly draftTools: readonly {
		readonly argumentsText: string | undefined;
		readonly callId: string;
		readonly toolName: string;
	}[];
	readonly failure: string | undefined;
	readonly generationIndex?: number;
	readonly generationStartedAtMs: number | undefined;
	readonly model: { readonly modelId: string; readonly providerId: string } | undefined;
	readonly partialText: string | undefined;
	readonly partialThinking: string | undefined;
	readonly retry: { readonly at: number; readonly error: string } | undefined;
	readonly rounds?: readonly RunRound[];
	readonly runId?: string;
	readonly settled: boolean;
	readonly startedAtMs: number;
	readonly stepCount?: number;
	readonly tools: readonly {
		readonly argumentsText: string | undefined;
		readonly callId: string;
		readonly isError?: boolean;
		readonly output: string | undefined;
		readonly status: "pending" | "running" | "done";
		readonly toolName: string;
	}[];
	readonly turns: number;
};

export interface InspectConversationContextOptions {
	readonly fallbackTranscriptStats?: {
		readonly messageCount: number;
		readonly messagesTokens: number;
	};
	readonly omittedTools?: readonly string[];
	readonly refresh?: boolean;
}

export interface ConversationContextInspection {
	readonly autocompact: {
		readonly backgroundTokens: number;
		readonly bufferTokens: number;
		readonly enabled: boolean;
		readonly keepRecentTokens: number;
	};
	readonly baselineSummary: string | null;
	readonly categories: {
		readonly memoriesTokens: number;
		readonly messagesTokens: number;
		readonly otherSystemTokens: number;
		readonly personaTokens: number;
		readonly policyTokens: number;
		readonly toolsTokens: number;
		readonly turnContextTokens: number;
	};
	readonly compacted: boolean;
	readonly contextWindow: number;
	readonly deferredToolsTokens: number;
	readonly freeSpaceTokens: number;
	readonly measuredUsageTokens: number | null;
	readonly messageCount: number;
	readonly model: {
		readonly modelId: string;
		readonly providerId: string;
	};
	readonly sections: readonly {
		readonly key: string;
		readonly text: string;
		readonly tokens: number;
	}[];
	readonly tokenSource: "usage" | "estimated";
	readonly tools: readonly {
		readonly deferred: boolean;
		readonly description: string;
		readonly name: string;
		readonly tokens: number;
	}[];
	readonly usedPercent: number;
	readonly usedTokens: number;
}

export interface CompactConversationResult {
	readonly compacted: boolean;
	readonly entryId: string | null;
	readonly submissionId: string | null;
}

export interface SeedConversationBaselineResult {
	readonly method: "llm" | "carry-forward" | "fallback" | "none";
	readonly seeded: boolean;
	readonly summaryChars: number;
}

export interface ResolveToolsForConversationOptions {
	readonly onEphemeralToolImages?:
		| ((callId: string, parts: readonly ContentPart[]) => void)
		| undefined;
	readonly surface?: "chat" | "workspace" | "goal" | undefined;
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
	cancelWaitingInput?(
		id: string,
		inputId: string,
	): Promise<"cancelled" | "already_started" | "not_found">;
	listWaitingInputs?(
		id: string,
	): Promise<
		readonly { readonly delivery: "queue" | "steer"; readonly id: string; readonly text: string }[]
	>;
	promoteWaitingInput?(
		id: string,
		inputId: string,
	): Promise<"promoted" | "already_started" | "not_found">;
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
