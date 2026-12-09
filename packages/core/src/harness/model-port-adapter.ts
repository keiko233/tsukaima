import { randomUUID } from "node:crypto";
import type {
	Context as PiContext,
	ImageContent,
	Message as PiMessage,
	Model as PiModel,
	Api as PiApi,
	SimpleStreamOptions,
	TextContent,
	ThinkingContent,
	ThinkingLevel as PiThinkingLevel,
	Tool as PiTool,
	ToolCall as PiToolCall,
	ToolResultMessage as PiToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type AdapterYieldChunk,
	type AnyTextAdapter,
	type ContentPart,
	type DefaultMessageMetadataByModality,
	EventType,
	type Modality,
	type ModelMessage,
	type ReasoningRequest,
	type SystemPrompt,
	type TextOptions,
	type TokenUsage,
	convertSchemaToJsonSchema,
} from "@tanstack/ai";
import {
	BaseTextAdapter,
	type StructuredOutputOptions,
	type StructuredOutputResult,
} from "@tanstack/ai/adapters";
import { fakeText } from "@tanstack/ai/testing";
import type { ModelPort } from "../model.ts";

function toPiThinkingLevel(reasoning: ReasoningRequest | undefined): PiThinkingLevel | undefined {
	if (reasoning === undefined) return undefined;
	if (reasoning.level === "off") return undefined;
	if (
		reasoning.level === "minimal" ||
		reasoning.level === "low" ||
		reasoning.level === "medium" ||
		reasoning.level === "high"
	) {
		return reasoning.level;
	}
	if (reasoning.level === "xhigh" || reasoning.level === "max") return "high";
	return undefined;
}

function resolveImageBase64(part: ContentPart): { data: string; mimeType: string } | undefined {
	if (part.type !== "image") return undefined;
	const source = part.source;
	if (source.type === "data") {
		const comma = source.value.indexOf(",");
		const data =
			source.value.startsWith("data:") && comma >= 0 ? source.value.slice(comma + 1) : source.value;
		return { data, mimeType: source.mimeType };
	}
	return undefined;
}

function contentPartsToPiContent(
	content: string | null | readonly ContentPart[],
): string | (TextContent | ImageContent)[] {
	if (content === null) return "";
	if (typeof content === "string") return content;
	const blocks: (TextContent | ImageContent)[] = [];
	for (const part of content) {
		if (part.type === "text") {
			if (part.content.length > 0) blocks.push({ text: part.content, type: "text" });
			continue;
		}
		if (part.type === "image") {
			const resolved = resolveImageBase64(part);
			if (resolved !== undefined) {
				blocks.push({ data: resolved.data, mimeType: resolved.mimeType, type: "image" });
			} else {
				blocks.push({ text: "[image]", type: "text" });
			}
		}
	}
	return blocks.length === 0 ? "" : blocks;
}

function parseToolCallArguments(raw: string): PiToolCall["arguments"] {
	if (raw.trim().length === 0) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as PiToolCall["arguments"];
		}
		return { value: parsed as PiToolCall["arguments"][string] };
	} catch {
		return {};
	}
}

function toolResultText(content: string | null | readonly ContentPart[]): string {
	if (content === null) return "";
	if (typeof content === "string") return content;
	return content.map((part) => (part.type === "text" ? part.content : `[${part.type}]`)).join("\n");
}

