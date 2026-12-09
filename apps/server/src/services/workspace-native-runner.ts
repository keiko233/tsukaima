import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import {
	EventType,
	toolDefinition,
	type AdapterYieldChunk,
	type AnyTextAdapter,
	type AnyTool,
	type ContentPart,
	type JSONSchema,
	type TextOptions,
} from "@tanstack/ai";
import {
	BaseTextAdapter,
	type StructuredOutputOptions,
	type StructuredOutputResult,
} from "@tanstack/ai/adapters";
import {
	createHarnessHost,
	defineHarness,
	type AnyHarness,
	type HarnessHost,
	type HarnessPersistence,
} from "@tanstack/ai-harness";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { z } from "zod";
import {
	createTanStackWorkspaceRunner,
	RESERVED_WORKSPACE_TOOL_NAMES,
	TANSTACK_WORKSPACE_HARNESS_NAME,
	type SandboxExecutor,
	type TanStackWorkspaceEvent,
	type TanStackWorkspaceNativeToolName,
	type TanStackWorkspaceRunner,
	type TanStackWorkspaceRunResult,
} from "@tsukaima/coding";
import {
	assertNoCodingToolsOnChatSurface,
	modelPortToTextAdapter,
	type Api,
	type AssistantMessageEvent,
	type ConversationAgentSettings,
	type ImageContent,
	type LiveRunSnapshot,
	type Message as PiMessage,
	type Model,
	type ModelContext as PiContext,
	type ModelPort,
	type Models,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type ToolCall as PiToolCall,
	type TsukaimaToolRegistration,
	type Usage as PiUsage,
} from "@tsukaima/core";
import type { SessionContextStats, WorkspaceTodoStatus } from "@tsukaima/contracts";
import {
	chatObjects,
	codingTasks,
	conversations,
	messages,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry, PluginModelProvider } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { record as recordOf } from "../records.ts";
import type { ConversationRunAnchor, ConversationRunService } from "./conversation-runs.ts";
import type { MediaService } from "./media-service.ts";
import type { WorkspaceReferenceService } from "./workspace-references.ts";
import type { WorkspaceTodoService } from "./workspace-todos.ts";
import type { GitIdentity } from "./git-identity.ts";
import {
	createWorkspaceProviderSession,
	type WorkspaceProviderOutputFile,
} from "./workspace-provider-session.ts";
import {
	RUNTIME_RESTART_DEFAULT_DELAY_SECONDS,
	RUNTIME_RESTART_MAX_DELAY_SECONDS,
	RUNTIME_RESTART_MAX_REASON_LENGTH,
	type AdminRuntimeRestartPort,
} from "./admin-runtime-tools.ts";
import { createWorkspaceToolCompressionTools } from "./tool-compression-tools.ts";
import type { ToolCompressionService } from "./tool-compression.ts";
import {
	createMaintenanceDataHygieneTools,
	type DataHygieneToolRun,
} from "./data-hygiene-tools.ts";
import type { DataHygieneService, DataHygieneStickerPort } from "./data-hygiene.ts";
import type { MemoryService } from "./memory-service.ts";

export const WORKSPACE_NATIVE_LIVE_RUN_INTERVAL_MS = 120;

const DEFAULT_CONTEXT_WINDOW = 128_000;
const CHARS_PER_ESTIMATED_TOKEN = 4;

const DEFAULT_PATH_ALLOWLIST = ["."] as const;
/**
 * The allowlist copied into every coding task before worktree-wide access was enabled. Resumed
 * tasks still carry it, so the runner widens exactly this old default and leaves custom narrow
 * allowlists untouched.
 */
const LEGACY_DEFAULT_PATH_ALLOWLIST = [
	"README.md",
	"apps",
	"docs",
	"package.json",
	"packages",
	"plugins",
	"src",
	"tests",
	"tools",
] as const;
const DEFAULT_ALLOWED_COMMANDS = ["bun", "git", "rg"] as const;

function codingPathAllowlist(allowlist: readonly string[]): readonly string[] {
	const isLegacyDefault =
		allowlist.length === LEGACY_DEFAULT_PATH_ALLOWLIST.length &&
		LEGACY_DEFAULT_PATH_ALLOWLIST.every((entry) => allowlist.includes(entry));
	return allowlist.length === 0 || isLegacyDefault ? [...DEFAULT_PATH_ALLOWLIST] : [...allowlist];
}

export const WORKSPACE_NATIVE_TASK_CONSTRAINTS = {
	allowedCommands: [...DEFAULT_ALLOWED_COMMANDS],
	maxOutputBytes: 64 * 1024,
	pathAllowlist: [...DEFAULT_PATH_ALLOWLIST],
	timeoutMs: 120_000,
} as const;

export const SANDBOX_TASK_CONSTRAINTS = {
	allowedCommands: [
		"awk",
		"base64",
		"bash",
		"basename",
		"bun",
		"cat",
		"chmod",
		"cp",
		"cut",
		"date",
		"diff",
		"dirname",
		"echo",
		"env",
		"file",
		"find",
		"grep",
		"gunzip",
		"gzip",
		"head",
		"hostname",
		"iconv",
		"jq",
		"ln",
		"ls",
		"mkdir",
		"mv",
		"node",
		"pandoc",
		"pdftotext",
		"printf",
		"pwd",
		"python3",
		"realpath",
		"rg",
		"rm",
		"sed",
		"sh",
		"sha256sum",
		"sort",
		"stat",
		"tail",
		"tar",
		"tee",
		"touch",
		"tr",
		"uname",
		"uniq",
		"unzip",
		"wc",
		"which",
		"xargs",
		"zip",
	] as const,
	maxFileBytes: 32 * 1024 * 1024,
	maxOutputBytes: 256 * 1024,
	maxWriteBytes: 8 * 1024 * 1024,
	pathAllowlist: ["."],
	timeoutMs: 120_000,
} as const;

/** Resolved TanStack AI adapter with optional context window metadata for context stats. */
export interface WorkspaceResolvedAdapter {
	readonly adapter: AnyTextAdapter;
	readonly contextWindow?: number | undefined;
}

/** Legacy Pi-shaped tool definition accepted as an additional workspace tool. */
export interface LegacyWorkspaceToolDefinition {
	readonly description: string;
	execute(
		toolCallId: string,
		args: unknown,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	): Promise<unknown> | unknown;
	readonly label?: string;
	readonly name: string;
	readonly parameters: unknown;
}

export type WorkspaceAdditionalTool = AnyTool | LegacyWorkspaceToolDefinition;

/** Legacy Pi model runtime shape accepted during the PR 3..PR 6 transition. */
export interface LegacyWorkspaceModelResolution {
	readonly model: Model<Api>;
	readonly models?: Pick<Models, "completeSimple" | "streamSimple">;
	readonly runtime?: {
		readonly getModel?: (provider: string, id: string) => Model<Api> | undefined;
		readonly streamSimple?: Models["streamSimple"];
		readonly completeSimple?: Models["completeSimple"];
	};
}

export type WorkspaceModelResolution =
	| AnyTextAdapter
	| WorkspaceResolvedAdapter
	| ModelPort
	| LegacyWorkspaceModelResolution;

type AdapterModalities = readonly ("text" | "image")[];
type AdapterMessageMetadata = {
	text: unknown;
	image: unknown;
	audio: unknown;
	video: unknown;
	document: unknown;
};

const ZERO_PI_USAGE: PiUsage = {
	cacheRead: 0,
	cacheWrite: 0,
	cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
	input: 0,
	output: 0,
	totalTokens: 0,
};

function estimateTextTokens(text: string): number {
	if (text.length === 0) return 0;
	return Math.ceil(Buffer.byteLength(text, "utf-8") / CHARS_PER_ESTIMATED_TOKEN);
}

function isTextAdapter(value: unknown): value is AnyTextAdapter {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { readonly chatStream?: unknown; readonly kind?: unknown };
	return candidate.kind === "text" && typeof candidate.chatStream === "function";
}

function isModelPort(value: unknown): value is ModelPort {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { readonly models?: { readonly getModel?: unknown } };
	return typeof candidate.models?.getModel === "function";
}

function parseJsonObject(raw: string): Record<string, PiToolCall["arguments"][string]> {
	if (raw.trim().length === 0) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, PiToolCall["arguments"][string]>)
			: {};
	} catch {
		return {};
	}
}

function contentPartToPi(part: ContentPart): TextContent | ImageContent | undefined {
	if (part.type === "text") {
		return { text: part.content, type: "text" };
	}
	if (part.type === "image" && part.source.type === "data") {
		return { data: part.source.value, mimeType: part.source.mimeType, type: "image" };
	}
	return undefined;
}

function toPiReasoningLevel(
	reasoning: TextOptions["reasoning"],
): SimpleStreamOptions["reasoning"] | undefined {
	if (reasoning === undefined) return undefined;
	const level =
		typeof reasoning === "object" && reasoning !== null && "level" in reasoning
			? (reasoning as { readonly level?: unknown }).level
			: reasoning;
	switch (level) {
		case "minimal":
		case "low":
		case "medium":
		case "high":
		case "xhigh":
			return level;
		case "max":
			return "xhigh";
		default:
			return undefined;
	}
}

