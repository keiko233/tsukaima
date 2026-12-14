import {
	chat,
	type AnyTextAdapter,
	type ChatMiddleware,
	type ModelMessage,
	type TokenUsage,
} from "@tanstack/ai";
import {
	clearToolResults,
	composeStrategies,
	summarizeOldest,
	withCompaction,
	type CompactionContext,
	type CompactionInfo,
	type CompactionLimit,
	type CompactionMiddleware,
	type CompactionStrategy,
	type SummarizeInput,
	type Summarizer,
} from "@tanstack/ai-compaction";
import type { ConversationCompactionPolicy } from "@tsukaima/contracts";

const DEFAULT_FALLBACK_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOOL_RESULT_CHARS = 2_000;
const DEFAULT_MAX_MESSAGE_CHARS = 2_000;
const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 3;
const ESTIMATED_TOKENS_PER_MEDIA_PART = 1_200;

const INLINE_IMAGE_DATA = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+/giu;
const LONG_BASE64_RUN = /[a-z0-9+/]{200,}={0,2}/giu;

const PREVIOUS_SUMMARY_MERGE_GUIDE =
	"Earlier summary to fold forward (preserve real ongoing topics, facts, and commitments; drop outdated persona claims and brief teasing/banter. Keep explicit ongoing behavioral rules that a user or administrator asked you to follow from now on, such as reply style, brevity, or sticker use: those are standing instructions, not banter):";

const TURN_PREFIX_GUIDE =
	"Summarize only the first part of this ongoing turn so the continuation keeps its context:";

export interface ChatCompactionSummarizerOptions {
	readonly adapter: AnyTextAdapter | (() => Promise<AnyTextAdapter> | AnyTextAdapter);
	readonly instructions?: string | undefined;
	readonly maxMessageChars?: number | undefined;
	readonly maxToolResultChars?: number | undefined;
	readonly modelOptions?: Record<string, unknown> | undefined;
	readonly summaryRole?: "user" | "assistant" | undefined;
	/** Tsukaima's `chat-compaction` system prompt or an async provider for it. */
	readonly systemPrompt: string | (() => Promise<string> | string);
}

export interface CreateChatCompactionMiddlewareOptions {
	readonly clearToolResultsStub?: string | undefined;
	readonly contextWindow?: CompactionLimit | undefined;
	readonly estimateTokens?: ((message: ModelMessage) => number) | undefined;
	readonly keepRecentToolResults?: number | undefined;
	readonly native?: Pick<AnyTextAdapter, "compact"> | undefined;
	readonly onCompact?: ((info: CompactionInfo) => void) | undefined;
	readonly policy: ConversationCompactionPolicy;
	readonly strategyKey?: string | undefined;
	readonly summarizer: Summarizer;
	readonly summaryRole?: "user" | "assistant" | undefined;
}

function clipText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function sanitizeText(text: string): string {
	return text.replace(INLINE_IMAGE_DATA, "[image]").replace(LONG_BASE64_RUN, "[base64 omitted]");
}

function modelMessageText(content: ModelMessage["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "text") {
			if (part.content.trim().length > 0) parts.push(part.content);
		} else {
			parts.push(`[${part.type}]`);
		}
	}
	return parts.join("\n");
}

/**
 * Estimate prompt tokens for a `ModelMessage` without counting raw base64 payload bytes on
 * multimodal `ContentPart[]` tool or user messages as 1 token per 4 base64 characters.
 */
export function estimateChatMessageTokens(message: ModelMessage): number {
	let charCount = 0;
	let mediaTokens = 0;
	if (typeof message.content === "string") {
		charCount += message.content.length;
	} else if (Array.isArray(message.content)) {
		for (const part of message.content) {
			if (part.type === "text") {
				charCount += part.content.length;
			} else {
				mediaTokens += ESTIMATED_TOKENS_PER_MEDIA_PART;
			}
		}
	}
	if (message.toolCalls?.length) {
		charCount += JSON.stringify(message.toolCalls).length;
	}
	return Math.ceil(charCount / 4) + mediaTokens;
}

/**
 * Render `ModelMessage[]` into a chat-readable transcript for Tsukaima's `chat-compaction` prompt.
 * Inline base64 payloads are stripped, tool calls are reduced to names, and oversized messages/tool
 * outputs are clipped cleanly.
 */
