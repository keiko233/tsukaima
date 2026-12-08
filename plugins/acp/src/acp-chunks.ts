import { EventType } from "@tanstack/ai";
import type { AdapterYieldChunk } from "@tanstack/ai";
import type { AcpSessionUpdate } from "./protocol.ts";

const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";

/** One completed ACP tool call: what the MCP bridge captures and prompt-json parses to. */
export interface CapturedToolCall {
	readonly arguments: Record<string, unknown>;
	readonly id: string;
	readonly name: string;
}

/**
 * Translates ACP session updates into AG-UI chunks.
 *
 * ACP carries no message or tool-call ids and may interleave thought and message chunks, so each
 * kind keeps its own message id and switching kinds closes the block that was open. With
 * `promptJson`, text is scanned for the tool-call marker block instead of streamed verbatim,
 * because an agent that cannot see the MCP tool server announces its calls inline.
 */
export class AcpChunkStream {
	readonly #runId: string;
	readonly #model: string;
	readonly #emit: (chunk: AdapterYieldChunk) => void;
	#textOpen = false;
	#reasoningOpen = false;
	#toolCallCount = 0;
	#markerBuffer = "";
	#insideMarker = false;

	constructor(runId: string, model: string, emit: (chunk: AdapterYieldChunk) => void) {
		this.#runId = runId;
		this.#model = model;
		this.#emit = emit;
	}