function toPiContext(options: TextOptions, model: Model<Api>): PiContext {
	const systemPrompt = (options.systemPrompts ?? [])
		.map((prompt) => (typeof prompt === "string" ? prompt : prompt.content))
		.filter((text) => text.length > 0)
		.join("\n\n");
	const toolNameByCallId = new Map<string, string>();
	const piMessages: PiMessage[] = [];
	const baseTimestamp = Date.now();

	for (const [index, msg] of options.messages.entries()) {
		const timestamp = msg.createdAt?.getTime() ?? baseTimestamp + index;
		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				piMessages.push({ content: msg.content, role: "user", timestamp });
			} else if (Array.isArray(msg.content)) {
				const parts = msg.content
					.map((part) => contentPartToPi(part))
					.filter((part): part is TextContent | ImageContent => part !== undefined);
				piMessages.push({
					content: parts.length > 0 ? parts : "",
					role: "user",
					timestamp,
				});
			} else {
				piMessages.push({ content: "", role: "user", timestamp });
			}
			continue;
		}
		if (msg.role === "assistant") {
			const blocks: (TextContent | ThinkingContent | PiToolCall)[] = [];
			for (const thinking of msg.thinking ?? []) {
				blocks.push({
					thinking: thinking.content,
					type: "thinking",
					...(thinking.signature === undefined ? {} : { thinkingSignature: thinking.signature }),
					...(thinking.redacted === undefined ? {} : { redacted: thinking.redacted }),
				});
			}
			if (typeof msg.content === "string" && msg.content.length > 0) {
				blocks.push({ text: msg.content, type: "text" });
			} else if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (part.type === "text" && part.content.length > 0) {
						blocks.push({ text: part.content, type: "text" });
					}
				}
			}
			for (const call of msg.toolCalls ?? []) {
				toolNameByCallId.set(call.id, call.function.name);
				blocks.push({
					arguments: parseJsonObject(call.function.arguments),
					id: call.id,
					name: call.function.name,
					type: "toolCall",
				});
			}
			piMessages.push({
				api: model.api,
				content: blocks,
				model: model.id,
				provider: model.provider,
				role: "assistant",
				stopReason: (msg.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop",
				timestamp,
				usage: ZERO_PI_USAGE,
			});
			continue;
		}
		if (msg.role === "tool") {
			const toolCallId = msg.toolCallId ?? "";
			const toolName = toolNameByCallId.get(toolCallId) ?? msg.name ?? "";
			const isError = typeof msg.error === "string" && msg.error.length > 0;
			let content: (TextContent | ImageContent)[];
			if (typeof msg.content === "string") {
				content = [{ text: msg.content, type: "text" }];
			} else if (Array.isArray(msg.content)) {
				content = msg.content
					.map((part) => contentPartToPi(part))
					.filter((part): part is TextContent | ImageContent => part !== undefined);
				if (content.length === 0) {
					content = [{ text: msg.error ?? "", type: "text" }];
				}
			} else {
				content = [{ text: msg.error ?? "", type: "text" }];
			}
			piMessages.push({
				content,
				isError,
				role: "toolResult",
				timestamp,
				toolCallId,
				toolName,
			});
		}
	}

	const tools = (options.tools ?? []).map((tool) => ({
		description: tool.description,
		name: tool.name,
		parameters:
			typeof tool.inputSchema === "object" && tool.inputSchema !== null
				? (tool.inputSchema as Record<string, unknown>)
				: { properties: {}, type: "object" },
	}));

	return {
		messages: piMessages,
		...(systemPrompt.length > 0 ? { systemPrompt } : {}),
		...(tools.length > 0 ? { tools } : {}),
	};
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function nextEventWithAbort(
	iterator: AsyncIterator<AssistantMessageEvent>,
	signal: AbortSignal | undefined,
): Promise<IteratorResult<AssistantMessageEvent>> {
	if (signal === undefined) return iterator.next();
	if (isSignalAborted(signal)) return Promise.resolve({ done: true, value: undefined });
	return new Promise<IteratorResult<AssistantMessageEvent>>((resolve, reject) => {
		const onAbort = (): void => {
			void iterator.return?.().catch(() => undefined);
			resolve({ done: true, value: undefined });
		};
		signal.addEventListener("abort", onAbort, { once: true });
		iterator.next().then(
			(result) => {
				signal.removeEventListener("abort", onAbort);
				resolve(result);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

function mapFinishReason(
	reason: Extract<AssistantMessageEvent, { readonly type: "done" }>["reason"],
): "length" | "stop" | "tool_calls" {
	switch (reason) {
		case "length":
			return "length";
		case "toolUse":
			return "tool_calls";
		default:
			return "stop";
	}
}

interface PendingPiToolCall {
	argsBuffer: string;
	readonly index: number;
	started: boolean;
	toolCallId: string | undefined;
	toolName: string | undefined;
}

/**
 * Compatibility `BaseTextAdapter` wrapping a legacy Pi `ModelPort` / `streamSimple` runtime
 * so existing callers and fake `ModelPort` test fixtures run inside `TanStackWorkspaceRunner`
 * until PR 6 removes `pi-ai`.
 */
export class ModelPortTextAdapter extends BaseTextAdapter<
	string,
	Record<string, unknown>,
	AdapterModalities,
	AdapterMessageMetadata
> {
	readonly name: string;
	override readonly api: string;
	override readonly provider: string;
	override readonly inputModalities: AdapterModalities;
	readonly contextWindow: number;
	readonly #piModel: Model<Api>;
	readonly #streamSimple: Models["streamSimple"];
	readonly #completeSimple: Models["completeSimple"] | undefined;

	constructor(input: {
		readonly completeSimple?: Models["completeSimple"] | undefined;
		readonly model: Model<Api>;
		readonly streamSimple: Models["streamSimple"];
	}) {
		super({}, input.model.id);
		this.#piModel = input.model;
		this.#streamSimple = input.streamSimple;
		this.#completeSimple = input.completeSimple;
		this.name = input.model.provider;
		this.provider = input.model.provider;
		this.api = input.model.api;
		this.contextWindow = input.model.contextWindow;
		this.inputModalities = input.model.input.filter(
			(modality): modality is "text" | "image" => modality === "text" || modality === "image",
		);
	}

	async *chatStream(
		options: TextOptions<Record<string, unknown>>,
	): AsyncIterable<AdapterYieldChunk> {
		const signal = options.request?.signal ?? options.abortController?.signal;
		if (isSignalAborted(signal)) return;
		const runId = options.runId ?? this.generateId();
		const threadId = options.threadId ?? "";
		const modelId = this.#piModel.id;
		const reasoning = toPiReasoningLevel(options.reasoning);
		const piContext = toPiContext(options, this.#piModel);
		const streamOptions: SimpleStreamOptions = {
			...(reasoning === undefined ? {} : { reasoning }),
			...(options.threadId === undefined ? {} : { sessionId: options.threadId }),
			...(signal === undefined ? {} : { signal }),
		};

		const stream = this.#streamSimple(this.#piModel, piContext, streamOptions);
		const iterator = stream[Symbol.asyncIterator]();
		const thinkingMessageIds = new Map<number, string>();
		const textMessageIds = new Map<number, string>();
		const toolCalls = new Map<number, PendingPiToolCall>();
		let toolCounter = 0;
		let runStarted = false;
		let runFinished = false;

		const buildRunStarted = (): AdapterYieldChunk => {
			runStarted = true;
			return {
				model: modelId,
				runId,
				threadId,
				timestamp: Date.now(),
				type: EventType.RUN_STARTED,
				...(options.parentRunId === undefined ? {} : { parentRunId: options.parentRunId }),
			};
		};

		try {
			while (true) {
				const step = await nextEventWithAbort(iterator, signal);
				if (step.done) break;
				const event = step.value;
				if (isSignalAborted(signal)) break;

				switch (event.type) {
					case "start": {
						if (!runStarted) yield buildRunStarted();
						break;
					}
					case "thinking_start": {
						if (!runStarted) yield buildRunStarted();
						const messageId = `${runId}-thinking-${event.contentIndex}`;
						thinkingMessageIds.set(event.contentIndex, messageId);
						yield {
							messageId,
							timestamp: Date.now(),
							type: EventType.REASONING_START,
						};
						yield {
							messageId,
							role: "reasoning",
							timestamp: Date.now(),
							type: EventType.REASONING_MESSAGE_START,
						};
						break;
					}
					case "thinking_delta": {
						if (!runStarted) yield buildRunStarted();
						let messageId = thinkingMessageIds.get(event.contentIndex);
						if (messageId === undefined) {
							messageId = `${runId}-thinking-${event.contentIndex}`;
							thinkingMessageIds.set(event.contentIndex, messageId);
							yield { messageId, timestamp: Date.now(), type: EventType.REASONING_START };
							yield {
								messageId,
								role: "reasoning",
								timestamp: Date.now(),
								type: EventType.REASONING_MESSAGE_START,
							};
						}
						yield {
							delta: event.delta,
							messageId,
							timestamp: Date.now(),
							type: EventType.REASONING_MESSAGE_CONTENT,
						};
						break;
					}
					case "thinking_end": {
						const messageId = thinkingMessageIds.get(event.contentIndex);
						if (messageId !== undefined) {
							yield {
								messageId,
								timestamp: Date.now(),
								type: EventType.REASONING_MESSAGE_END,
							};
							yield {
								messageId,
								timestamp: Date.now(),
								type: EventType.REASONING_END,
							};
						}
						break;
					}
					case "text_start": {
						if (!runStarted) yield buildRunStarted();
						const messageId = `${runId}-text-${event.contentIndex}`;
						textMessageIds.set(event.contentIndex, messageId);
						yield {
							messageId,
							model: modelId,
							role: "assistant",
							timestamp: Date.now(),
							type: EventType.TEXT_MESSAGE_START,
						};
						break;
					}
					case "text_delta": {
						if (!runStarted) yield buildRunStarted();
						let messageId = textMessageIds.get(event.contentIndex);
						if (messageId === undefined) {
							messageId = `${runId}-text-${event.contentIndex}`;
							textMessageIds.set(event.contentIndex, messageId);
							yield {
								messageId,
								model: modelId,
								role: "assistant",
								timestamp: Date.now(),
								type: EventType.TEXT_MESSAGE_START,
							};
						}
						yield {
							delta: event.delta,
							messageId,
							model: modelId,
							timestamp: Date.now(),
							type: EventType.TEXT_MESSAGE_CONTENT,
						};
						break;
					}
					case "text_end": {
						const messageId = textMessageIds.get(event.contentIndex);
						if (messageId !== undefined) {
							yield {
								messageId,
								model: modelId,
								timestamp: Date.now(),
								type: EventType.TEXT_MESSAGE_END,
							};
						}
						break;
					}
					case "toolcall_start": {
						if (!runStarted) yield buildRunStarted();
						const block = event.partial.content[event.contentIndex];
						const callId = block?.type === "toolCall" && block.id.length > 0 ? block.id : undefined;
						const toolName =
							block?.type === "toolCall" && block.name.length > 0 ? block.name : undefined;
						const index = toolCounter++;
						const started = callId !== undefined && toolName !== undefined;
						toolCalls.set(event.contentIndex, {
							argsBuffer: "",
							index,
							started,
							toolCallId: callId,
							toolName,
						});
						if (started) {
							yield {
								index,
								model: modelId,
								timestamp: Date.now(),
								toolCallId: callId,
								toolCallName: toolName,
								type: EventType.TOOL_CALL_START,
							};
						}
						break;
					}
					case "toolcall_delta": {
						if (!runStarted) yield buildRunStarted();
						let entry = toolCalls.get(event.contentIndex);
						if (entry === undefined) {
							entry = {
								argsBuffer: "",
								index: toolCounter++,
								started: false,
								toolCallId: undefined,
								toolName: undefined,
							};
							toolCalls.set(event.contentIndex, entry);
						}
						if (entry.started && entry.toolCallId !== undefined) {
							yield {
								delta: event.delta,
								model: modelId,
								timestamp: Date.now(),
								toolCallId: entry.toolCallId,
								type: EventType.TOOL_CALL_ARGS,
							};
						} else {
							entry.argsBuffer += event.delta;
						}
						break;
					}
					case "toolcall_end": {
						if (!runStarted) yield buildRunStarted();
						const call = event.toolCall;
						const entry = toolCalls.get(event.contentIndex);
						const index = entry?.index ?? toolCounter++;
						if (!entry?.started) {
							yield {
								index,
								model: modelId,
								timestamp: Date.now(),
								toolCallId: call.id,
								toolCallName: call.name,
								type: EventType.TOOL_CALL_START,
							};
							const argsDelta =
								entry !== undefined && entry.argsBuffer.length > 0
									? entry.argsBuffer
									: JSON.stringify(call.arguments ?? {});
							yield {
								delta: argsDelta,
								model: modelId,
								timestamp: Date.now(),
								toolCallId: call.id,
								type: EventType.TOOL_CALL_ARGS,
							};
						}
						yield {
							model: modelId,
							timestamp: Date.now(),
							toolCallId: call.id,
							type: EventType.TOOL_CALL_END,
						};
						toolCalls.delete(event.contentIndex);
						break;
					}
					case "done": {
						if (!runStarted) yield buildRunStarted();
						runFinished = true;
						const usage = event.message.usage;
						yield {
							finishReason: mapFinishReason(event.reason),
							model: modelId,
							runId,
							threadId,
							timestamp: Date.now(),
							type: EventType.RUN_FINISHED,
							usage: {
								completionTokens: usage.output,
								promptTokens: usage.input,
								totalTokens: usage.totalTokens,
							},
						};
						break;
					}
					case "error": {
						if (event.reason === "aborted" || isSignalAborted(signal)) {
							return;
						}
						if (!runStarted) yield buildRunStarted();
						runFinished = true;
						const message = event.error.errorMessage ?? "Workspace model stream failed";
						yield {
							error: { message },
							message,
							model: modelId,
							timestamp: Date.now(),
							type: EventType.RUN_ERROR,
						};
						return;
					}
				}
			}
			if (!isSignalAborted(signal) && runStarted && !runFinished) {
				yield {
					finishReason: "stop",
					model: modelId,
					runId,
					threadId,
					timestamp: Date.now(),
					type: EventType.RUN_FINISHED,
				};
			}
		} finally {
			await iterator.return?.().catch(() => undefined);
		}
	}

	async structuredOutput(
		options: StructuredOutputOptions<Record<string, unknown>>,
	): Promise<StructuredOutputResult<unknown>> {
		if (this.#completeSimple !== undefined) {
			const piContext = toPiContext(options.chatOptions, this.#piModel);
			const response = await this.#completeSimple(this.#piModel, piContext, {});
			const rawText = response.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("");
			return {
				data: JSON.parse(rawText) as unknown,
				model: response.model,
				rawText,
				usage: {
					completionTokens: response.usage.output,
					promptTokens: response.usage.input,
					totalTokens: response.usage.totalTokens,
				},
			};
		}
		let rawText = "";
		for await (const chunk of this.chatStream(options.chatOptions)) {
			if (chunk.type === EventType.TEXT_MESSAGE_CONTENT && typeof chunk.delta === "string") {
				rawText += chunk.delta;
			} else if (chunk.type === EventType.RUN_ERROR) {
				throw new Error(chunk.message ?? "Structured output failed");
			}
		}
		return {
			data: JSON.parse(rawText) as unknown,
			model: this.#piModel.id,
			rawText,
		};
	}
}

/** Adapt a host-owned plugin `ModelPort` into a TanStack AI `BaseTextAdapter`. */
export function createModelPortTextAdapter(
	port: ModelPort,
	ref: { readonly modelId: string; readonly providerId: string } = {
		modelId: port.modelId,
		providerId: port.providerId,
	},
): WorkspaceResolvedAdapter {
	const model = port.models.getModel(ref.providerId, ref.modelId);
	if (model === undefined) {
		throw new Error(`Workspace model ${ref.providerId}/${ref.modelId} is not available`);
	}
	return {
		adapter: modelPortToTextAdapter(port, ref),
		contextWindow: model.contextWindow,
	};
}

export interface WorkspaceTaskWorktree {
	readonly analysisOnly: boolean;
	readonly path: string;
	readonly baseRef: string;
	readonly constraints: {
		readonly allowedCommands: readonly string[];
		readonly pathAllowlist: readonly string[];
		readonly maxOutputBytes?: number;
		readonly timeoutMs?: number;
	};
}

export interface WorkspaceNativeDispatchInput {
	readonly context?: string | undefined;
	readonly deliveryMode: "follow-up" | "interrupt" | "steer";
	readonly messageId: string;
	/** Anchor already opened by the shared ingress for a steer; the run itself continues. */
	readonly runAnchor?: ConversationRunAnchor | undefined;
	readonly sessionId: string;
	readonly text: string;
}

export interface WorkspaceRunStartedEvent {
	readonly runId: string;
	readonly sessionId: string;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
}

export interface WorkspaceRunFinishedEvent {
	readonly aborted: boolean;
	readonly assistantText: string;
	readonly failure?: string;
	readonly hasPendingFollowUp?: boolean;
	readonly outputFiles?: readonly WorkspaceProviderOutputFile[];
	readonly recoverable?: boolean;
	readonly sessionId: string;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
}

export interface WorkspaceNativeRunnerOptions {
	readonly additionalTools?: readonly WorkspaceAdditionalTool[] | undefined;
	readonly agentDirRoot: string;
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly emitAfterReply: (payload: {
		readonly channelId: string | null;
		readonly chatObjectId: string;
		readonly deliveryStatus: "sent";
		readonly entryId: string;
		readonly sessionId: string;
		readonly text: string;
	}) => void;
	readonly ensureWorktree: (taskId: string) => Promise<WorkspaceTaskWorktree>;
	readonly executor: () => Promise<SandboxExecutor>;
	readonly sandboxExecutor: () => Promise<SandboxExecutor>;
	readonly gitIdentity: () => Promise<GitIdentity> | GitIdentity;
	readonly logger: Logger;
	readonly media?: MediaService;
	readonly onLiveRun: (
		sessionId: string,
		durableConversationId: string,
		snapshot: LiveRunSnapshot,
	) => void;
	readonly onRunFinished?: (event: WorkspaceRunFinishedEvent) => Promise<void> | void;
	readonly onRunStarted?: (event: WorkspaceRunStartedEvent) => Promise<void> | void;
	readonly authorizeCoding: (sessionId: string) => Promise<boolean>;
	readonly authorizeMaintenance: (sessionId: string) => Promise<boolean>;
	readonly authorizeSandbox: (sessionId: string) => Promise<boolean>;
	readonly persistence?: HarnessPersistence | (() => HarnessPersistence | undefined) | undefined;
	readonly references: WorkspaceReferenceService;
	readonly resolveAdapter?: (ref: {
		readonly modelId: string;
		readonly providerId: string;
	}) =>
		| Promise<AnyTextAdapter | WorkspaceResolvedAdapter>
		| AnyTextAdapter
		| WorkspaceResolvedAdapter;
	readonly resolveAgentSettings: (sessionId: string) => Promise<ConversationAgentSettings>;
	readonly resolveModel?: (ref: {
		readonly modelId: string;
		readonly providerId: string;
	}) => Promise<WorkspaceModelResolution> | WorkspaceModelResolution;
	/**
	 * Optional lookup for providers that implement `runWorkspaceTurn` natively (e.g. ACP CLIs)
	 * instead of running inside `TanStackWorkspaceRunner`.
	 */
	readonly resolveWorkspaceProvider?: (providerId: string) => PluginModelProvider | undefined;
	readonly repositoryRoot: string;
	readonly runs?: (() => ConversationRunService | undefined) | undefined;
	/** Durable restart coordinator exposed to governed workspace turns. */
	readonly runtimeRestart?: AdminRuntimeRestartPort | undefined;
	readonly sessionDirRoot: string;
	readonly sandboxRoot: string;
	readonly sandboxPrompt: (input: {
		readonly goal: string | null;
		readonly sessionId: string;
	}) => string;
	readonly taskPrompt: (input: {
		readonly baseRef: string;
		readonly goal: string | null;
		readonly repositoryRoot: string;
		readonly taskId: string;
	}) => Promise<string> | string;
	readonly todos: WorkspaceTodoService;
	readonly toolCompression?: () => Pick<
		ToolCompressionService,
		"getState" | "resetOverride" | "saveOverride"
	>;
	readonly dataHygiene?: () => Pick<DataHygieneService, "recordRunOutcome">;
	readonly memory?: () => Pick<
		MemoryService,
		| "get"
		| "hygieneAuditCandidates"
		| "isConsolidating"
		| "mergeForHygiene"
		| "resolveForHygiene"
		| "revokeForHygiene"
	>;
	readonly stickerHygiene?: () => DataHygieneStickerPort | undefined;
	readonly prepareHygieneWriteRun?: (input: {
		readonly runId: string;
		readonly scope: DataHygieneToolRun["scope"];
	}) => Promise<void>;
	readonly worktreeRoot: string;
}

interface WorkspaceContext {
	readonly baseRef: string;
	readonly chatObjectId: string;
	readonly durableConversationId: string;
	readonly goal: string | null;
	readonly repositoryRoot: string;
	readonly sessionId: string;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
	readonly hygieneRun?: DataHygieneToolRun | undefined;
	readonly worktreePath: string;
}

interface NativeToolState {
	readonly argumentsText: string | undefined;
	readonly callId: string;
	isError: boolean;
	output: string;
	status: "done" | "pending" | "running";
	readonly toolName: string;
}

interface NativeRunState {
	readonly conversationId: string;
	readonly durableConversationId: string;
	readonly runId: string;
	readonly sessionId: string;
	readonly startedAtMs: number;
	attempt: number | undefined;
	draftTools: {
		readonly argumentsText: string | undefined;
		readonly callId: string;
		readonly toolName: string;
	}[];
	failure: string | undefined;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	partialText: string | undefined;
	partialThinking: string | undefined;
	retry: { readonly at: number; readonly error: string } | undefined;
	settled: boolean;
	thinkingSteps: string[];
	tools: NativeToolState[];
	turns: number;
}

type WorkspaceStreamEvent =
	| TanStackWorkspaceEvent
	| {
			readonly output: string;
			readonly toolCallId: string;
			readonly type: "tool_update";
	  };

interface NativeSession {
	readonly session: NativeSessionHandle;
	activeRun: Promise<void> | undefined;
	agentDir: string;
	readonly agentSettingsSignature: string;
	closingRecoverable: boolean;
	contextWindow: number;
	readonly durableConversationId: string;
	estimatedMessageTokens: number;
	messageCount: number;
	readonly model: { readonly modelId: string; readonly providerId: string } | undefined;
	readonly taskId: string;
	readonly workspaceKind: "coding" | "maintenance" | "sandbox";
	readonly worktreePath: string;
}

interface NativeSessionHandle {
	readonly abort: () => Promise<void>;
	readonly close: (options?: { readonly recoverable?: boolean }) => Promise<void>;
	readonly runner?: TanStackWorkspaceRunner;
	readonly run: (
		text: string,
		options?: {
			readonly messageId?: string;
			readonly onEvent?: (event: WorkspaceStreamEvent) => void;
		},
	) => Promise<
		TanStackWorkspaceRunResult & { readonly outputFiles?: readonly WorkspaceProviderOutputFile[] }
	>;
	readonly supportsInlineSteer: boolean;
	isStreaming: () => boolean;
	queue: (text: string, behavior: "followUp" | "steer") => Promise<void>;
}

/** Cap for tool output included in live snapshots; full output stays in the model transcript. */
export const WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS = 4_000;
const LIVE_TOOL_OUTPUT_TRUNCATION_MARKER = "\n… [truncated]";

function argumentsText(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		const text = JSON.stringify(value);
		return text === undefined || text === "{}" ? undefined : text.slice(0, 400);
	} catch {
		return undefined;
	}
}

function truncateLiveToolOutput(text: string): string {
	if (text.length <= WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS) return text;
	return `${text.slice(
		0,
		WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS - LIVE_TOOL_OUTPUT_TRUNCATION_MARKER.length,
	)}${LIVE_TOOL_OUTPUT_TRUNCATION_MARKER}`;
}

function legacyToolResultText(result: unknown): string {
	if (typeof result === "string") return result;
	const record = recordOf(result);
	const content = Array.isArray(record.content) ? record.content : [];
	return content
		.map((part) => recordOf(part))
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => String(part.text))
		.join("\n");
}

function isTanStackTool(tool: WorkspaceAdditionalTool): tool is AnyTool {
	return "__toolSide" in tool;
}

function toTanStackTool(tool: WorkspaceAdditionalTool): AnyTool {
	if (RESERVED_WORKSPACE_TOOL_NAMES.has(tool.name)) {
		throw new Error(`Workspace tool may not shadow reserved native coding tool: ${tool.name}`);
	}
	if (isTanStackTool(tool)) return tool;
	return toolDefinition({
		description: tool.description,
		inputSchema: tool.parameters as JSONSchema,
		name: tool.name,
	}).server(async (args, context) => {
		const result = await tool.execute(
			context?.toolCallId ?? randomUUID(),
			args,
			context?.abortSignal,
			undefined,
			undefined,
		);
		const text = legacyToolResultText(result);
		return text.length > 0 ? text : result;
	}) as unknown as AnyTool;
}

function toTanStackTools(tools: readonly WorkspaceAdditionalTool[]): AnyTool[] {
	return tools.map(toTanStackTool);
}

/**
 * Guard helper ensuring ordinary IM chat surfaces never receive coding tools from workspace definitions.
 */
export function assertChatSurfaceIsolatedFromTools(
	registrations: readonly TsukaimaToolRegistration[],
): void {
	assertNoCodingToolsOnChatSurface(registrations);
}

function snapshotOf(state: NativeRunState): LiveRunSnapshot {
	return {
		attempt: state.attempt,
		conversationId: state.durableConversationId,
		draftTools: state.draftTools,
		failure: state.failure,
		generationStartedAtMs: undefined,
		model: state.model,
		partialText: state.partialText,
		partialThinking: state.partialThinking,
		retry: state.retry,
		runId: state.runId,
		settled: state.settled,
		startedAtMs: state.startedAtMs,
		tools: state.tools.map((tool) => ({
			argumentsText: tool.argumentsText,
			callId: tool.callId,
			...(tool.isError ? { isError: true } : {}),
			output: tool.output.length === 0 ? undefined : tool.output,
			status: tool.status,
			toolName: tool.toolName,
		})),
		turns: state.turns,
	};
}

function pipeTextOfBlocks(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => recordOf(block))
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => String(block.text))
		.join("");
}

function pipeThinkingOfBlocks(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => recordOf(block))
		.filter((block) => block.type === "thinking" && typeof block.thinking === "string")
		.map((block) => String(block.thinking))
		.join("");
}

function mapThinkingLevelToReasoning(
	thinkingLevel: ConversationAgentSettings["thinkingLevel"],
): "high" | "low" | "max" | "medium" | "minimal" | "off" | "xhigh" | undefined {
	if (thinkingLevel === undefined || thinkingLevel === null) return undefined;
	switch (thinkingLevel) {
		case "off":
		case "minimal":
		case "low":
		case "medium":
		case "high":
		case "xhigh":
			return thinkingLevel;
		default:
			return undefined;
	}
}

const TODO_ITEM_SCHEMA = z.object({
	content: z.string(),
	status: z.enum(["pending", "in_progress", "completed", "cancelled"]).optional(),
});

const TODO_WRITE_SCHEMA = z.object({
	items: z.array(TODO_ITEM_SCHEMA),
});

const EMPTY_OBJECT_SCHEMA = z.object({});

/**
 * A Workspace-only runner backed by `@tsukaima/coding`'s `TanStackWorkspaceRunner` (`@tanstack/ai-harness`).
 *
 * Durable chat is untouched: this class is reached only from the workspace branch of the shared
 * session-messaging ingress. It owns one `TanStackWorkspaceRunner` (or ACP provider session) per
 * workspace, persists the answer into the domain transcript, and projects workspace events into
 * the live-run cache.
 */
class UnconfiguredWorkspaceTextAdapter extends BaseTextAdapter<
	string,
	Record<string, unknown>,
	AdapterModalities,
	AdapterMessageMetadata
> {
	readonly name = "workspace-unconfigured";
	override readonly provider = "workspace";

	constructor() {
		super({}, "workspace-unconfigured");
	}

	chatStream(_options: TextOptions<Record<string, unknown>>): AsyncIterable<AdapterYieldChunk> {
		return {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						throw new Error("workspace_model_unavailable");
					},
				};
			},
		};
	}

	async structuredOutput(
		_options: StructuredOutputOptions<Record<string, unknown>>,
	): Promise<StructuredOutputResult<unknown>> {
		throw new Error("workspace_model_unavailable");
	}
}