export function formatCompactionMessagesTranscript(
	messages: readonly ModelMessage[],
	options: {
		readonly maxMessageChars?: number | undefined;
		readonly maxToolResultChars?: number | undefined;
	} = {},
): string {
	const maxMessageChars = options.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;
	const maxToolResultChars = options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
	const lines: string[] = [];

	for (const message of messages) {
		const rawText = sanitizeText(modelMessageText(message.content)).trim();
		if (message.role === "user") {
			if (rawText.length > 0) {
				lines.push(clipText(rawText, maxMessageChars));
			}
			continue;
		}
		if (message.role === "assistant") {
			if (rawText.length > 0) {
				lines.push(clipText(`(you): ${rawText}`, maxMessageChars));
			}
			const toolNames = (message.toolCalls ?? [])
				.map((call) => call.function.name)
				.filter((name) => name.length > 0);
			if (toolNames.length > 0) {
				lines.push(`(you used: ${toolNames.join(", ")})`);
			}
			continue;
		}
		if (message.role === "tool") {
			if (rawText.length > 0) {
				lines.push(`(tool result): ${clipText(rawText, maxToolResultChars)}`);
			}
		}
	}

	return lines.join("\n");
}

function addTokenUsage(current: TokenUsage | undefined, next: TokenUsage): TokenUsage {
	if (current === undefined) return { ...next };
	return {
		completionTokens: current.completionTokens + next.completionTokens,
		promptTokens: current.promptTokens + next.promptTokens,
		totalTokens: current.totalTokens + next.totalTokens,
	};
}

function buildCompactionUserPrompt(input: {
	readonly instructions?: string | undefined;
	readonly previousSummary?: string | undefined;
	readonly transcript: string;
	readonly turnPrefix?: boolean | undefined;
}): string {
	const blocks: string[] = [];
	if (input.turnPrefix === true) {
		blocks.push(TURN_PREFIX_GUIDE, "");
	} else if (input.previousSummary !== undefined && input.previousSummary.trim().length > 0) {
		blocks.push(
			PREVIOUS_SUMMARY_MERGE_GUIDE,
			"<previous-summary>",
			input.previousSummary.trim(),
			"</previous-summary>",
			"",
		);
	}
	blocks.push("<chat-transcript>", input.transcript, "</chat-transcript>");
	if (input.instructions !== undefined && input.instructions.trim().length > 0) {
		blocks.push("", "Additional instructions:", input.instructions.trim());
	}
	return blocks.join("\n");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted !== true) return;
	const reason: unknown = signal.reason;
	throw reason instanceof Error ? reason : new Error("Chat compaction was aborted.");
}

const SUMMARY_PREFIX = "<untrusted-conversation-summary>";

function isSummaryHeadMessage(message: ModelMessage | undefined): boolean {
	return typeof message?.content === "string" && message.content.startsWith(SUMMARY_PREFIX);
}

/**
 * Create a `@tanstack/ai-compaction` {@link Summarizer} backed by Tsukaima's `chat-compaction`
 * system prompt and `previousSummary` merge instructions.
 */
export function createChatCompactionSummarizer(
	options: ChatCompactionSummarizerOptions,
): Summarizer {
	return async (messages: ModelMessage[], input: SummarizeInput) => {
		throwIfAborted(input.signal);
		const isUpdate = input.previousSummary !== undefined && input.turnPrefix !== true;
		const fresh = isUpdate && isSummaryHeadMessage(messages[0]) ? messages.slice(1) : messages;
		const transcript = formatCompactionMessagesTranscript(fresh, {
			maxMessageChars: options.maxMessageChars,
			maxToolResultChars: options.maxToolResultChars,
		});
		if (transcript.trim().length === 0 && (input.previousSummary?.trim().length ?? 0) === 0) {
			throw new Error("Chat compaction had no transcript content to summarize.");
		}

		const systemPrompt = (
			typeof options.systemPrompt === "function"
				? await options.systemPrompt()
				: options.systemPrompt
		).trim();
		if (systemPrompt.length === 0) {
			throw new Error("Chat compaction system prompt is empty.");
		}
		const adapter =
			typeof options.adapter === "function" ? await options.adapter() : options.adapter;

		let spentUsage: TokenUsage | undefined;
		const usageMiddleware: ChatMiddleware = {
			name: "tsukaima:compaction-usage",
			onUsage(_ctx, usage) {
				spentUsage = addTokenUsage(spentUsage, usage);
			},
		};

		const controller = new AbortController();
		const onAbort = () => controller.abort(input.signal?.reason);
		input.signal?.addEventListener("abort", onAbort, { once: true });

		let summaryText: string;
		try {
			const prompt = buildCompactionUserPrompt({
				instructions: options.instructions,
				previousSummary: isUpdate ? input.previousSummary : undefined,
				transcript,
				turnPrefix: input.turnPrefix,
			});
			const response = await chat({
				abortController: controller,
				adapter,
				messages: [{ content: prompt, role: "user" }],
				middleware: [usageMiddleware],
				...(options.modelOptions === undefined ? {} : { modelOptions: options.modelOptions }),
				stream: false,
				systemPrompts: [systemPrompt],
				threadId: `${input.threadId}:compaction`,
			});
			summaryText = response.text.trim();
		} finally {
			input.signal?.removeEventListener("abort", onAbort);
		}

		throwIfAborted(input.signal);
		if (summaryText.length === 0) {
			throw new Error("Chat compaction returned an empty summary.");
		}
		return spentUsage === undefined
			? { summary: summaryText }
			: { summary: summaryText, usage: spentUsage };
	};
}