function toPiMessages(messages: readonly ModelMessage[], piModel: PiModel<PiApi>): PiMessage[] {
	const toolNamesByCallId = new Map<string, string>();
	const converted: PiMessage[] = [];
	const now = Date.now();

	for (const message of messages) {
		if (message.role === "user") {
			converted.push({
				content: contentPartsToPiContent(message.content),
				role: "user",
				timestamp: now,
			});
			continue;
		}

		if (message.role === "assistant") {
			const blocks: (TextContent | ThinkingContent | PiToolCall)[] = [];
			for (const thinkingBlock of message.thinking ?? []) {
				if (thinkingBlock.content.length > 0) {
					blocks.push({
						thinking: thinkingBlock.content,
						...(thinkingBlock.signature === undefined
							? {}
							: { thinkingSignature: thinkingBlock.signature }),
						type: "thinking",
					});
				}
			}
			if (typeof message.content === "string") {
				if (message.content.length > 0) blocks.push({ text: message.content, type: "text" });
			} else if (Array.isArray(message.content)) {
				for (const part of message.content) {
					if (part.type === "text" && part.content.length > 0) {
						blocks.push({ text: part.content, type: "text" });
					}
				}
			}
			for (const call of message.toolCalls ?? []) {
				toolNamesByCallId.set(call.id, call.function.name);
				blocks.push({
					arguments: parseToolCallArguments(call.function.arguments),
					id: call.id,
					name: call.function.name,
					type: "toolCall",
				});
			}
			converted.push({
				api: piModel.api,
				content: blocks.length === 0 ? [{ text: "", type: "text" }] : blocks,
				model: piModel.id,
				provider: piModel.provider,
				role: "assistant",
				stopReason: (message.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop",
				timestamp: now,
				usage: {
					cacheRead: 0,
					cacheWrite: 0,
					cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
					input: 0,
					output: 0,
					totalTokens: 0,
				},
			});
			continue;
		}

		if (message.role === "tool") {
			const callId = message.toolCallId ?? randomUUID();
			const toolName = toolNamesByCallId.get(callId) ?? message.name ?? "tool";
			const text = toolResultText(message.content);
			const resultMessage: PiToolResultMessage = {
				content: [{ text, type: "text" }],
				isError: message.error !== undefined,
				role: "toolResult",
				timestamp: now,
				toolCallId: callId,
				toolName,
			};
			converted.push(resultMessage);
		}
	}

	return converted;
}

function toPiSystemPrompt(systemPrompts: readonly SystemPrompt[] | undefined): string | undefined {
	if (systemPrompts === undefined || systemPrompts.length === 0) return undefined;
	const parts = systemPrompts
		.map((prompt) => (typeof prompt === "string" ? prompt : prompt.content))
		.map((text) => text.trim())
		.filter((text) => text.length > 0);
	return parts.length === 0 ? undefined : parts.join("\n\n");
}

function toPiTools(tools: TextOptions["tools"]): PiTool[] | undefined {
	if (tools === undefined || tools.length === 0) return undefined;
	return tools.map((tool) => {
		const schema =
			tool.inputSchema === undefined
				? { properties: {}, type: "object" }
				: (convertSchemaToJsonSchema(tool.inputSchema) ?? { properties: {}, type: "object" });
		return {
			description: tool.description,
			name: tool.name,
			parameters: schema as Record<string, unknown>,
		};
	});
}

function toTokenUsage(usage: {
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly input: number;
	readonly output: number;
	readonly totalTokens: number;
}): TokenUsage {
	return {
		completionTokens: usage.output,
		promptTokens: usage.input,
		...(usage.cacheRead > 0 || usage.cacheWrite > 0
			? {
					promptTokensDetails: {
						cacheWriteTokens: usage.cacheWrite,
						cachedTokens: usage.cacheRead,
					},
				}
			: {}),
		totalTokens: usage.totalTokens,
	};
}

class ModelPortTextAdapter extends BaseTextAdapter<
	string,
	Record<string, unknown>,
	readonly Modality[],
	DefaultMessageMetadataByModality
> {
	readonly name: string;
	override readonly provider: string;
	override readonly api: string;
	override readonly inputModalities: readonly Modality[];
	readonly contextWindow: number;
	private readonly port: ModelPort;
	private readonly piModel: PiModel<PiApi>;
	private readonly defaultThinking: PiThinkingLevel | undefined;

	constructor(
		port: ModelPort,
		piModel: PiModel<PiApi>,
		options?: {
			readonly thinking?:
				| "off"
				| "minimal"
				| "low"
				| "medium"
				| "high"
				| "xhigh"
				| "max"
				| undefined;
		},
	) {
		super({}, piModel.id);
		this.port = port;
		this.piModel = piModel;
		this.name = piModel.provider;
		this.provider = piModel.provider;
		this.api = piModel.api;
		this.inputModalities = piModel.input.flatMap((modality): Modality[] =>
			modality === "text" || modality === "image" ? [modality] : [],
		);
		this.contextWindow = piModel.contextWindow;
		this.defaultThinking =
			options?.thinking === "off"
				? undefined
				: options?.thinking === "xhigh" || options?.thinking === "max"
					? "high"
					: options?.thinking;
	}

	private buildPiContext(options: TextOptions<Record<string, unknown>>): PiContext {
		const systemPrompt = toPiSystemPrompt(options.systemPrompts);
		const tools = toPiTools(options.tools);
		return {
			messages: toPiMessages(options.messages, this.piModel),
			...(systemPrompt === undefined ? {} : { systemPrompt }),
			...(tools === undefined ? {} : { tools }),
		};
	}

	private buildStreamOptions(options: TextOptions<Record<string, unknown>>): SimpleStreamOptions {
		const signal =
			options.request instanceof Request ? options.request.signal : options.request?.signal;
		const effectiveSignal = signal ?? options.abortController?.signal;
		const reasoning = toPiThinkingLevel(options.reasoning) ?? this.defaultThinking;
		const modelOpts = options.modelOptions ?? {};
		const temperature =
			typeof modelOpts.temperature === "number" ? modelOpts.temperature : undefined;
		const maxTokens = typeof modelOpts.maxTokens === "number" ? modelOpts.maxTokens : undefined;
		const samplingParams: Record<string, unknown> = {};
		if (modelOpts.top_p !== undefined) samplingParams.top_p = modelOpts.top_p;
		if (modelOpts.stop !== undefined) samplingParams.stop = modelOpts.stop;
		return {
			...(effectiveSignal === undefined ? {} : { signal: effectiveSignal }),
			...(reasoning === undefined ? {} : { reasoning }),
			...(temperature === undefined ? {} : { temperature }),
			...(maxTokens === undefined ? {} : { maxTokens }),
			...(Object.keys(samplingParams).length === 0 ? {} : { samplingParams }),
			...(options.threadId === undefined ? {} : { sessionId: options.threadId }),
		};
	}

	async *chatStream(
		options: TextOptions<Record<string, unknown>>,
	): AsyncIterable<AdapterYieldChunk> {
		const runId = options.runId ?? randomUUID();
		const threadId = options.threadId;
		const model = this.piModel.id;
		const context = this.buildPiContext(options);
		const streamOpts = this.buildStreamOptions(options);
		const eventStream = this.port.models.streamSimple(this.piModel, context, streamOpts);

		let runStartedEmitted = false;
		const openTextIds = new Map<number, string>();
		const openThinkingIds = new Map<number, string>();
		const emittedToolCallIds = new Set<string>();
		const toolStates = new Map<
			number,
			{
				readonly bufferedDeltas: string[];
				id: string;
				name: string;
				started: boolean;
			}
		>();

		const emitRunStarted = (timestamp: number): AdapterYieldChunk => {
			runStartedEmitted = true;
			return {
				model,
				runId,
				threadId: threadId ?? "",
				timestamp,
				type: EventType.RUN_STARTED,
			};
		};

		for await (const event of eventStream) {
			const now = Date.now();
			switch (event.type) {
				case "start": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					break;
				}
				case "text_start": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					const messageId = `${runId}-text-${event.contentIndex}`;
					openTextIds.set(event.contentIndex, messageId);
					yield {
						messageId,
						model,
						role: "assistant",
						timestamp: now,
						type: EventType.TEXT_MESSAGE_START,
					};
					break;
				}
				case "text_delta": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					let messageId = openTextIds.get(event.contentIndex);
					if (messageId === undefined) {
						messageId = `${runId}-text-${event.contentIndex}`;
						openTextIds.set(event.contentIndex, messageId);
						yield {
							messageId,
							model,
							role: "assistant",
							timestamp: now,
							type: EventType.TEXT_MESSAGE_START,
						};
					}
					if (event.delta.length > 0) {
						yield {
							delta: event.delta,
							messageId,
							model,
							timestamp: now,
							type: EventType.TEXT_MESSAGE_CONTENT,
						};
					}
					break;
				}
				case "text_end": {
					const messageId = openTextIds.get(event.contentIndex);
					if (messageId !== undefined) {
						openTextIds.delete(event.contentIndex);
						yield {
							messageId,
							model,
							timestamp: now,
							type: EventType.TEXT_MESSAGE_END,
						};
					}
					break;
				}
				case "thinking_start": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					const messageId = `${runId}-thinking-${event.contentIndex}`;
					openThinkingIds.set(event.contentIndex, messageId);
					yield { messageId, timestamp: now, type: EventType.REASONING_START };
					yield {
						messageId,
						role: "reasoning",
						timestamp: now,
						type: EventType.REASONING_MESSAGE_START,
					};
					break;
				}
				case "thinking_delta": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					let messageId = openThinkingIds.get(event.contentIndex);
					if (messageId === undefined) {
						messageId = `${runId}-thinking-${event.contentIndex}`;
						openThinkingIds.set(event.contentIndex, messageId);
						yield { messageId, timestamp: now, type: EventType.REASONING_START };
						yield {
							messageId,
							role: "reasoning",
							timestamp: now,
							type: EventType.REASONING_MESSAGE_START,
						};
					}
					if (event.delta.length > 0) {
						yield {
							delta: event.delta,
							messageId,
							timestamp: now,
							type: EventType.REASONING_MESSAGE_CONTENT,
						};
					}
					break;
				}
				case "thinking_end": {
					const messageId = openThinkingIds.get(event.contentIndex);
					if (messageId !== undefined) {
						openThinkingIds.delete(event.contentIndex);
						yield { messageId, timestamp: now, type: EventType.REASONING_MESSAGE_END };
						yield { messageId, timestamp: now, type: EventType.REASONING_END };
					}
					break;
				}
				case "toolcall_start": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					const block = event.partial.content[event.contentIndex];
					const id =
						block !== undefined && block.type === "toolCall" && block.id.length > 0
							? block.id
							: `${runId}-call-${event.contentIndex}`;
					const name = block !== undefined && block.type === "toolCall" ? block.name.trim() : "";
					const state = {
						bufferedDeltas: [] as string[],
						id,
						name,
						started: name.length > 0,
					};
					toolStates.set(event.contentIndex, state);
					if (state.started) {
						emittedToolCallIds.add(id);
						yield {
							index: event.contentIndex,
							model,
							timestamp: now,
							toolCallId: id,
							toolCallName: name,
							type: EventType.TOOL_CALL_START,
						};
					}
					break;
				}
				case "toolcall_delta": {
					let state = toolStates.get(event.contentIndex);
					if (state === undefined) {
						state = {
							bufferedDeltas: [],
							id: `${runId}-call-${event.contentIndex}`,
							name: "",
							started: false,
						};
						toolStates.set(event.contentIndex, state);
					}
					if (event.delta.length > 0) {
						if (state.started) {
							yield {
								delta: event.delta,
								model,
								timestamp: now,
								toolCallId: state.id,
								type: EventType.TOOL_CALL_ARGS,
							};
						} else {
							state.bufferedDeltas.push(event.delta);
						}
					}
					break;
				}
				case "toolcall_end": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					const state = toolStates.get(event.contentIndex);
					toolStates.delete(event.contentIndex);
					const id =
						event.toolCall.id.length > 0
							? event.toolCall.id
							: (state?.id ?? `${runId}-call-${event.contentIndex}`);
					const name = event.toolCall.name.trim() || state?.name || "";
					if (name.length === 0) break;
					if (state === undefined || !state.started) {
						emittedToolCallIds.add(id);
						yield {
							index: event.contentIndex,
							model,
							timestamp: now,
							toolCallId: id,
							toolCallName: name,
							type: EventType.TOOL_CALL_START,
						};
						const argsText = JSON.stringify(event.toolCall.arguments ?? {});
						yield {
							delta: argsText,
							model,
							timestamp: now,
							toolCallId: id,
							type: EventType.TOOL_CALL_ARGS,
						};
					}
					yield {
						model,
						timestamp: now,
						toolCallId: id,
						type: EventType.TOOL_CALL_END,
					};
					break;
				}
				case "done": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					for (const [idx, messageId] of openTextIds) {
						openTextIds.delete(idx);
						yield { messageId, model, timestamp: now, type: EventType.TEXT_MESSAGE_END };
					}
					for (const [idx, messageId] of openThinkingIds) {
						openThinkingIds.delete(idx);
						yield { messageId, timestamp: now, type: EventType.REASONING_MESSAGE_END };
						yield { messageId, timestamp: now, type: EventType.REASONING_END };
					}
					// Flush any tool calls that were emitted only in the final message without toolcall_* events
					if (event.reason === "toolUse") {
						let callIndex = 0;
						for (const block of event.message.content) {
							if (block.type !== "toolCall") continue;
							const callName = block.name.trim();
							if (callName.length === 0) continue;
							const callId = block.id.length > 0 ? block.id : `${runId}-call-${callIndex}`;
							if (emittedToolCallIds.has(callId)) {
								callIndex += 1;
								continue;
							}
							emittedToolCallIds.add(callId);
							yield {
								index: callIndex,
								model,
								timestamp: now,
								toolCallId: callId,
								toolCallName: callName,
								type: EventType.TOOL_CALL_START,
							};
							yield {
								delta: JSON.stringify(block.arguments ?? {}),
								model,
								timestamp: now,
								toolCallId: callId,
								type: EventType.TOOL_CALL_ARGS,
							};
							yield {
								model,
								timestamp: now,
								toolCallId: callId,
								type: EventType.TOOL_CALL_END,
							};
							callIndex += 1;
						}
					}
					const finishReason =
						event.reason === "toolUse"
							? "tool_calls"
							: event.reason === "length"
								? "length"
								: "stop";
					yield {
						finishReason,
						model,
						runId,
						threadId: threadId ?? "",
						timestamp: now,
						type: EventType.RUN_FINISHED,
						usage: toTokenUsage(event.message.usage),
					};
					break;
				}
				case "error": {
					if (!runStartedEmitted) yield emitRunStarted(now);
					const message = event.error.errorMessage ?? `Model call ${event.reason}`;
					yield {
						error: { message },
						message,
						model,
						timestamp: now,
						type: EventType.RUN_ERROR,
					};
					break;
				}
			}
		}
	}

	async structuredOutput(
		options: StructuredOutputOptions<Record<string, unknown>>,
	): Promise<StructuredOutputResult<unknown>> {
		const context = this.buildPiContext(options.chatOptions);
		const streamOpts = this.buildStreamOptions(options.chatOptions);
		const message = await this.port.models.completeSimple(this.piModel, context, streamOpts);
		const rawText = message.content
			.filter((block): block is TextContent => block.type === "text")
			.map((block) => block.text)
			.join("");
		return {
			data: JSON.parse(rawText),
			model: message.model,
			rawText,
			usage: toTokenUsage(message.usage),
		};
	}
}

