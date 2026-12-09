export type JsonValue =
	| boolean
	| number
	| string
	| null
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue | undefined };

export type JsonObject = { readonly [key: string]: JsonValue | undefined };

export interface ChordContext {
	readonly abortSignal?: AbortSignal | undefined;
}

export const BACKGROUND_CONTEXT: ChordContext = {};

export type Api = string;

export type ModelThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";
export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted";

export interface TextContent {
	readonly type: "text";
	readonly text: string;
}

export interface ImageContent {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
}

export interface ThinkingContent {
	readonly type: "thinking";
	readonly thinking: string;
	readonly thinkingSignature?: string | undefined;
	readonly redacted?: boolean | undefined;
}

export interface ToolCall {
	readonly type: "toolCall";
	readonly id: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
}

export interface Usage {
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: {
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly input: number;
		readonly output: number;
		readonly total: number;
	};
	readonly input: number;
	readonly output: number;
	readonly totalTokens: number;
}

export interface UserMessage {
	readonly role: "user";
	readonly content: string | readonly (TextContent | ImageContent)[];
	readonly timestamp: number;
}

export interface SystemMessage {
	readonly role: "system";
	readonly content: string | readonly TextContent[];
	readonly timestamp?: number | undefined;
}

export interface AssistantMessage {
	readonly api: Api;
	readonly content: readonly (TextContent | ThinkingContent | ToolCall)[];
	readonly errorMessage?: string | undefined;
	readonly model: string;
	readonly provider: string;
	readonly role: "assistant";
	readonly stopReason: StopReason;
	readonly timestamp: number;
	readonly usage: Usage;
}

export interface ToolResultMessage {
	readonly role: "toolResult";
	readonly content: readonly (TextContent | ImageContent)[];
	readonly isError: boolean;
	readonly timestamp: number;
	readonly toolCallId: string;
	readonly toolName: string;
}

export type Message = UserMessage | SystemMessage | AssistantMessage | ToolResultMessage;

export interface Tool {
	readonly description: string;
	readonly name: string;
	readonly parameters: Record<string, unknown>;
}

export interface ModelContext {
	readonly messages: readonly Message[];
	readonly systemPrompt?: string | undefined;
	readonly tools?: readonly Tool[] | undefined;
}

export interface SimpleStreamOptions {
	readonly maxTokens?: number | undefined;
	readonly reasoning?: ThinkingLevel | ModelThinkingLevel | undefined;
	readonly samplingParams?: Record<string, unknown> | undefined;
	readonly sessionId?: string | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly temperature?: number | undefined;
}

export interface Model<TApi extends Api = Api> {
	readonly api: TApi;
	readonly baseUrl: string;
	readonly capabilities?: readonly string[] | undefined;
	readonly contextWindow: number;
	readonly cost: {
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly input: number;
		readonly output: number;
	};
	readonly id: string;
	readonly input: readonly ("text" | "image")[];
	readonly maxTokens: number;
	readonly name: string;
	readonly provider: string;
	readonly reasoning: boolean;
}

export type AssistantMessageEvent =
	| { readonly type: "start"; readonly partial: AssistantMessage }
	| {
			readonly type: "text_start";
			readonly contentIndex: number;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "text_delta";
			readonly contentIndex: number;
			readonly delta: string;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "text_end";
			readonly contentIndex: number;
			readonly content: string;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "thinking_start";
			readonly contentIndex: number;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "thinking_delta";
			readonly contentIndex: number;
			readonly delta: string;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "thinking_end";
			readonly contentIndex: number;
			readonly content: string;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "toolcall_start";
			readonly contentIndex: number;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "toolcall_delta";
			readonly contentIndex: number;
			readonly delta: string;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "toolcall_end";
			readonly contentIndex: number;
			readonly toolCall: ToolCall;
			readonly partial: AssistantMessage;
	  }
	| {
			readonly type: "done";
			readonly message: AssistantMessage;
			readonly reason: "length" | "stop" | "toolUse";
	  }
	| {
			readonly type: "error";
			readonly error: AssistantMessage;
			readonly reason: "aborted" | "error";
	  };

