import type { JsonObject, Tool as PiTool } from "@earendil-works/pi-ai";
import { EventType } from "@tanstack/ai";
import type {
	AdapterYieldChunk,
	AnyTextAdapter,
	DefaultMessageMetadataByModality,
	Modality,
	TextOptions,
} from "@tanstack/ai";
import {
	BaseTextAdapter,
	type StructuredOutputOptions,
	type StructuredOutputResult,
} from "@tanstack/ai/adapters";
import type {
	ResolveModelAdapterInput,
	ResolvedModelAdapter,
	TsukaimaModelAdapterPort,
} from "@tsukaima/core";
import type { PluginLogger } from "@tsukaima/sdk";
import type { ResolvedAcpProfile } from "./config.ts";
import { AcpChunkStream } from "./acp-chunks.ts";
import { buildAcpPrompt, jsonSchemaOf } from "./acp-prompt.ts";
import { startAcpChatToolBridge, type AcpChatToolBridge } from "./mcp-bridge.ts";
import type { AcpManagedClient, AcpProcessManager, AcpSessionContext } from "./process-manager.ts";
import type { AcpClientHandlers, AcpPromptInput, AcpPromptResult } from "./protocol.ts";

const ACP_API = "acp";

/** Permission requests are cancelled, and no filesystem or terminal handler is installed. */
const ACP_SESSION_HANDLERS: AcpClientHandlers = {
	onPermissionRequest: () => ({ outcome: "cancelled" }),
};

/** Structural view of the stdio client methods this adapter needs beyond `AcpManagedClient`. */
interface AcpProtocolClient {
	prompt(input: AcpPromptInput): Promise<AcpPromptResult>;
	setSessionHandlers?(sessionId: string, handlers: AcpClientHandlers | undefined): void;
}

export interface AcpTextAdapterOptions {
	readonly logger?: PluginLogger;
	readonly processManager: Pick<AcpProcessManager, "withSession">;
	readonly profile: ResolvedAcpProfile;
	readonly toolsRootDir?: string;
}

/**
 * Buffer for chunks produced inside the ACP callback, which cannot `yield` from the generator.
 * Values stay in order, and the reader finishes as soon as the producer closes the buffer.
 */
class ChunkBuffer {
	readonly #values: AdapterYieldChunk[] = [];
	#wake: (() => void) | undefined;
	#closed = false;

	push(...values: readonly AdapterYieldChunk[]): void {
		this.#values.push(...values);
		this.#wake?.();
	}

	close(): void {
		this.#closed = true;
		this.#wake?.();
	}

