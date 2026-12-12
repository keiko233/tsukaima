import { EventType, type StreamChunk } from "@tanstack/ai";
import type { ChatRunKind } from "../run-hooks.ts";
import type { LiveRunSnapshot } from "./chat-host-types.ts";

export interface RunTrackState {
	attempt: number;
	currentCallText: string;
	currentCallToolNames: string[];
	completedTools: Map<string, LiveRunSnapshot["tools"][number]>;
	draftTools: Map<string, { argumentsText: string; callId: string; toolName: string }>;
	failure: string | undefined;
	generationIndex: number;
	generationStartedAtMs: number | undefined;
	kind: ChatRunKind;
	lastFinishReason: string | null;
	lengthContinuations: number;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	narrationRound: number;
	operationId: string;
	partialText: string;
	partialThinking: string;
	rewriteContinuations: number;
	runningRequest: string;
	settled: boolean;
	startedAtMs: number;
	streamFlushAfterLineByGen: Map<number, number>;
	streamFlushQueue: Promise<void>;
	submissionRequestId: string | undefined;
	tools: Map<string, LiveRunSnapshot["tools"][number]>;
	turns: number;
}

export function createRunTrackState(input: {
	readonly kind: ChatRunKind;
	readonly model: RunTrackState["model"];
	readonly operationId: string;
	readonly runningRequest: string;
	readonly startedAtMs: number;
	readonly submissionRequestId: string | undefined;
}): RunTrackState {
	return {
		attempt: 1,
		currentCallText: "",
		currentCallToolNames: [],
		completedTools: new Map(),
		draftTools: new Map(),
		failure: undefined,
		generationIndex: 0,
		generationStartedAtMs: undefined,
		kind: input.kind,
		lastFinishReason: null,
		lengthContinuations: 0,
		model: input.model,
		narrationRound: 0,
		operationId: input.operationId,
		partialText: "",
		partialThinking: "",
		rewriteContinuations: 0,
		runningRequest: input.runningRequest,
		settled: false,
		startedAtMs: input.startedAtMs,
		streamFlushAfterLineByGen: new Map(),
		streamFlushQueue: Promise.resolve(),
		submissionRequestId: input.submissionRequestId,
		tools: new Map(),
		turns: 0,
	};
}

export function argumentsTextOf(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	let text: string;
	try {
		text = typeof value === "string" ? value : JSON.stringify(value);
	} catch {
		return undefined;
	}
	if (text.length === 0 || text === "{}") return undefined;
	return text.length <= 400 ? text : `${text.slice(0, 400)}…`;
}

function toolResultOutputText(content: unknown): string | undefined {
	if (content === undefined || content === null) return undefined;
	if (typeof content === "string") return content;
	try {
		return JSON.stringify(content) ?? String(content);
	} catch {
		return String(content);
	}
}

export function applyRunChunk(run: RunTrackState, chunk: StreamChunk): void {
	switch (chunk.type) {
		case EventType.RUN_STARTED:
			run.turns += 1;
			run.generationIndex += 1;
			run.generationStartedAtMs = chunk.timestamp ?? Date.now();
			run.lastFinishReason = null;
			run.currentCallText = "";
			run.currentCallToolNames = [];
			run.partialText = "";
			run.partialThinking = "";
			run.draftTools.clear();
			run.tools.clear();
			for (const [callId, tool] of run.completedTools) run.tools.set(callId, tool);
			return;
		case EventType.TEXT_MESSAGE_CONTENT:
			run.currentCallText += chunk.delta;
			run.partialText += chunk.delta;
			return;
		case EventType.REASONING_MESSAGE_CONTENT:
			run.partialThinking += chunk.delta;
			return;
		case EventType.TOOL_CALL_START:
			run.currentCallToolNames.push(chunk.toolCallName);
			run.draftTools.set(chunk.toolCallId, {
				argumentsText: "",
				callId: chunk.toolCallId,
				toolName: chunk.toolCallName,
			});
			return;
		case EventType.TOOL_CALL_ARGS: {
			const draft = run.draftTools.get(chunk.toolCallId);
			if (draft !== undefined) draft.argumentsText += chunk.delta;
			return;
		}
		case EventType.TOOL_CALL_END: {
			const draft = run.draftTools.get(chunk.toolCallId);
			if (draft === undefined) return;
			run.draftTools.delete(chunk.toolCallId);
			run.tools.set(chunk.toolCallId, {
				argumentsText: argumentsTextOf(draft.argumentsText),
				callId: draft.callId,
				output: undefined,
				status: "pending",
				toolName: draft.toolName,
			});
			return;
		}
		case EventType.TOOL_CALL_RESULT: {
			const slot = run.tools.get(chunk.toolCallId);
			if (slot === undefined) return;
			const error =
				(chunk as { readonly error?: unknown }).error !== undefined ||
				(
					chunk as {
						readonly metadata?: { readonly tanstack?: { readonly toolResultOutcome?: unknown } };
					}
				).metadata?.tanstack?.toolResultOutcome !== undefined;
			run.tools.set(chunk.toolCallId, {
				...slot,
				...(error ? { isError: true } : {}),
				output: toolResultOutputText(chunk.content),
				status: "done",
			});
			run.completedTools.set(chunk.toolCallId, run.tools.get(chunk.toolCallId)!);
			return;
		}
		case EventType.RUN_FINISHED:
			run.lastFinishReason =
				(chunk as { readonly finishReason?: string | null }).finishReason ?? null;
			return;
		case EventType.RUN_ERROR:
			run.failure = chunk.message;
			run.attempt += 1;
	}
}

export function executeRunTool(run: RunTrackState, toolCallId: string, toolName: string): void {
	const existing = run.tools.get(toolCallId);
	run.tools.set(toolCallId, {
		argumentsText: existing?.argumentsText,
		callId: toolCallId,
		output: existing?.output,
		status: "running",
		toolName,
	});
}

export function liveRunSnapshot(conversationId: string, run: RunTrackState): LiveRunSnapshot {
	return {
		attempt: run.attempt,
		conversationId,
		draftTools: [...run.draftTools.values()].map((draft) => ({
			argumentsText: argumentsTextOf(draft.argumentsText),
			callId: draft.callId,
			toolName: draft.toolName,
		})),
		failure: run.failure,
		generationStartedAtMs: run.generationStartedAtMs,
		model: run.model,
		partialText: run.partialText.length === 0 ? undefined : run.partialText,
		partialThinking: run.partialThinking.length === 0 ? undefined : run.partialThinking,
		retry: undefined,
		runId: run.operationId,
		settled: false,
		startedAtMs: run.startedAtMs,
		tools: [...run.tools.values()],
		turns: run.turns,
	};
}

export function emptyLiveRunSnapshot(conversationId: string, startedAtMs: number): LiveRunSnapshot {
	return {
		attempt: undefined,
		conversationId,
		draftTools: [],
		failure: undefined,
		generationStartedAtMs: undefined,
		model: undefined,
		partialText: undefined,
		partialThinking: undefined,
		retry: undefined,
		settled: true,
		startedAtMs,
		tools: [],
		turns: 0,
	};
}