export interface AssistantMessageEventStream extends AsyncIterable<AssistantMessageEvent> {
	end(message: AssistantMessage): void;
	push(event: AssistantMessageEvent): void;
	result(): Promise<AssistantMessage>;
}

export interface ProviderStreams {
	readonly stream: (
		model: Model<Api>,
		context: ModelContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
	readonly streamSimple: (
		model: Model<Api>,
		context: ModelContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
}

export interface ModelProvider {
	readonly api: ProviderStreams;
	readonly auth?: Record<string, unknown> | undefined;
	readonly id: string;
	readonly models: readonly Model<Api>[];
}

export interface Models {
	completeSimple(
		model: Model<Api>,
		context: ModelContext,
		options?: SimpleStreamOptions,
	): Promise<AssistantMessage>;
	getModel(providerId: string, modelId: string): Model<Api> | undefined;
	getModels(providerId?: string): readonly Model<Api>[];
	getProvider(providerId: string): ModelProvider | undefined;
	getProviders(): readonly ModelProvider[];
	setProvider(provider: ModelProvider): void;
	streamSimple(
		model: Model<Api>,
		context: ModelContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
}

export type ConversationId = string | number;
export type EntryId = number;
export type CompactionReason = "auto" | "manual" | "threshold";

export interface EntryRecord {
	readonly conversationId?: ConversationId | undefined;
	readonly data?: unknown;
	readonly id: EntryId;
	readonly kind: string;
	readonly model?: readonly Message[] | undefined;
}

export interface ToolCallExecutionApi {
	readonly callId: string;
	readonly conversationId: ConversationId;
	readonly now: () => number;
	readonly taskId: ConversationId;
}

export interface ToolExecutionResult {
	readonly isError?: boolean | undefined;
	readonly output: readonly {
		readonly [key: string]: unknown;
		readonly text?: string | undefined;
		readonly type: string;
	}[];
	readonly [key: string]: unknown;
}

export interface ToolRegistration {
	readonly callers?: readonly ("model" | "tools")[] | undefined;
	readonly deferred?: boolean | undefined;
	readonly description: string;
	readonly execute: (
		input: Record<string, unknown>,
		api: ToolCallExecutionApi,
		context: unknown,
	) => Promise<ToolExecutionResult> | ToolExecutionResult;
	readonly name: string;
	readonly parameters: Record<string, unknown>;
}

export interface PromptInput {
	readonly conversationId: ConversationId;
}

export interface PromptSection<TTool extends ToolRegistration = ToolRegistration> {
	readonly key: string;
	readonly render: (input: PromptInput, context: ChordContext) => Promise<string | undefined>;
	readonly toolFilter?: TTool | undefined;
}

export interface LiveDocSnapshot {
	readonly run?:
		| { readonly first?: EntryId | undefined; readonly startedAt?: number | undefined }
		| undefined;
}

export interface AgentDocSnapshot {
	readonly model?: DurableModelRef | undefined;
}

export interface GenerationHookHandlers {
	afterResponse?(
		message: AssistantMessage,
		api: HookApi,
		context: ChordContext,
	): Promise<void> | void;
	beforeProviderRequest?(
		request: { readonly model: Model<Api>; readonly payload: unknown },
		api: HookApi,
		context: ChordContext,
	): Promise<{ readonly payload: unknown } | undefined> | { readonly payload: unknown } | undefined;
	beforeRequest?(
		request: { readonly messages: readonly Message[]; readonly model: Model<Api> },
		api: HookApi,
		context: ChordContext,
	):
		| Promise<{ readonly messages: readonly Message[] } | undefined>
		| { readonly messages: readonly Message[] }
		| undefined;
	onYield?(
		answer: AssistantMessage,
		api: HookApi,
		context: ChordContext,
	):
		| Promise<{ readonly continue?: string | undefined } | undefined>
		| { readonly continue?: string | undefined }
		| undefined;
}

export interface CompactionHookHandlers {
	beforeCompact?(
		compaction: {
			readonly instructions?: string | undefined;
			readonly messages: readonly Message[];
			readonly reason: CompactionReason;
		},
		api: HookApi,
		context: ChordContext,
	): Promise<
		{ readonly decline?: boolean | undefined; readonly summary?: string | undefined } | undefined
	>;
}

export interface HookApi {
	readonly conversationId: ConversationId;
	entries(
		query: { readonly minEntryId?: EntryId; readonly order?: "ascending" | "descending" },
		limit: number,
		cursor: unknown,
		context: ChordContext,
	): Promise<{ readonly items: readonly EntryRecord[] }>;
	memo<T>(key: string, context: ChordContext): Promise<T | undefined>;
	memo<T>(key: string, value: T, context: ChordContext): Promise<T>;
	snapshot(
		doc: typeof LiveDoc,
		id: ConversationId,
		context: ChordContext,
	): Promise<LiveDocSnapshot | undefined>;
	snapshot(
		doc: typeof AgentDoc,
		id: ConversationId,
		context: ChordContext,
	): Promise<AgentDocSnapshot | undefined>;
	snapshot<T>(
		doc: { readonly kind: string },
		id: ConversationId,
		context: ChordContext,
	): Promise<T | undefined>;
	readonly taskId: string | number;
}

export interface ExtensionHook<TTool extends ToolRegistration = ToolRegistration> {
	readonly handlers: object;
	readonly target: { readonly kind: string };
	readonly _toolBrand?: ((tool: TTool) => void) | undefined;
}

export interface Extension<TTool extends ToolRegistration = ToolRegistration> {
	readonly hooks?: readonly ExtensionHook<TTool>[] | undefined;
	readonly name: string;
	readonly sections?: readonly PromptSection<TTool>[] | undefined;
	readonly tools?: readonly TTool[] | undefined;
}

export interface DurableModelRef {
	readonly modelId: string;
	readonly providerId: string;
}

export const TOOL_SEARCH_TOOL_NAME = "tool_search";

export const CompactionEntry = { kind: "pi.compaction" } as const;
export const ResetEntry = { kind: "pi.reset" } as const;
export const AgentDoc: { readonly kind: "pi.agent" } = { kind: "pi.agent" };
export const LiveDoc: { readonly kind: "pi.live" } = { kind: "pi.live" };
export const GenerationTask: {
	readonly _handlers?: GenerationHookHandlers | undefined;
	readonly kind: "pi.generation";
} = { kind: "pi.generation" };
export const CompactionTask: {
	readonly _handlers?: CompactionHookHandlers | undefined;
	readonly kind: "pi.compaction";
} = { kind: "pi.compaction" };

export function section<TTool extends ToolRegistration = ToolRegistration>(
	key: string,
	render: (input: PromptInput, context: ChordContext) => Promise<string | undefined>,
): PromptSection<TTool> {
	return { key, render };
}

export function hook<THandlers extends object, TTool extends ToolRegistration = ToolRegistration>(
	target: { readonly _handlers?: THandlers | undefined; readonly kind: string },
	handlers: THandlers,
): ExtensionHook<TTool> {
	return { handlers, target };
}

export function defineExtension<TTool extends ToolRegistration = ToolRegistration>(
	definition: Extension<TTool>,
): Extension<TTool> {
	return definition;
}

export function contentText(
	content: string | readonly (TextContent | ImageContent | ThinkingContent | ToolCall)[],
): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
	}
	return parts.join("\n");
}

export function estimateTextTokens(text: string): number {
	return text.length === 0 ? 0 : Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

export function getSystemMessageText(message: SystemMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => part.text).join("\n");
}

export function collapseSystemMessages(context: ModelContext): {
	readonly messages: readonly Message[];
	readonly systemPrompt?: string | undefined;
} {
	const systemParts: string[] = [];
	if (context.systemPrompt !== undefined && context.systemPrompt.trim().length > 0) {
		systemParts.push(context.systemPrompt);
	}
	const nonSystem: Message[] = [];
	for (const message of context.messages) {
		if (message.role === "system") {
			const text = getSystemMessageText(message);
			if (text.trim().length > 0) systemParts.push(text);
		} else {
			nonSystem.push(message);
		}
	}
	const merged = systemParts.join("\n\n");
	if (merged.length === 0) {
		return { messages: nonSystem };
	}
	return {
		messages: [{ content: merged, role: "system" }, ...nonSystem],
		systemPrompt: merged,
	};
}

export function createAssistantMessageEventStream(): AssistantMessageEventStream {
	const queue: AssistantMessageEvent[] = [];
	let ended = false;
	let terminalMessage: AssistantMessage | undefined;
	let wake: (() => void) | undefined;
	let resolveResult: ((message: AssistantMessage) => void) | undefined;
	let rejectResult: ((error: unknown) => void) | undefined;
	let resultPromise: Promise<AssistantMessage> | undefined;

	return {
		end(message: AssistantMessage): void {
			if (ended) return;
			ended = true;
			terminalMessage = message;
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				rejectResult?.(new Error(message.errorMessage ?? `Model call ${message.stopReason}`));
			} else {
				resolveResult?.(message);
			}
			wake?.();
		},
		push(event: AssistantMessageEvent): void {
			queue.push(event);
			wake?.();
		},
		result(): Promise<AssistantMessage> {
			if (resultPromise !== undefined) return resultPromise;
			if (ended && terminalMessage !== undefined) {
				if (terminalMessage.stopReason === "error" || terminalMessage.stopReason === "aborted") {
					return Promise.reject(
						new Error(terminalMessage.errorMessage ?? `Model call ${terminalMessage.stopReason}`),
					);
				}
				return Promise.resolve(terminalMessage);
			}
			resultPromise = new Promise<AssistantMessage>((resolve, reject) => {
				resolveResult = resolve;
				rejectResult = reject;
			});
			return resultPromise;
		},
		async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
			for (;;) {
				while (queue.length > 0) {
					yield queue.shift()!;
				}
				if (ended) return;
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
				wake = undefined;
			}
		},
	};
}