	async *read(): AsyncGenerator<AdapterYieldChunk> {
		for (;;) {
			while (this.#values.length > 0) yield this.#values.shift() as AdapterYieldChunk;
			if (this.#closed) return;
			await new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
		}
	}
}

/**
 * TanStack AI text adapter for an ACP agent: one `chatStream` is one ACP session turn translated
 * into AG-UI chunks. `agent_thought_chunk` becomes reasoning, `agent_message_chunk` becomes text,
 * and tools reach the agent through the profile's tool bridge mode.
 *
 * ACP reports tool use only as completed calls, so a call is emitted whole rather than streamed.
 * Permission requests are always cancelled, which keeps a chat-surface ACP turn off the host.
 */
export class AcpTextAdapter<TModel extends string = string> extends BaseTextAdapter<
	TModel,
	Record<string, unknown>,
	readonly Modality[],
	DefaultMessageMetadataByModality
> {
	readonly name = "acp";
	override readonly api = ACP_API;
	override readonly provider = "acp";
	override readonly inputModalities: readonly Modality[] = ["text", "image"];

	readonly #logger: PluginLogger | undefined;
	readonly #processManager: Pick<AcpProcessManager, "withSession">;
	readonly #profile: ResolvedAcpProfile;
	readonly #toolsRootDir: string | undefined;

	constructor(model: TModel, options: AcpTextAdapterOptions) {
		super({}, model);
		this.#logger = options.logger;
		this.#processManager = options.processManager;
		this.#profile = options.profile;
		this.#toolsRootDir = options.toolsRootDir;
	}

	async *chatStream(
		options: TextOptions<Record<string, unknown>>,
	): AsyncGenerator<AdapterYieldChunk> {
		const profile = this.#profile;
		const runId = options.runId ?? `acp-run-${Date.now().toString(36)}`;
		const threadId = options.threadId;
		const signal = options.abortController?.signal;
		const model = options.model ?? this.model;
		const buffer = new ChunkBuffer();
		const stream = new AcpChunkStream(runId, model, (chunk) => buffer.push(chunk));
		const tools = options.tools ?? [];
		const promptJson = profile.toolBridgeMode === "prompt-json" && tools.length > 0;
		const useMcpBridge = profile.toolBridgeMode === "mcp-bridge" && tools.length > 0;
		let bridge: AcpChatToolBridge | undefined;

		stream.runStarted(threadId);

		const turn = (async (): Promise<string | undefined> => {
			throwIfAborted(signal);
			if (useMcpBridge) {
				const bridgeTools: PiTool[] = tools.map((tool) => ({
					description: tool.description,
					name: tool.name,
					parameters: jsonSchemaOf(tool) as JsonObject,
				}));
				bridge = await startAcpChatToolBridge(bridgeTools);
			}
			const prompt = buildAcpPrompt({
				images: profileSupportsImages(profile, model),
				messages: options.messages,
				promptJson,
				systemPrompts: (options.systemPrompts ?? []).map((entry) =>
					typeof entry === "string" ? entry : entry.content,
				),
				tools,
			});
			try {
				return await this.#processManager.withSession(
					profile,
					{
						...(profile.cwd === undefined ? {} : { cwd: profile.cwd }),
						...(bridge === undefined ? {} : { mcpServers: [bridge.mcpServer] }),
						...(isKnownModel(profile, model) ? { modelId: model } : {}),
						...(signal === undefined ? {} : { signal }),
						...(this.#toolsRootDir === undefined ? {} : { toolsRootDir: this.#toolsRootDir }),
					},
					async (session: AcpSessionContext) => {
						throwIfAborted(signal);
						const protocol = asProtocolClient(session.client);
						if (protocol === undefined) throw new Error("ACP client does not support prompting");
						const setHandlers = protocol.setSessionHandlers;
						if (setHandlers !== undefined) {
							setHandlers.call(protocol, session.sessionId, ACP_SESSION_HANDLERS);
						}
						try {
							const result = await protocol.prompt({
								...(signal === undefined ? {} : { signal }),
								onUpdate: (update) => stream.update(update, promptJson),
								prompt,
								sessionId: session.sessionId,
								timeoutMs: profile.requestTimeoutMs,
							});
							throwIfAborted(signal);
							stream.finish(promptJson);
							for (const captured of bridge?.getToolCalls() ?? []) stream.toolCall(captured);
							if (result.stopReason === "cancelled" || result.stopReason === "canceled") {
								throw abortError();
							}
							return result.stopReason;
						} finally {
							if (setHandlers !== undefined)
								setHandlers.call(protocol, session.sessionId, undefined);
						}
					},
				);
			} finally {
				await bridge?.close();
			}
		})().then(
			(stopReason) => {
				buffer.push(stream.runFinished(stopReason, threadId));
				buffer.close();
				return undefined;
			},
			(error: unknown) => {
				// Chunks that were already streamed still have to reach the consumer.
				buffer.push(stream.runError(error));
				buffer.close();
				return error as unknown;
			},
		);

		try {
			for await (const chunk of buffer.read()) yield chunk;
			const failure = await turn;
			if (failure !== undefined) {
				const message = failure instanceof Error ? failure.message : String(failure);
				const aborted =
					signal?.aborted === true || (failure instanceof Error && failure.name === "AbortError");
				if (!aborted) {
					this.#logger?.warn("ACP adapter stream failed", { error: message, modelId: model });
				}
			}
		} catch (error) {
			this.#logger?.warn("ACP adapter reader failed", {
				error: error instanceof Error ? error.message : String(error),
				modelId: model,
			});
		}
	}

	/**
	 * ACP has no native structured output: run one turn and parse the answer as JSON.
	 * The schema is appended to the prompt so the agent returns conforming text.
	 */
	async structuredOutput(
		options: StructuredOutputOptions<Record<string, unknown>>,
	): Promise<StructuredOutputResult<unknown>> {
		const textParts: string[] = [];
		for await (const chunk of this.chatStream(structuredChatOptions(options))) {
			if (chunk.type === EventType.TEXT_MESSAGE_CONTENT && typeof chunk.delta === "string") {
				textParts.push(chunk.delta);
			}
		}
		const rawText = textParts.join("");
		return { data: JSON.parse(extractJsonObject(rawText)) as unknown, model: this.model, rawText };
	}
}