	runStarted(threadId: string): void {
		this.#emit({
			model: this.#model,
			runId: this.#runId,
			timestamp: Date.now(),
			threadId,
			type: EventType.RUN_STARTED,
		});
	}

	update(update: AcpSessionUpdate, promptJson: boolean): void {
		const value = updateText(update);
		if (value.length === 0) return;
		if (update.sessionUpdate === "agent_thought_chunk") {
			this.reasoningDelta(value);
			return;
		}
		if (update.sessionUpdate !== "agent_message_chunk") return;
		if (promptJson) this.#bufferForMarker(value);
		else this.textDelta(value);
	}

	/** Close whatever is still open at the end of the turn. */
	finish(promptJson: boolean): void {
		if (promptJson) {
			const tail = this.#insideMarker
				? `${TOOL_CALL_OPEN}${this.#markerBuffer}`
				: this.#markerBuffer;
			this.#markerBuffer = "";
			if (tail.length > 0) this.textDelta(tail);
		}
		this.closeReasoning();
		this.closeText();
	}

	/** Emit one whole tool call: ACP reports calls only after the agent finished them. */
	toolCall(call: CapturedToolCall): void {
		this.closeReasoning();
		this.closeText();
		this.#toolCallCount += 1;
		this.#emit({
			model: this.#model,
			timestamp: Date.now(),
			toolCallId: call.id,
			toolCallName: call.name,
			type: EventType.TOOL_CALL_START,
		});
		this.#emit({
			delta: JSON.stringify(call.arguments),
			model: this.#model,
			timestamp: Date.now(),
			toolCallId: call.id,
			type: EventType.TOOL_CALL_ARGS,
		});
		this.#emit({
			input: call.arguments,
			model: this.#model,
			timestamp: Date.now(),
			toolCallId: call.id,
			type: EventType.TOOL_CALL_END,
		});
	}

	runFinished(rawStopReason: string | undefined, threadId: string): AdapterYieldChunk {
		return {
			finishReason:
				this.#toolCallCount > 0
					? "tool_calls"
					: rawStopReason === "length" || rawStopReason === "max_tokens"
						? "length"
						: "stop",
			model: this.#model,
			runId: this.#runId,
			threadId,
			timestamp: Date.now(),
			type: EventType.RUN_FINISHED,
		};
	}

	runError(error: unknown): AdapterYieldChunk {
		const message = error instanceof Error ? error.message : String(error);
		return {
			error: { message },
			message,
			model: this.#model,
			timestamp: Date.now(),
			type: EventType.RUN_ERROR,
		};
	}

	get toolCallCount(): number {
		return this.#toolCallCount;
	}

	private textDelta(value: string): void {
		if (value.length === 0) return;
		this.closeReasoning();
		if (!this.#textOpen) {
			this.#textOpen = true;
			this.#emit({
				messageId: this.#messageId("text"),
				model: this.#model,
				role: "assistant",
				timestamp: Date.now(),
				type: EventType.TEXT_MESSAGE_START,
			});
		}
		this.#emit({
			delta: value,
			messageId: this.#messageId("text"),
			model: this.#model,
			timestamp: Date.now(),
			type: EventType.TEXT_MESSAGE_CONTENT,
		});
	}

	private reasoningDelta(value: string): void {
		if (value.length === 0) return;
		this.closeText();
		if (!this.#reasoningOpen) {
			this.#reasoningOpen = true;
			this.#emit({
				messageId: this.#messageId("reasoning"),
				role: "reasoning",
				timestamp: Date.now(),
				type: EventType.REASONING_MESSAGE_START,
			});
		}
		this.#emit({
			delta: value,
			messageId: this.#messageId("reasoning"),
			model: this.#model,
			timestamp: Date.now(),
			type: EventType.REASONING_MESSAGE_CONTENT,
		});
	}

	/**
	 * Split buffered text into prose and complete tool-call blocks.
	 *
	 * A marker's opening tag can straddle two chunks, so a suffix that could still become the tag
	 * is held back until the next chunk decides what it is.
	 */
	#bufferForMarker(value: string): void {
		this.#markerBuffer += value;
		for (;;) {
			if (!this.#insideMarker) {
				const open = this.#markerBuffer.indexOf(TOOL_CALL_OPEN);
				if (open === -1) {
					const held = longestSuffixPrefixLength(this.#markerBuffer, TOOL_CALL_OPEN);
					const flushLength = this.#markerBuffer.length - held;
					if (flushLength > 0) {
						this.textDelta(this.#markerBuffer.slice(0, flushLength));
						this.#markerBuffer = this.#markerBuffer.slice(flushLength);
					}
					return;
				}
				if (open > 0) this.textDelta(this.#markerBuffer.slice(0, open));
				this.#markerBuffer = this.#markerBuffer.slice(open + TOOL_CALL_OPEN.length);
				this.#insideMarker = true;
				continue;
			}
			const close = this.#markerBuffer.indexOf(TOOL_CALL_CLOSE);
			if (close === -1) return;
			const raw = this.#markerBuffer.slice(0, close);
			this.#markerBuffer = this.#markerBuffer.slice(close + TOOL_CALL_CLOSE.length);
			this.#insideMarker = false;
			const parsed = parseToolCallJson(raw, `${this.#runId}-tool-${this.#toolCallCount}`);
			if (parsed === undefined) this.textDelta(`${TOOL_CALL_OPEN}${raw}${TOOL_CALL_CLOSE}`);
			else this.toolCall(parsed);
		}
	}

	#messageId(kind: "text" | "reasoning"): string {
		return `${this.#runId}-${kind}`;
	}

	private closeText(): void {
		if (!this.#textOpen) return;
		this.#textOpen = false;
		this.#emit({
			messageId: this.#messageId("text"),
			model: this.#model,
			timestamp: Date.now(),
			type: EventType.TEXT_MESSAGE_END,
		});
	}

	private closeReasoning(): void {
		if (!this.#reasoningOpen) return;
		this.#reasoningOpen = false;
		this.#emit({
			messageId: this.#messageId("reasoning"),
			timestamp: Date.now(),
			type: EventType.REASONING_MESSAGE_END,
		});
	}
}

function updateText(update: AcpSessionUpdate): string {
	if (typeof update.text === "string") return update.text;
	const content = update.content;
	if (content === undefined) return "";
	if (Array.isArray(content)) {
		return content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
	}
	const block = content as { type: string };
	return block.type === "text" ? (block as unknown as { text: string }).text : "";
}

function parseToolCallJson(raw: string, id: string): CapturedToolCall | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim());
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	const name = typeof record.name === "string" ? record.name.trim() : "";
	const args = record.arguments;
	// A nameless call would become a ghost tool call downstream, so it stays visible text.
	if (name.length === 0) return undefined;
	if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
	return { arguments: args as Record<string, unknown>, id, name };
}

function longestSuffixPrefixLength(value: string, prefix: string): number {
	const max = Math.min(value.length, prefix.length - 1);
	for (let length = max; length > 0; length -= 1) {
		if (value.endsWith(prefix.slice(0, length))) return length;
	}
	return 0;
}