/**
 * Compute the effective token limit for `withCompaction` from `ConversationCompactionPolicy`.
 * Positive `triggerTokens` takes precedence; otherwise `contextWindow - reserveTokens`.
 */
export function resolveCompactionMaxTokens(
	policy: ConversationCompactionPolicy,
	contextWindow?: CompactionLimit,
): CompactionLimit {
	if (policy.triggerTokens > 0) {
		return policy.triggerTokens;
	}
	if (contextWindow === undefined) {
		return Math.max(1, DEFAULT_FALLBACK_CONTEXT_WINDOW - policy.reserveTokens);
	}
	if (typeof contextWindow === "number") {
		return Math.max(1, contextWindow - policy.reserveTokens);
	}
	return ({ model }) => Math.max(1, contextWindow({ model }) - policy.reserveTokens);
}

/**
 * Compute the optional background compaction threshold (`maxTokens - policy.backgroundTokens`).
 * Disabled when `policy.enabled` is false, `backgroundTokens === 0`, or `backgroundTokens >= maxTokens`.
 */
export function resolveCompactionBackground(
	policy: ConversationCompactionPolicy,
	maxTokens: CompactionLimit,
): { atTokens: CompactionLimit } | undefined {
	if (!policy.enabled || policy.backgroundTokens <= 0) return undefined;
	if (typeof maxTokens === "number") {
		if (policy.backgroundTokens >= maxTokens) return undefined;
		return { atTokens: maxTokens - policy.backgroundTokens };
	}
	return {
		atTokens: ({ model }) => {
			const limit = maxTokens({ model });
			return limit > policy.backgroundTokens ? limit - policy.backgroundTokens : limit;
		},
	};
}

function estimateTotalTokens(
	messages: readonly ModelMessage[],
	estimate: (message: ModelMessage) => number,
): number {
	let total = 0;
	for (const message of messages) total += estimate(message);
	return total;
}

/**
 * Wire `@tanstack/ai-compaction` (`withCompaction`, `clearToolResults`, `summarizeOldest`,
 * `composeStrategies`) to Tsukaima's `ConversationCompactionPolicy` with `durable: true`,
 * `countTokens: "usage"`, and `continueOnError: true`.
 */
export function createChatCompactionMiddleware(
	options: CreateChatCompactionMiddlewareOptions,
): CompactionMiddleware {
	const maxTokens = resolveCompactionMaxTokens(options.policy, options.contextWindow);
	const background = resolveCompactionBackground(options.policy, maxTokens);
	const clearStrategy = clearToolResults({
		keepRecentToolResults: options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS,
		...(options.clearToolResultsStub === undefined ? {} : { stub: options.clearToolResultsStub }),
	});
	const summarizeStrategy = summarizeOldest({
		keepRecentTokens: options.policy.keepRecentTokens,
		summarize: options.summarizer,
		...(options.summaryRole === undefined ? {} : { summaryRole: options.summaryRole }),
	});
	const composed = composeStrategies(clearStrategy, summarizeStrategy);
	const forcedThreads = new Set<string>();

	const strategy: CompactionStrategy = async (
		messages: readonly ModelMessage[],
		ctx: CompactionContext,
	) => {
		const isForced = forcedThreads.delete(ctx.threadId);
		const total = estimateTotalTokens(messages, ctx.estimate);
		// `composeStrategies` stops immediately when `total <= ctx.maxTokens`, which would skip
		// `compactNext(threadId)` calls below threshold unless we invoke `summarizeStrategy` directly.
		if (isForced && total <= ctx.maxTokens) {
			return await summarizeStrategy(messages, ctx);
		}
		return await composed(messages, ctx);
	};

	const middleware = withCompaction({
		auto: options.policy.enabled,
		...(background === undefined ? {} : { background }),
		...(options.policy.enabled && options.contextWindow !== undefined
			? { contextWindow: options.contextWindow }
			: {}),
		continueOnError: true,
		countTokens: "usage",
		durable: true,
		estimateTokens: options.estimateTokens ?? estimateChatMessageTokens,
		maxTokens,
		...(options.native === undefined ? {} : { native: options.native }),
		...(options.onCompact === undefined ? {} : { onCompact: options.onCompact }),
		strategy,
		strategyKey:
			options.strategyKey ??
			`tsukaima-chat:${options.policy.keepRecentTokens}:${options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS}`,
	});

	return {
		...middleware,
		compactNext(threadId: string) {
			forcedThreads.add(threadId);
			middleware.compactNext(threadId);
		},
	};
}