export class WorkspaceNativeRunner {
	readonly #options: WorkspaceNativeRunnerOptions;
	readonly #sessions = new Map<string, NativeSession>();
	readonly #locks = new Map<string, Promise<void>>();
	readonly #lastLiveAt = new Map<string, number>();
	#fallbackPersistence: HarnessPersistence | undefined;
	#workspaceHost: HarnessHost | undefined;
	#workspaceHarness: AnyHarness | undefined;

	constructor(options: WorkspaceNativeRunnerOptions) {
		this.#options = options;
	}

	#db(): TsukaimaDatabase {
		const database = this.#options.database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	#persistenceIfReady(): HarnessPersistence | undefined {
		const configured = this.#options.persistence;
		if (typeof configured === "function") return configured();
		return configured;
	}

	#resolvePersistence(): HarnessPersistence {
		const ready = this.#persistenceIfReady();
		if (ready !== undefined) return ready;
		this.#fallbackPersistence ??= memoryPersistence();
		return this.#fallbackPersistence;
	}

	#ensureWorkspaceHarness(): AnyHarness {
		this.#workspaceHarness ??= defineHarness({
			adapter: new UnconfiguredWorkspaceTextAdapter(),
			name: TANSTACK_WORKSPACE_HARNESS_NAME,
		});
		return this.#workspaceHarness;
	}

	#ensureWorkspaceHost(): HarnessHost {
		if (this.#workspaceHost === undefined) {
			this.#workspaceHost = createHarnessHost({
				harnesses: [this.#ensureWorkspaceHarness()],
				persistence: this.#resolvePersistence(),
			});
		}
		return this.#workspaceHost;
	}

	/**
	 * Returns the unified workspace `HarnessHost` and active `AnyHarness` for `createHarnessHandler`.
	 * Returns `undefined` while the domain database / persistence layer is still starting up.
	 */
	harnessTarget(
		threadId?: string,
	): { readonly harness: AnyHarness; readonly host: HarnessHost } | undefined {
		if (this.#options.database() === undefined) return undefined;
		if (
			typeof this.#options.persistence === "function" &&
			this.#persistenceIfReady() === undefined
		) {
			return undefined;
		}
		const host = this.#ensureWorkspaceHost();
		const activeHarness =
			threadId === undefined ? undefined : this.#sessions.get(threadId)?.session.runner?.harness;
		return {
			harness: activeHarness ?? this.#ensureWorkspaceHarness(),
			host,
		};
	}

	async #withLock<T>(sessionId: string, body: () => Promise<T>): Promise<T> {
		const previous = this.#locks.get(sessionId) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		this.#locks.set(sessionId, tail);
		await previous;
		try {
			return await body();
		} finally {
			release();
			void tail.then(() => {
				if (this.#locks.get(sessionId) === tail) this.#locks.delete(sessionId);
			});
		}
	}

	async dispatch(input: WorkspaceNativeDispatchInput): Promise<void> {
		await this.#withLock(input.sessionId, async () => {
			const context = await this.#context(input.sessionId);
			const authorized =
				context.workspaceKind === "sandbox"
					? await this.#options.authorizeSandbox(input.sessionId)
					: context.workspaceKind === "maintenance"
						? await this.#options.authorizeMaintenance(input.sessionId)
						: await this.#options.authorizeCoding(input.sessionId);
			if (!authorized) {
				throw new Error(
					context.workspaceKind === "sandbox"
						? "Workspace sandbox capability is disabled"
						: context.workspaceKind === "maintenance"
							? "Workspace maintenance capability is disabled"
							: "Workspace coding capability is disabled",
				);
			}
			const native = await this.#ensureSession(context);
			const prompt = this.#composePrompt(input.text, input.context);
			if (native.activeRun !== undefined) {
				if (native.session.isStreaming()) {
					if (
						input.deliveryMode === "follow-up" ||
						(input.deliveryMode === "steer" && !native.session.supportsInlineSteer)
					) {
						// A follow-up (or steer on a turn-based provider executor) waits for the current
						// turn to settle, then runs as its own run anchored after its user message.
						const previous = native.activeRun;
						const followUp = (async () => {
							await previous.catch(() => undefined);
							await this.#startRun(native, context, prompt, input.messageId);
						})();
						native.activeRun = followUp;
						void followUp.finally(() => {
							if (native.activeRun === followUp) native.activeRun = undefined;
						});
						return;
					}
					if (input.deliveryMode === "steer") {
						await native.session.queue(prompt, "steer");
						return;
					}
					if (input.deliveryMode === "interrupt") {
						await native.session.abort();
						await native.activeRun.catch(() => undefined);
					}
				} else if (input.deliveryMode !== "interrupt") {
					await native.activeRun.catch(() => undefined);
				} else {
					await native.session.abort();
					await native.activeRun.catch(() => undefined);
				}
			}
			if (native.activeRun !== undefined) await native.activeRun.catch(() => undefined);
			await this.#startRun(native, context, prompt, input.messageId, input.runAnchor);
		});
	}

	/** Abort one workspace turn. Returns false when the session never used the native runner. */
	async abort(sessionId: string): Promise<boolean> {
		return await this.#withLock(sessionId, async () => {
			const native = this.#sessions.get(sessionId);
			if (native === undefined) return false;
			await native.session.abort();
			return true;
		});
	}

	isRunning(sessionId: string): boolean {
		return this.#sessions.get(sessionId)?.activeRun !== undefined;
	}

	contextStats(sessionId: string): SessionContextStats | null {
		const native = this.#sessions.get(sessionId);
		const runner = native?.session.runner;
		if (native === undefined || runner === undefined || native.model === undefined) return null;
		const contextWindow = native.contextWindow;
		const tools = runner.toolDescriptions().map((tool) => ({
			deferred: false,
			description: tool.description,
			name: tool.name,
			tokens: estimateTextTokens(
				JSON.stringify({ description: tool.description, name: tool.name }),
			),
		}));
		const toolsTokens = tools.reduce((total, tool) => total + tool.tokens, 0);
		const systemTokens = estimateTextTokens(runner.systemPrompt);
		const base = toolsTokens + systemTokens;
		const usedTokens = base + native.estimatedMessageTokens;
		return {
			autocompact: {
				backgroundTokens: 0,
				bufferTokens: 0,
				enabled: false,
				keepRecentTokens: 0,
			},
			// A workspace session runs its own agent, so it never inherits a cross-day handoff.
			baselineSummary: null,
			categories: {
				memoriesTokens: 0,
				messagesTokens: Math.max(0, usedTokens - base),
				otherSystemTokens: systemTokens,
				personaTokens: 0,
				policyTokens: 0,
				toolsTokens,
				turnContextTokens: 0,
			},
			compacted: false,
			contextWindow,
			deferredToolsTokens: 0,
			freeSpaceTokens: Math.max(0, contextWindow - usedTokens),
			measuredUsageTokens: null,
			memories: { enabled: false, items: [], recentCount: 0, warmTopics: [] },
			messageCount: native.messageCount,
			model: native.model,
			personaName: null,
			sections: [
				{ key: "system", label: "System", text: runner.systemPrompt, tokens: systemTokens },
			],
			tokenSource: "estimated",
			tools,
			usedPercent: contextWindow > 0 ? Math.min(100, (usedTokens / contextWindow) * 100) : 0,
			usedTokens,
		};
	}

	/**
	 * Release every active workspace session. With `recoverable: true`, in-flight harness turns are
	 * left unsettled in the log for the next host without aborting or deleting state.
	 */
	async close(options: { readonly recoverable?: boolean } = {}): Promise<void> {
		const recoverable = options.recoverable === true;
		const sessions = [...this.#sessions.values()];
		const workspaceHost = this.#workspaceHost;
		this.#workspaceHost = undefined;
		this.#sessions.clear();
		this.#locks.clear();
		this.#lastLiveAt.clear();
		if (recoverable) {
			for (const native of sessions) {
				native.closingRecoverable = true;
			}
			await workspaceHost?.close({ recoverable: true }).catch(() => undefined);
			await Promise.all(
				sessions.map(async (native) => {
					await native.session.close({ recoverable: true }).catch(() => undefined);
					await native.activeRun?.catch(() => undefined);
				}),
			);
			return;
		}
		await Promise.all(
			sessions.map(async (native) => {
				await native.session.abort().catch(() => undefined);
				await native.activeRun?.catch(() => undefined);
				await native.session.close({ recoverable: false }).catch(() => undefined);
				await rm(native.agentDir, { force: true, recursive: true }).catch(() => undefined);
			}),
		);
		await workspaceHost?.close({ recoverable: false }).catch(() => undefined);
	}

	async dispose(): Promise<void> {
		await this.close({ recoverable: false });
	}

	async #context(sessionId: string): Promise<WorkspaceContext> {
		const database = this.#db();
		const [row] = await database
			.select({
				chat: chatObjects,
				conversation: conversations,
				workspace: workspaceSessions,
			})
			.from(workspaceSessions)
			.innerJoin(conversations, eq(conversations.id, workspaceSessions.id))
			.innerJoin(chatObjects, eq(chatObjects.id, workspaceSessions.chatObjectId))
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (row === undefined) throw new Error("workspace_not_found");
		const workspaceKind = row.workspace.workspaceKind;
		if (workspaceKind === "maintenance") {
			// Maintenance workspaces have no coding task or git worktree. The runner gets a
			// disposable session-local cwd and no native repository tools.
			return {
				baseRef: "maintenance",
				chatObjectId: row.chat.id,
				durableConversationId: row.conversation.durableConversationId,
				goal: row.workspace.goal,
				repositoryRoot: row.workspace.repositoryRoot,
				sessionId,
				taskId: "",
				workspaceKind: "maintenance",
				...(() => {
					const run = this.#hygieneRun(row.workspace.tagsJson);
					return run === undefined ? {} : { hygieneRun: run };
				})(),
				worktreePath: join(this.#options.sessionDirRoot, sessionId, "maintenance"),
			};
		}
		if (row.workspace.taskId === null) {
			throw new Error("workspace_task_not_started");
		}
		const [task] = await database
			.select()
			.from(codingTasks)
			.where(eq(codingTasks.id, row.workspace.taskId))
			.limit(1);
		if (task === undefined) throw new Error("workspace_task_not_found");
		if (workspaceKind === "sandbox") {
			const sandboxPath = row.workspace.sandboxPath;
			if (sandboxPath === null) throw new Error("sandbox_path_missing");
			return {
				baseRef: "sandbox",
				chatObjectId: row.chat.id,
				durableConversationId: row.conversation.durableConversationId,
				goal: row.workspace.goal,
				repositoryRoot: row.workspace.repositoryRoot,
				sessionId,
				taskId: task.id,
				workspaceKind: "sandbox",
				worktreePath: sandboxPath,
			};
		}
		const worktree = await this.#options.ensureWorktree(task.id);
		return {
			baseRef: worktree.baseRef,
			chatObjectId: row.chat.id,
			durableConversationId: row.conversation.durableConversationId,
			goal: row.workspace.goal,
			repositoryRoot: row.workspace.repositoryRoot,
			sessionId,
			taskId: task.id,
			workspaceKind: "coding",
			worktreePath: worktree.path,
		};
	}

	async #ensureSession(context: WorkspaceContext): Promise<NativeSession> {
		const agentSettings = await this.#options.resolveAgentSettings(context.sessionId);
		const signature = JSON.stringify(agentSettings);
		const existing = this.#sessions.get(context.sessionId);
		if (existing !== undefined && existing.agentSettingsSignature === signature) {
			return existing;
		}
		if (existing !== undefined) {
			await existing.session.abort().catch(() => undefined);
			await existing.activeRun?.catch(() => undefined);
			await existing.session.close({ recoverable: false }).catch(() => undefined);
			this.#sessions.delete(context.sessionId);
		}
		const agentDir = join(this.#options.agentDirRoot, context.sessionId);
		const sessionDir = join(this.#options.sessionDirRoot, context.sessionId);
		await mkdir(agentDir, { recursive: true });
		await mkdir(sessionDir, { recursive: true });
		if (context.workspaceKind === "maintenance") {
			await mkdir(context.worktreePath, { recursive: true });
		}
		const provider =
			agentSettings.model?.providerId === undefined
				? undefined
				: this.#options.resolveWorkspaceProvider?.(agentSettings.model.providerId);
		if (
			context.workspaceKind !== "maintenance" &&
			provider?.runWorkspaceTurn !== undefined &&
			agentSettings.model !== undefined &&
			agentSettings.model !== null
		) {
			const systemPrompt =
				context.workspaceKind === "sandbox"
					? this.#options.sandboxPrompt(context)
					: await this.#options.taskPrompt({
							baseRef: context.baseRef,
							goal: context.goal,
							repositoryRoot: context.repositoryRoot,
							taskId: context.taskId,
						});
			const worktreeTask =
				context.workspaceKind === "sandbox"
					? undefined
					: await this.#options.ensureWorktree(context.taskId);
			const providerSession = createWorkspaceProviderSession({
				allowedCommands:
					context.workspaceKind === "sandbox"
						? [...SANDBOX_TASK_CONSTRAINTS.allowedCommands]
						: worktreeTask!.constraints.allowedCommands,
				...(worktreeTask?.analysisOnly !== undefined
					? { analysisOnly: worktreeTask.analysisOnly }
					: {}),
				cwd: context.worktreePath,
				...(context.workspaceKind === "sandbox"
					? {
							maxFileBytes: SANDBOX_TASK_CONSTRAINTS.maxFileBytes,
							maxOutputBytes: SANDBOX_TASK_CONSTRAINTS.maxOutputBytes,
							maxWriteBytes: SANDBOX_TASK_CONSTRAINTS.maxWriteBytes,
							timeoutMs: SANDBOX_TASK_CONSTRAINTS.timeoutMs,
						}
					: {
							...(worktreeTask?.constraints.maxOutputBytes === undefined
								? {}
								: { maxOutputBytes: worktreeTask.constraints.maxOutputBytes }),
							...(worktreeTask?.constraints.timeoutMs === undefined
								? {}
								: { timeoutMs: worktreeTask.constraints.timeoutMs }),
						}),
				media: this.#options.media,
				modelId: agentSettings.model.modelId,
				pathAllowlist:
					context.workspaceKind === "sandbox"
						? [...SANDBOX_TASK_CONSTRAINTS.pathAllowlist]
						: codingPathAllowlist(worktreeTask!.constraints.pathAllowlist),
				provider,
				sandboxExecutor: this.#options.sandboxExecutor,
				sessionId: context.sessionId,
				systemPrompt,
				...(agentSettings.thinkingLevel === undefined || agentSettings.thinkingLevel === null
					? {}
					: { thinkingLevel: agentSettings.thinkingLevel }),
				workspaceKind: context.workspaceKind,
			});
			const native: NativeSession = {
				activeRun: undefined,
				agentDir,
				agentSettingsSignature: signature,
				closingRecoverable: false,
				contextWindow: DEFAULT_CONTEXT_WINDOW,
				durableConversationId: context.durableConversationId,
				estimatedMessageTokens: 0,
				messageCount: 0,
				model: agentSettings.model,
				session: {
					abort: () => providerSession.abort(),
					close: () => providerSession.dispose(),
					isStreaming: () => providerSession.isStreaming(),
					queue: async () => {
						throw new Error(
							"Inline steer is handled as a queued follow-up for workspace providers",
						);
					},
					run: async (text, options) => {
						const previousTranscript = await this.#recentTranscript(
							context.sessionId,
							options?.messageId,
						);
						let turnCounter = 0;
						const unsubscribe = providerSession.subscribe((rawEvent) => {
							const onEvent = options?.onEvent;
							if (onEvent === undefined) return;
							const event = recordOf(rawEvent);
							const type = event.type;
							if (type === "turn_start") {
								turnCounter += 1;
								onEvent({ turn: turnCounter, type: "turn_start" });
								return;
							}
							if (type === "message_update") {
								const msg = recordOf(event.message);
								if (msg.role !== "assistant") return;
								const textContent = pipeTextOfBlocks(msg.content);
								const thinkingContent = pipeThinkingOfBlocks(msg.content);
								if (thinkingContent.length > 0) {
									onEvent({ delta: "", text: thinkingContent, type: "thinking_delta" });
								}
								if (textContent.length > 0) {
									onEvent({ delta: "", text: textContent, type: "text_delta" });
								}
								return;
							}
							if (type === "tool_execution_start") {
								onEvent({
									args: event.args,
									toolCallId: String(event.toolCallId ?? ""),
									toolName: String(event.toolName ?? ""),
									type: "tool_start",
								});
								return;
							}
							if (type === "tool_execution_update") {
								onEvent({
									output: legacyToolResultText(event.partialResult),
									toolCallId: String(event.toolCallId ?? ""),
									type: "tool_update",
								});
								return;
							}
							if (type === "tool_execution_end") {
								onEvent({
									isError: event.isError === true,
									output: legacyToolResultText(event.result),
									toolCallId: String(event.toolCallId ?? ""),
									toolName: String(event.toolName ?? ""),
									type: "tool_end",
								});
								return;
							}
							if (type === "message_end") {
								const msg = recordOf(event.message);
								if (msg.role !== "assistant") return;
								onEvent({
									text: pipeTextOfBlocks(msg.content),
									thinking: pipeThinkingOfBlocks(msg.content),
									type: "message_end",
								});
							}
						});
						try {
							return await providerSession.run(
								text,
								previousTranscript === undefined ? {} : { previousTranscript },
							);
						} finally {
							unsubscribe();
						}
					},
					supportsInlineSteer: false,
				},
				taskId: context.taskId,
				workspaceKind: context.workspaceKind,
				worktreePath: context.worktreePath,
			};
			this.#sessions.set(context.sessionId, native);
			return native;
		}
		const { adapter, contextWindow } = await this.#resolveAdapter(agentSettings);
		const persistence = this.#resolvePersistence();
		const host = this.#ensureWorkspaceHost();
		const reasoning = mapThinkingLevelToReasoning(agentSettings.thinkingLevel);
		const callerAdditionalTools = toTanStackTools(this.#options.additionalTools ?? []);
		const runner =
			context.workspaceKind === "sandbox"
				? await createTanStackWorkspaceRunner({
						adapter,
						additionalTools: [...this.#sandboxTools(context), ...callerAdditionalTools],
						allowedCommands: [...SANDBOX_TASK_CONSTRAINTS.allowedCommands],
						appendPrompt: [this.#options.sandboxPrompt(context)],
						bashMode: "sandbox-shell",
						executor: this.#options.sandboxExecutor,
						host,
						maxFileBytes: SANDBOX_TASK_CONSTRAINTS.maxFileBytes,
						maxOutputBytes: SANDBOX_TASK_CONSTRAINTS.maxOutputBytes,
						maxWriteBytes: SANDBOX_TASK_CONSTRAINTS.maxWriteBytes,
						nativeTools: ["read", "bash", "edit", "write"],
						pathAllowlist: [...SANDBOX_TASK_CONSTRAINTS.pathAllowlist],
						persistence,
						...(reasoning === undefined ? {} : { reasoning }),
						requireIsolatedSandbox: true,
						sandboxMode: true,
						threadId: context.sessionId,
						timeoutMs: SANDBOX_TASK_CONSTRAINTS.timeoutMs,
						worktreePath: context.worktreePath,
						worktreeRoot: this.#options.sandboxRoot,
					})
				: context.workspaceKind === "maintenance"
					? await createTanStackWorkspaceRunner({
							adapter,
							additionalTools: [
								...this.#toolCompressionTools(),
								...this.#maintenanceTools(context.hygieneRun),
								...callerAdditionalTools,
							],
							allowedCommands: [...WORKSPACE_NATIVE_TASK_CONSTRAINTS.allowedCommands],
							executor: this.#options.executor,
							host,
							nativeTools: [],
							pathAllowlist: [...WORKSPACE_NATIVE_TASK_CONSTRAINTS.pathAllowlist],
							persistence,
							...(reasoning === undefined ? {} : { reasoning }),
							threadId: context.sessionId,
							worktreePath: context.worktreePath,
						})
					: await (async () => {
							const worktreeTask = await this.#options.ensureWorktree(context.taskId);
							const nativeTools: readonly TanStackWorkspaceNativeToolName[] =
								worktreeTask.analysisOnly ? ["read"] : ["read", "bash", "edit", "write"];
							return await createTanStackWorkspaceRunner({
								adapter,
								additionalTools: [
									...this.#additionalTools(context),
									...this.#runtimeRestartTools(),
									...this.#toolCompressionTools(),
									...callerAdditionalTools,
								],
								allowedCommands: worktreeTask.constraints.allowedCommands,
								allowHostRead: true,
								appendPrompt: [
									await this.#options.taskPrompt({
										baseRef: context.baseRef,
										goal: context.goal,
										repositoryRoot: context.repositoryRoot,
										taskId: context.taskId,
									}),
								],
								bashMode: "host",
								executor: this.#options.executor,
								host,
								...(worktreeTask.constraints.maxOutputBytes === undefined
									? {}
									: { maxOutputBytes: worktreeTask.constraints.maxOutputBytes }),
								nativeTools,
								pathAllowlist: codingPathAllowlist(worktreeTask.constraints.pathAllowlist),
								persistence,
								...(reasoning === undefined ? {} : { reasoning }),
								repositoryPath: this.#options.repositoryRoot,
								requireIsolatedSandbox: false,
								threadId: context.sessionId,
								...(worktreeTask.constraints.timeoutMs === undefined
									? {}
									: { timeoutMs: worktreeTask.constraints.timeoutMs }),
								worktreePath: context.worktreePath,
								worktreeRoot: this.#options.worktreeRoot,
							});
						})();
		let streaming = false;
		const native: NativeSession = {
			activeRun: undefined,
			agentDir,
			agentSettingsSignature: signature,
			closingRecoverable: false,
			contextWindow: contextWindow ?? DEFAULT_CONTEXT_WINDOW,
			durableConversationId: context.durableConversationId,
			estimatedMessageTokens: 0,
			messageCount: 0,
			model:
				agentSettings.model === null || agentSettings.model === undefined
					? { modelId: adapter.model, providerId: adapter.provider ?? adapter.name }
					: agentSettings.model,
			session: {
				abort: async () => {
					await runner.abort();
				},
				close: async (closeOptions) => {
					await runner.close(closeOptions);
				},
				isStreaming: () => streaming,
				queue: async (text, behavior) => {
					const queued = runner.run(text, { streamingBehavior: behavior });
					void Promise.resolve(queued).catch((error: unknown) => {
						this.#options.logger.warn("queued workspace message failed", {
							behavior,
							error: error instanceof Error ? error.message : String(error),
							sessionId: context.sessionId,
						});
					});
				},
				run: async (text, options) => {
					streaming = true;
					try {
						return await runner.run(
							text,
							options?.onEvent === undefined ? {} : { onEvent: options.onEvent },
						);
					} finally {
						streaming = false;
					}
				},
				runner,
				supportsInlineSteer: true,
			},
			taskId: context.taskId,
			workspaceKind: context.workspaceKind,
			worktreePath: context.worktreePath,
		};
		this.#sessions.set(context.sessionId, native);
		return native;
	}

	async #resolveAdapter(settings: ConversationAgentSettings): Promise<WorkspaceResolvedAdapter> {
		if (settings.model === null || settings.model === undefined) {
			throw new Error("workspace_model_unavailable");
		}
		if (this.#options.resolveAdapter !== undefined) {
			const resolved = await this.#options.resolveAdapter(settings.model);
			if (isTextAdapter(resolved)) {
				return { adapter: resolved };
			}
			return resolved;
		}
		if (this.#options.resolveModel === undefined) {
			throw new Error("Workspace runner requires resolveAdapter or resolveModel");
		}
		const resolved = await this.#options.resolveModel(settings.model);
		if (isTextAdapter(resolved)) {
			return { adapter: resolved };
		}
		if ("adapter" in resolved && isTextAdapter(resolved.adapter)) {
			return resolved;
		}
		if (isModelPort(resolved)) {
			return createModelPortTextAdapter(resolved, settings.model);
		}
		const legacy = resolved as LegacyWorkspaceModelResolution;
		const streamSimple = legacy.models?.streamSimple ?? legacy.runtime?.streamSimple;
		const completeSimple = legacy.models?.completeSimple ?? legacy.runtime?.completeSimple;
		if (streamSimple !== undefined) {
			return {
				adapter: new ModelPortTextAdapter({
					completeSimple,
					model: legacy.model,
					streamSimple,
				}),
				contextWindow: legacy.model.contextWindow,
			};
		}
		throw new Error("Unsupported workspace model resolution");
	}

	#composePrompt(text: string, context: string | undefined): string {
		const attached = (context ?? "").trim();
		return attached.length === 0 ? text : `${attached}\n\n${text}`;
	}

	async #recentTranscript(
		sessionId: string,
		excludeMessageId: string | undefined,
	): Promise<string | undefined> {
		const database = this.#options.database();
		if (database === undefined) return undefined;
		const rows = await database
			.select({
				contentText: messages.contentText,
				direction: messages.direction,
				id: messages.id,
			})
			.from(messages)
			.where(eq(messages.conversationId, sessionId))
			.orderBy(asc(messages.seq), asc(messages.occurredAt), asc(messages.id));
		const lines: string[] = [];
		for (const row of rows) {
			if (excludeMessageId !== undefined && row.id === excludeMessageId) continue;
			const text = (row.contentText ?? "").trim();
			if (text.length === 0) continue;
			const role = row.direction === "outbound" ? "assistant" : "user";
			lines.push(`[${role}]\n${text}`);
		}
		if (lines.length === 0) return undefined;
		const joined = lines.slice(-20).join("\n\n");
		return joined.length <= 16_000 ? joined : joined.slice(-16_000);
	}

	/**
	 * Workspace surfaces already pass coding authorization before a native run starts. The
	 * coordinator owns intent, countdown hooks, and supervisor shutdown; these tools only schedule
	 * or cancel that durable work.
	 */
	#runtimeRestartTools(): AnyTool[] {
		const restart = this.#options.runtimeRestart;
		if (restart === undefined) return [];
		return [
			toolDefinition({
				description:
					"Schedule a graceful runtime restart from this governed workspace. The restart is durable and shows every chat the countdown before the supervisor stops and restarts the process.",
				inputSchema: z.object({
					delaySeconds: z.number().int().min(1).max(RUNTIME_RESTART_MAX_DELAY_SECONDS).optional(),
					mode: z.enum(["restart", "update"]).optional(),
					reason: z.string().min(1).max(RUNTIME_RESTART_MAX_REASON_LENGTH).optional(),
				}),
				name: "runtime_restart",
			}).server(async (args) => {
				const delaySeconds = args.delaySeconds ?? RUNTIME_RESTART_DEFAULT_DELAY_SECONDS;
				const mode = args.mode === "update" ? "update" : "restart";
				const reason =
					typeof args.reason === "string" && args.reason.trim().length > 0
						? args.reason.trim()
						: undefined;
				return await restart.schedule({
					delaySeconds,
					mode,
					...(reason === undefined ? {} : { reason }),
					requestedBy: "workspace-agent",
				});
			}) as unknown as AnyTool,
			toolDefinition({
				description:
					"Read the newest graceful restart intent, including whether it is scheduled, executing, or terminal.",
				inputSchema: EMPTY_OBJECT_SCHEMA,
				name: "runtime_restart_status",
			}).server(async () => await restart.status()) as unknown as AnyTool,
			toolDefinition({
				description:
					"Cancel the active scheduled graceful restart. A restart that is already executing cannot be cancelled.",
				inputSchema: z.object({
					reason: z.string().min(1).max(RUNTIME_RESTART_MAX_REASON_LENGTH).optional(),
				}),
				name: "runtime_restart_cancel",
			}).server(async (args) => {
				const reason =
					typeof args.reason === "string" && args.reason.trim().length > 0
						? args.reason.trim()
						: "cancelled from workspace";
				const cancelled = await restart.cancel(reason);
				return { cancelled, restart: await restart.status() };
			}) as unknown as AnyTool,
		];
	}

	#toolCompressionTools(): AnyTool[] {
		const service = this.#options.toolCompression?.();
		if (service === undefined) return [];
		return toTanStackTools(createWorkspaceToolCompressionTools(service));
	}

	/**
	 * Hygiene tools are bound to a spawned run identity in the workspace tags. A maintenance
	 * workspace without that identity (for example a tool-compression run) gets no hygiene tools,
	 * so it cannot mutate domain data by guessing a run id.
	 */
	#maintenanceTools(run: DataHygieneToolRun | undefined): AnyTool[] {
		if (run === undefined) return [];
		const memory = this.#options.memory?.();
		const service = this.#options.dataHygiene?.();
		if (memory === undefined || service === undefined) return [];
		return toTanStackTools(
			createMaintenanceDataHygieneTools({
				...(this.#options.audit === undefined ? {} : { audit: this.#options.audit }),
				memory,
				onBeforeWriteRun: async (input) => {
					await this.#options.prepareHygieneWriteRun?.(input);
				},
				run,
				service,
				...(() => {
					const port = this.#options.stickerHygiene?.();
					const tools = port === undefined ? undefined : this.#stickerHygieneTools(port);
					return tools === undefined ? {} : { sticker: tools };
				})(),
			}),
		);
	}

	#hygieneRun(tagsJson: string): DataHygieneToolRun | undefined {
		let tags: unknown;
		try {
			tags = JSON.parse(tagsJson) as unknown;
		} catch {
			return undefined;
		}
		if (!Array.isArray(tags)) return undefined;
		const tagList = tags.filter((tag): tag is string => typeof tag === "string");
		const runId = tagList
			.find((tag) => tag.startsWith("hygiene-run:"))
			?.slice("hygiene-run:".length);
		const dryRun = tagList.includes("hygiene-dry-run");
		const scope = tagList
			.map((tag) =>
				tag.startsWith("hygiene-scope:") ? tag.slice("hygiene-scope:".length) : undefined,
			)
			.find(
				(value): value is DataHygieneToolRun["scope"] =>
					value === "memory" || value === "sticker" || value === "runtime" || value === "all",
			);
		if (runId === undefined || runId.length === 0 || scope === undefined) return undefined;
		return { dryRun, runId, scope };
	}

	#stickerHygieneTools(
		port: DataHygieneStickerPort,
	): Parameters<typeof createMaintenanceDataHygieneTools>[0]["sticker"] {
		return {
			auditBatch: async ({ limit }) => ({
				candidates: await port.listHygieneCandidates(limit),
			}),
			retagBatch: async ({ dryRun, limit, runId }) => {
				const result = await port.reclassifyMissingSemantics({ dryRun, limit, runId });
				return {
					skipped: result.skipped ?? 0,
					updated: result.updated,
				};
			},
		};
	}

	#todoTools(context: WorkspaceContext, kind: "sandbox" | "workspace"): AnyTool[] {
		const writeDescription =
			kind === "sandbox"
				? "Replace the sandbox todo list. Use this to keep a multi-step document/data task visible; at most one item may be in_progress."
				: "Replace the workspace todo list. Use this to keep a multi-step coding plan visible; at most one item may be in_progress.";
		const listDescription =
			kind === "sandbox"
				? "Read the current sandbox todo list."
				: "Read the current workspace todo list.";
		return [
			toolDefinition({
				description: writeDescription,
				inputSchema: TODO_WRITE_SCHEMA,
				name: "todo_write",
			}).server(async (args) => {
				const todos = await this.#options.todos.replace(
					context.sessionId,
					args.items
						.map((item) => {
							const status: WorkspaceTodoStatus | undefined = item.status;
							return {
								content: item.content.trim(),
								...(status === undefined ? {} : { status }),
							};
						})
						.filter((item) => item.content.length > 0),
				);
				return { todos };
			}) as unknown as AnyTool,
			toolDefinition({
				description: listDescription,
				inputSchema: EMPTY_OBJECT_SCHEMA,
				name: "todo_list",
			}).server(async () => ({
				todos: await this.#options.todos.list(context.sessionId),
			})) as unknown as AnyTool,
		];
	}

	#additionalTools(context: WorkspaceContext): AnyTool[] {
		return [
			...this.#todoTools(context, "workspace"),
			toolDefinition({
				description:
					"Read bounded context from a conversation the user referenced in this workspace.",
				inputSchema: z.object({
					messageId: z.string().optional(),
					sessionId: z.string(),
				}),
				name: "session_context",
			}).server(async (args) => {
				const references = await this.#options.references.list(context.sessionId);
				if (!references.some((reference) => reference.sessionId === args.sessionId)) {
					throw new Error("Session is not referenced by this workspace");
				}
				return (
					(await this.#options.references.render(context.sessionId, [
						{
							...(args.messageId === undefined ? {} : { messageId: args.messageId }),
							sessionId: args.sessionId,
						},
					])) ?? ""
				);
			}) as unknown as AnyTool,
			toolDefinition({
				description: "Read the effective Git author/committer identity for server-owned commits.",
				inputSchema: EMPTY_OBJECT_SCHEMA,
				name: "workspace_git_identity",
			}).server(async () => {
				const identity = await this.#options.gitIdentity();
				return {
					author: identity,
					committer: identity,
				};
			}) as unknown as AnyTool,
		];
	}

	#sandboxTools(context: WorkspaceContext): AnyTool[] {
		return this.#todoTools(context, "sandbox");
	}

	async #startRun(
		native: NativeSession,
		context: WorkspaceContext,
		prompt: string,
		messageId: string,
		runAnchor?: ConversationRunAnchor,
	): Promise<void> {
		const runs = this.#options.runs?.();
		const runId = runAnchor?.runId ?? randomUUID();
		if (runs !== undefined && runAnchor === undefined) {
			await runs
				.startRun({
					conversationId: context.sessionId,
					durableRunKey: runId,
					runId,
					triggerMessageId: messageId,
				})
				.catch(() => undefined);
		}
		if (this.#options.onRunStarted !== undefined) {
			await Promise.resolve(
				this.#options.onRunStarted({
					runId,
					sessionId: context.sessionId,
					taskId: context.taskId,
					workspaceKind: context.workspaceKind,
				}),
			).catch((error: unknown) => {
				this.#options.logger.warn("workspace run started callback failed", {
					error: error instanceof Error ? error.message : String(error),
					sessionId: context.sessionId,
				});
			});
		}
		native.messageCount += 1;
		native.estimatedMessageTokens += estimateTextTokens(prompt);
		const state: NativeRunState = {
			attempt: 1,
			conversationId: context.sessionId,
			durableConversationId: context.durableConversationId,
			draftTools: [],
			failure: undefined,
			model: native.model,
			partialText: undefined,
			partialThinking: undefined,
			retry: undefined,
			runId,
			sessionId: context.sessionId,
			settled: false,
			startedAtMs: Date.now(),
			thinkingSteps: [],
			tools: [],
			turns: 0,
		};
		let scheduled: ReturnType<typeof setTimeout> | undefined;
		const emit = (settled = false) => {
			if (settled) {
				// Flush any completed tool round before marking settled so LiveRunTimeline commits it
				// without `stepsOf` duplicating `state.tools` on top of `state.steps`.
				if (scheduled !== undefined) {
					clearTimeout(scheduled);
					scheduled = undefined;
				}
				if (state.tools.some((tool) => tool.status === "done")) {
					this.#options.onLiveRun(
						context.sessionId,
						context.durableConversationId,
						snapshotOf(state),
					);
					state.tools = state.tools.filter((tool) => tool.status !== "done");
				}
				state.settled = true;
			}
			this.#options.onLiveRun(context.sessionId, context.durableConversationId, snapshotOf(state));
		};
		const advanceCompletedToolRound = () => {
			if (!state.tools.some((tool) => tool.status === "done")) return;
			if (scheduled !== undefined) {
				clearTimeout(scheduled);
				scheduled = undefined;
			}
			emit();
			state.tools = state.tools.filter((tool) => tool.status !== "done");
			state.partialText = undefined;
			state.partialThinking = undefined;
			state.draftTools = [];
			state.turns += 1;
		};
		const throttled = () => {
			const now = Date.now();
			const previous = this.#lastLiveAt.get(context.sessionId) ?? 0;
			if (now - previous >= WORKSPACE_NATIVE_LIVE_RUN_INTERVAL_MS) {
				this.#lastLiveAt.set(context.sessionId, now);
				emit();
				return;
			}
			if (scheduled !== undefined) return;
			scheduled = setTimeout(
				() => {
					scheduled = undefined;
					this.#lastLiveAt.set(context.sessionId, Date.now());
					emit();
				},
				WORKSPACE_NATIVE_LIVE_RUN_INTERVAL_MS - (now - previous),
			);
			scheduled.unref?.();
		};
		const handleEvent = (event: WorkspaceStreamEvent): void => {
			switch (event.type) {
				case "turn_start": {
					// Flush any pending snapshot from the ending turn before clearing per-turn state
					// so the timeline commits the previous round once without re-ingesting its thinking.
					if (scheduled !== undefined) {
						clearTimeout(scheduled);
						scheduled = undefined;
						emit();
					} else if (state.tools.some((tool) => tool.status === "done")) {
						emit();
					}
					state.tools = state.tools.filter((tool) => tool.status !== "done");
					state.partialText = undefined;
					state.partialThinking = undefined;
					state.draftTools = [];
					state.turns += 1;
					throttled();
					return;
				}
				case "thinking_delta": {
					advanceCompletedToolRound();
					state.partialThinking = event.text.length > 0 ? event.text : undefined;
					throttled();
					return;
				}
				case "text_delta": {
					advanceCompletedToolRound();
					state.partialText = event.text.length > 0 ? event.text : undefined;
					throttled();
					return;
				}
				case "tool_start": {
					advanceCompletedToolRound();
					const existing = state.tools.find((tool) => tool.callId === event.toolCallId);
					if (existing === undefined) {
						state.tools.push({
							argumentsText: argumentsText(event.args),
							callId: event.toolCallId,
							isError: false,
							output: "",
							status: "running",
							toolName: event.toolName,
						});
					} else {
						existing.status = "running";
					}
					state.draftTools = state.draftTools.filter((tool) => tool.callId !== event.toolCallId);
					throttled();
					return;
				}
				case "tool_update": {
					const existing = state.tools.find((tool) => tool.callId === event.toolCallId);
					if (existing !== undefined) existing.output = truncateLiveToolOutput(event.output);
					throttled();
					return;
				}
				case "tool_end": {
					const existing = state.tools.find((tool) => tool.callId === event.toolCallId);
					const bounded = truncateLiveToolOutput(event.output);
					native.estimatedMessageTokens += estimateTextTokens(event.output);
					if (existing === undefined) {
						state.tools.push({
							argumentsText: undefined,
							callId: event.toolCallId,
							isError: event.isError,
							output: bounded,
							status: "done",
							toolName: event.toolName,
						});
					} else {
						existing.isError = event.isError;
						existing.output = bounded;
						existing.status = "done";
					}
					throttled();
					return;
				}
				case "message_end": {
					state.partialText = event.text.length > 0 ? event.text : state.partialText;
					state.partialThinking =
						event.thinking.length > 0 ? event.thinking : state.partialThinking;
					state.draftTools = [];
					throttled();
					return;
				}
				case "turn_end":
				case "run_finished":
					return;
			}
		};
		let assistantText = "";
		let aborted = false;
		let recoverable = false;
		let outputFiles: readonly WorkspaceProviderOutputFile[] | undefined;
		const run = (async () => {
			try {
				const result = await native.session.run(prompt, { messageId, onEvent: handleEvent });
				assistantText = result.assistantText;
				aborted = result.aborted;
				outputFiles = result.outputFiles;
				if (result.aborted) state.failure = "aborted";
				if (assistantText.length > 0) {
					native.messageCount += 1;
					native.estimatedMessageTokens += estimateTextTokens(assistantText);
				}
				await this.#persistAnswer(context, state, result, emit);
			} catch (error) {
				if (native.closingRecoverable) {
					aborted = true;
					recoverable = true;
				} else {
					state.failure = error instanceof Error ? error.message : String(error);
					this.#options.logger.warn("workspace native run failed", {
						error: state.failure,
						sessionId: context.sessionId,
					});
				}
			} finally {
				if (scheduled !== undefined) clearTimeout(scheduled);
				if (!state.settled) emit(true);
			}
		})();
		native.activeRun = run;
		void run.finally(() => {
			const hasPendingFollowUp = native.activeRun !== undefined && native.activeRun !== run;
			if (native.activeRun === run) native.activeRun = undefined;
			if (this.#options.onRunFinished !== undefined) {
				void Promise.resolve(
					this.#options.onRunFinished({
						aborted,
						assistantText,
						...(state.failure === undefined ? {} : { failure: state.failure }),
						...(hasPendingFollowUp ? { hasPendingFollowUp: true } : {}),
						...(outputFiles === undefined || outputFiles.length === 0 ? {} : { outputFiles }),
						...(recoverable ? { recoverable: true } : {}),
						sessionId: context.sessionId,
						taskId: context.taskId,
						workspaceKind: context.workspaceKind,
					}),
				).catch((error: unknown) => {
					this.#options.logger.warn("workspace run finished callback failed", {
						error: error instanceof Error ? error.message : String(error),
						sessionId: context.sessionId,
					});
				});
			}
		});
	}

	async #persistAnswer(
		context: WorkspaceContext,
		state: NativeRunState,
		result: TanStackWorkspaceRunResult & {
			readonly outputFiles?: readonly WorkspaceProviderOutputFile[];
		},
		emit: (settled?: boolean) => void,
	): Promise<void> {
		const rawText = result.assistantText.trim();
		const outputFiles = result.outputFiles ?? [];
		const text =
			rawText.length > 0
				? rawText
				: outputFiles.length > 0
					? outputFiles.map((file) => `[${file.fileName}]`).join(" ")
					: "";
		if (text.length === 0) return;
		const parts: Record<string, unknown>[] = [{ text, type: "text" }];
		for (const file of outputFiles) {
			parts.push({
				fileName: file.fileName,
				mediaId: file.mediaId,
				mimeType: file.mimeType,
				sizeBytes: file.sizeBytes,
				type: file.mimeType.startsWith("image/") ? "image" : "file",
			});
		}
		const database = this.#db();
		const entryId = `native-${randomUUID()}`;
		const now = new Date().toISOString();
		const runs = this.#options.runs?.();
		const anchor = await runs?.anchorForMessage({
			conversationId: context.sessionId,
			createIfMissing: true,
			durableRunKey: state.runId,
		});
		const seq = (await runs?.allocateSeq(context.sessionId)) ?? 0;
		const messageId = randomUUID();
		await database
			.insert(messages)
			.values({
				chatObjectId: context.chatObjectId,
				contentText: text,
				conversationId: context.sessionId,
				deliveryStatus: "sent",
				direction: "outbound",
				durableEntryId: entryId,
				id: messageId,
				ingestedAt: now,
				kind: "workspace",
				occurredAt: now,
				partsJson: JSON.stringify(parts),
				...(anchor === undefined ? {} : { runId: anchor.runId, segmentIndex: anchor.segmentIndex }),
				seq,
				senderDisplayName: "Tsukaima",
				senderExternalId: "tsukaima",
				updatedAt: now,
			})
			.onConflictDoNothing();
		await Promise.all([
			database
				.update(conversations)
				.set({ updatedAt: now })
				.where(eq(conversations.id, context.sessionId)),
			database
				.update(chatObjects)
				.set({ updatedAt: now })
				.where(eq(chatObjects.id, context.chatObjectId)),
		]);
		state.partialText = text;
		emit(true);
		await runs?.observeRunSnapshot(context.sessionId, snapshotOf(state)).catch(() => undefined);
		await runs
			?.settleRun({
				conversationId: context.sessionId,
				finalMessageId: messageId,
				status: state.failure === undefined ? "completed" : "failed",
			})
			.catch(() => undefined);
		this.#options.emitAfterReply({
			channelId: null,
			chatObjectId: context.chatObjectId,
			deliveryStatus: "sent",
			entryId,
			sessionId: context.sessionId,
			text,
		});
		await this.#options.audit?.({
			action: "workspace.native.answer",
			actorKind: "agent",
			payload: {
				entryId,
				threadId: result.sessionId,
				toolCalls: result.toolCalls,
				toolErrors: result.toolErrors,
			},
			result: "ok",
			targetId: context.sessionId,
			targetKind: "session",
		});
	}
}

export async function isWorkspaceWorktreeCheckout(path: string): Promise<boolean> {
	return await stat(join(path, ".git")).then(
		() => true,
		() => false,
	);
}