export function createProvider(definition: ModelProvider): ModelProvider {
	return definition;
}

export function createModels(): Models {
	const providers = new Map<string, ModelProvider>();

	const getModel = (providerId: string, modelId: string): Model<Api> | undefined => {
		const provider = providers.get(providerId);
		return provider?.models.find((model) => model.id === modelId);
	};

	const streamSimple = (
		model: Model<Api>,
		context: ModelContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const provider = providers.get(model.provider);
		if (provider === undefined) {
			throw new Error(`Unknown model provider: ${model.provider}`);
		}
		return provider.api.streamSimple(model, context, options);
	};

	return {
		async completeSimple(
			model: Model<Api>,
			context: ModelContext,
			options?: SimpleStreamOptions,
		): Promise<AssistantMessage> {
			const stream = streamSimple(model, context, options);
			let doneMessage: AssistantMessage | undefined;
			for await (const event of stream) {
				if (event.type === "done") {
					doneMessage = event.message;
				} else if (event.type === "error") {
					throw new Error(event.error.errorMessage ?? `Model call ${event.reason}`);
				}
			}
			if (doneMessage !== undefined) return doneMessage;
			return await stream.result();
		},
		getModel,
		getModels(providerId?: string): readonly Model<Api>[] {
			if (providerId !== undefined) {
				return providers.get(providerId)?.models ?? [];
			}
			const all: Model<Api>[] = [];
			for (const provider of providers.values()) {
				all.push(...provider.models);
			}
			return all;
		},
		getProvider(providerId: string): ModelProvider | undefined {
			return providers.get(providerId);
		},
		getProviders(): readonly ModelProvider[] {
			return [...providers.values()];
		},
		setProvider(provider: ModelProvider): void {
			providers.set(provider.id, provider);
		},
		streamSimple,
	};
}