/**
 * Bridge a legacy `@earendil-works/pi-ai` `ModelPort` into a TanStack AI `BaseTextAdapter`.
 * Falls back to the port's default `(providerId, modelId)` when the requested ref is absent.
 */
export function modelPortToTextAdapter(
	port: ModelPort,
	ref?: { readonly modelId?: string; readonly providerId?: string },
	options?: {
		readonly thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | undefined;
	},
): AnyTextAdapter {
	const providerId = ref?.providerId ?? port.providerId;
	const modelId = ref?.modelId ?? port.modelId;
	const resolved =
		port.models.getModel(providerId, modelId) ??
		port.models.getModel(port.providerId, port.modelId) ??
		port.models.getModels()[0];
	if (resolved === undefined) {
		throw new Error(`No model found in ModelPort for ${providerId}/${modelId}`);
	}
	return new ModelPortTextAdapter(port, resolved, options);
}

/** Create a deterministic TanStack AI fake text adapter for tests with zero network access. */
export function createFakeTextAdapter(responses?: readonly string[]): AnyTextAdapter {
	const adapter = fakeText({
		contextWindow: 128_000,
		input: ["text"],
		model: "fake-deterministic",
	});
	if (responses !== undefined) {
		adapter.setResponses(responses.map((text) => ({ text })));
	}
	return adapter;
}
