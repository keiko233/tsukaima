import type { AdapterYieldChunk, AnyTextAdapter, TextOptions } from "@tanstack/ai";
import {
	BaseTextAdapter,
	type StructuredOutputOptions,
	type StructuredOutputResult,
} from "@tanstack/ai/adapters";
import type { ConversationAgentSettings, LiveRunSnapshot } from "@tsukaima/core";
import { record as recordOf } from "../records.ts";

const CHARS_PER_ESTIMATED_TOKEN = 4;
/** Cap for tool output included in live snapshots; full output stays in the model transcript. */
export const WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS = 4_000;
const LIVE_TOOL_OUTPUT_TRUNCATION_MARKER = "\n… [truncated]";

export interface NativeToolState {
	readonly argumentsText: string | undefined;
	readonly callId: string;
	isError: boolean;
	output: string;
	status: "done" | "pending" | "running";
	readonly toolName: string;
}

export interface NativeRunState {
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

export function estimateTextTokens(text: string): number {
	if (text.length === 0) return 0;
	return Math.ceil(Buffer.byteLength(text, "utf-8") / CHARS_PER_ESTIMATED_TOKEN);
}

export function isTextAdapter(value: unknown): value is AnyTextAdapter {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { readonly chatStream?: unknown; readonly kind?: unknown };
	return candidate.kind === "text" && typeof candidate.chatStream === "function";
}

export function argumentsText(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		const text = JSON.stringify(value);
		return text === undefined || text === "{}" ? undefined : text.slice(0, 400);
	} catch {
		return undefined;
	}
}

export function truncateLiveToolOutput(text: string): string {
	if (text.length <= WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS) return text;
	return `${text.slice(
		0,
		WORKSPACE_NATIVE_LIVE_TOOL_OUTPUT_MAX_CHARS - LIVE_TOOL_OUTPUT_TRUNCATION_MARKER.length,
	)}${LIVE_TOOL_OUTPUT_TRUNCATION_MARKER}`;
}

export function extractToolResultText(result: unknown): string {
	if (typeof result === "string") return result;
	const record = recordOf(result);
	const content = Array.isArray(record.content) ? record.content : [];
	return content
		.map((part) => recordOf(part))
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => String(part.text))
		.join("\n");
}

export function snapshotOf(state: NativeRunState): LiveRunSnapshot {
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

export function pipeTextOfBlocks(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => recordOf(block))
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => String(block.text))
		.join("");
}

export function pipeThinkingOfBlocks(blocks: unknown): string {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.map((block) => recordOf(block))
		.filter((block) => block.type === "thinking" && typeof block.thinking === "string")
		.map((block) => String(block.thinking))
		.join("");
}

export function mapThinkingLevelToReasoning(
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

type AdapterModalities = readonly ("text" | "image")[];
type AdapterMessageMetadata = {
	text: unknown;
	image: unknown;
	audio: unknown;
	video: unknown;
	document: unknown;
};

export class UnconfiguredWorkspaceTextAdapter extends BaseTextAdapter<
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
