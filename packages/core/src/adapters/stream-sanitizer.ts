import type { AnyTextAdapter, StreamChunk } from "@tanstack/ai";
import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";

/** Tool-call lifecycle events that carry a name or an id the model must be able to trust. */
const TOOL_CALL_EVENT_TYPES = new Set(["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END"]);

type ChatStreamOwner = {
	chatStream?: (this: unknown, options: never) => AsyncIterable<StreamChunk>;
};

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Whether a tool-call chunk describes a call the runtime can execute.
 *
 * Malformed OpenAI-compatible upstreams emit `tool_calls` fragments with an empty `function.name`
 * (or no `id`). Synthesized into an AG-UI stream those become a ghost call named `""`, which fails
 * the tool-name schema and silently drops the SSE deltas of the whole turn — the root cause behind
 * Tsukaima's `tool-call-1` bug. A call with no name cannot be dispatched, so it is dropped here
 * instead of reaching the engine.
 */
function ghostReason(chunk: StreamChunk): string | undefined {
	const record = chunk as unknown as Record<string, unknown>;
	const type = text(record.type);
	if (type === undefined || !TOOL_CALL_EVENT_TYPES.has(type)) return undefined;
	const toolCallId = text(record.toolCallId);
	if (toolCallId === undefined || toolCallId.trim().length === 0) return "empty-tool-call-id";
	if (type === "TOOL_CALL_START") {
		const toolCallName = text(record.toolCallName);
		if (toolCallName === undefined || toolCallName.trim().length === 0)
			return "empty-tool-call-name";
	}
	return undefined;
}

/**
 * Wrap a provider stream so nameless or id-less tool calls never reach the engine.
 *
 * Dropped `TOOL_CALL_START` ids are remembered, so the matching `TOOL_CALL_ARGS` /
 * `TOOL_CALL_END` chunks of the same ghost call drop cleanly instead of arriving as orphans.
 * Everything else passes through untouched, in order.
 */
export async function* sanitizeStreamChunks(
	stream: AsyncIterable<StreamChunk>,
	options: OpenAIStreamSanitizerOptions = {},
): AsyncGenerator<StreamChunk> {
	const dropEmptyToolNames = options.dropEmptyToolNames ?? true;
	const droppedIds = new Set<string>();
	for await (const chunk of stream) {
		if (!dropEmptyToolNames) {
			yield chunk;
			continue;
		}
		const record = chunk as unknown as Record<string, unknown>;
		const toolCallId = text(record.toolCallId);
		if (toolCallId !== undefined && droppedIds.has(toolCallId)) {
			options.onDroppedGhostToolCall?.({
				reason: "dropped-tool-call-continuation",
				...(toolCallId === undefined ? {} : { toolCallId }),
			});
			continue;
		}
		const reason = ghostReason(chunk);
		if (reason === undefined) {
			yield chunk;
			continue;
		}
		if (toolCallId !== undefined && toolCallId.trim().length > 0) droppedIds.add(toolCallId);
		options.onDroppedGhostToolCall?.({
			reason,
			...(toolCallId === undefined ? {} : { toolCallId }),
			...(text(record.toolCallName) === undefined
				? {}
				: { toolCallName: text(record.toolCallName) }),
		});
	}
}

/**
 * Wrap any text adapter so every `chatStream` it returns is sanitized.
 *
 * The wrapper is a shallow view of `adapter` — same prototype, same own fields, only
 * `chatStream` replaced — because the provider adapters keep state in ordinary fields
 * (`this.client`, `this.config`, `this.model`). That keeps their behavior intact while letting
 * Tsukaima own the stream boundary, and works even if a future adapter stops extending
 * `BaseTextAdapter`.
 */
export function wrapAdapterWithStreamSanitizer<TAdapter extends AnyTextAdapter>(
	adapter: TAdapter,
	options: OpenAIStreamSanitizerOptions = {},
): TAdapter {
	const source = adapter as unknown as ChatStreamOwner;
	const original = source.chatStream;
	if (typeof original !== "function") return adapter;
	const host = Object.create(Object.getPrototypeOf(adapter)) as Record<string, unknown>;
	for (const key of Reflect.ownKeys(source)) {
		const descriptor = Reflect.getOwnPropertyDescriptor(source, key);
		if (descriptor !== undefined) Object.defineProperty(host, key, descriptor);
	}
	Object.defineProperty(host, "chatStream", {
		configurable: true,
		enumerable: true,
		value(streamOptions: never): AsyncGenerator<StreamChunk> {
			// `this` is the source adapter, never the host: a wrapped adapter must keep reading and
			// writing its own live state (the fake's response queue, a client's retry counters), and a
			// copied field would freeze the value the wrapper was built with.
			return sanitizeStreamChunks(original.call(source, streamOptions), options);
		},
		writable: true,
	});
	return host as TAdapter;
}