/** Whether the profile's entry for `model` says it can read images. */
function profileSupportsImages(profile: ResolvedAcpProfile, model: string): boolean {
	const entry = profile.enabledModels.find((candidate) => candidate.id === model);
	return (entry ?? profile.models[0])?.supportsImage === true;
}

/** ACP only accepts a `modelId` switch for a model the profile actually declares. */
function isKnownModel(profile: ResolvedAcpProfile, model: string): boolean {
	return profile.enabledModels.some((entry) => entry.id === model);
}

function asProtocolClient(client: AcpManagedClient): AcpProtocolClient | undefined {
	const candidate = client as Partial<AcpProtocolClient>;
	return typeof candidate.prompt === "function" ? (candidate as AcpProtocolClient) : undefined;
}

function abortError(): Error {
	const error = new Error("ACP model request was aborted");
	error.name = "AbortError";
	return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) throw abortError();
}

/**
 * Structured output has no ACP wire equivalent, so the schema travels as a prompt instruction and
 * the answer is parsed back out of the assistant text.
 */
function structuredChatOptions(
	options: StructuredOutputOptions<Record<string, unknown>>,
): TextOptions<Record<string, unknown>> {
	const chatOptions = options.chatOptions as TextOptions<Record<string, unknown>>;
	const schema = JSON.stringify(options.outputSchema);
	return {
		...chatOptions,
		systemPrompts: [...(chatOptions.systemPrompts ?? []), jsonOnlyInstruction(schema)],
	};
}

function jsonOnlyInstruction(schema: string): string {
	return [
		"Answer with a single JSON object and nothing else.",
		`The object must validate against this JSON Schema:`,
		schema,
	].join("\n");
}

export interface CreateAcpModelAdapterPortOptions extends Omit<AcpTextAdapterOptions, "profile"> {
	readonly profiles: readonly ResolvedAcpProfile[];
}

/**
 * Model adapter port over one or more ACP profiles, the TanStack replacement for
 * `createAcpModelPort`. Adapters are cached per profile and model, so an ACP agent process is
 * reused across turns the same way the legacy model port reused it.
 */
export function createAcpModelAdapterPort(
	options: CreateAcpModelAdapterPortOptions,
): TsukaimaModelAdapterPort {
	const { profiles, ...adapterOptions } = options;
	const cache = new Map<string, ResolvedModelAdapter>();
	return {
		async resolveAdapter(input: ResolveModelAdapterInput): Promise<ResolvedModelAdapter> {
			const profile =
				profiles.find((candidate) => candidate.providerId === input.providerId) ??
				(profiles.length === 1 ? profiles[0] : undefined);
			if (profile === undefined) {
				throw new Error(`Unknown ACP provider ${JSON.stringify(input.providerId)}.`);
			}
			const cacheKey = `${profile.id}\u0000${input.modelId}`;
			const cached = cache.get(cacheKey);
			if (cached !== undefined) return cached;
			const known =
				profile.enabledModels.find((entry) => entry.id === input.modelId) ?? profile.models[0];
			const resolved: ResolvedModelAdapter = {
				adapter: new AcpTextAdapter(input.modelId, {
					...adapterOptions,
					profile,
				}) as AnyTextAdapter,
				...(known?.contextWindow === undefined ? {} : { contextWindow: known.contextWindow }),
				...(known?.maxOutputTokens === undefined ? {} : { maxOutputTokens: known.maxOutputTokens }),
				modelId: input.modelId,
				providerId: profile.providerId,
				supportsReasoning: known?.supportsReasoning ?? false,
			};
			cache.set(cacheKey, resolved);
			return resolved;
		},
	};
}

/** First balanced JSON object in `text`, so a preamble before the answer is tolerated. */
function extractJsonObject(text: string): string {
	const start = text.indexOf("{");
	if (start === -1) throw new Error("ACP structured output contained no JSON object");
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const character = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') inString = true;
		else if (character === "{") depth += 1;
		else if (character === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	throw new Error("ACP structured output contained an unterminated JSON object");
}
