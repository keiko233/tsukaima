import { EventType, type StreamChunk } from "@tanstack/ai";
import { computeRunStepCount, type RunRound } from "@tsukaima/contracts";
import type { ChatRunKind } from "../run-hooks.ts";
import type { LiveRunSnapshot } from "./chat-host-types.ts";

export interface RunRoundDraft {
	durationMs: number | undefined;
	failure: string | undefined;
	generationIndex: number;
	intermediateText: string;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	roundIndex: number;
	startedAtMs: number;
	stopReason: RunRound["stopReason"];
	thinking: string;
	toolCalls: Map<string, LiveRunSnapshot["tools"][number]>;
}

export interface RunTrackState {
	attempt: number;
	consecutiveObserveCalls: number;
	currentCallText: string;
	currentCallToolNames: string[];
	deviceToolCalls: number;
	draftTools: Map<string, { argumentsText: string; callId: string; toolName: string }>;
	failure: string | undefined;
	forceWrapUp: boolean;
	generationIndex: number;
	generationStartedAtMs: number | undefined;
	goalStarted: boolean;
	kind: ChatRunKind;
	lastFinishReason: string | null;
	lastToolName: string | undefined;
	loadedSkillNames: Set<string>;
	lengthContinuations: number;
	model: { readonly modelId: string; readonly providerId: string } | undefined;
	narrationRound: number;
	operationId: string;
	partialText: string;
	partialThinking: string;
	rewriteContinuations: number;
	rounds: RunRoundDraft[];
	runningRequest: string;
	settled: boolean;
	skillMutated: boolean;
	skillNudgeInjected: boolean;
	startedAtMs: number;
	stepBudgetReached: boolean;
	streamFlushAfterLineByGen: Map<number, number>;
	streamFlushQueue: Promise<void>;
	submissionRequestId: string | undefined;
	toolCallRoundIndex: Map<string, number>;
	tools: Map<string, LiveRunSnapshot["tools"][number]>;
	toolErrorCount: number;
	totalToolCalls: number;
	turns: number;
	wrapUpContinuations: number;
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
		consecutiveObserveCalls: 0,
		currentCallText: "",
		currentCallToolNames: [],
		deviceToolCalls: 0,
		draftTools: new Map(),
		failure: undefined,
		forceWrapUp: false,
		generationIndex: 0,
		generationStartedAtMs: undefined,
		goalStarted: false,
		kind: input.kind,
		lastFinishReason: null,
		lastToolName: undefined,
		loadedSkillNames: new Set(),
		lengthContinuations: 0,
		model: input.model,
		narrationRound: 0,
		operationId: input.operationId,
		partialText: "",
		partialThinking: "",
		rewriteContinuations: 0,
		rounds: [],
		runningRequest: input.runningRequest,
		settled: false,
		skillMutated: false,
		skillNudgeInjected: false,
		startedAtMs: input.startedAtMs,
		stepBudgetReached: false,
		streamFlushAfterLineByGen: new Map(),
		streamFlushQueue: Promise.resolve(),
		submissionRequestId: input.submissionRequestId,
		toolCallRoundIndex: new Map(),
		tools: new Map(),
		toolErrorCount: 0,
		totalToolCalls: 0,
		turns: 0,
		wrapUpContinuations: 0,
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

function toStopReason(
	finishReason: string | null | undefined,
	hasTools: boolean,
): RunRound["stopReason"] {
	if (finishReason === "tool_calls" || finishReason === "toolUse") return "toolUse";
	if (finishReason === "length") return "length";
	if (finishReason === "aborted") return "aborted";
	if (finishReason === "error") return "error";
	return hasTools ? "toolUse" : "stop";
}

function ensureCurrentRound(run: RunTrackState, now: number): RunRoundDraft {
	const existing = run.rounds.at(-1);
	if (existing !== undefined) return existing;
	const created: RunRoundDraft = {
		durationMs: undefined,
		failure: undefined,
		generationIndex: run.generationIndex,
		intermediateText: "",
		model: run.model,
		roundIndex: 0,
		startedAtMs: run.generationStartedAtMs ?? run.startedAtMs ?? now,
		stopReason: undefined,
		thinking: "",
		toolCalls: new Map(),
	};
	run.rounds.push(created);
	return created;
}

function finalizeOpenRound(run: RunTrackState, now: number): void {
	const current = run.rounds.at(-1);
	if (current === undefined) return;
	if (current.durationMs === undefined) {
		current.durationMs = Math.max(0, Math.round(now - current.startedAtMs));
	}
	if (current.stopReason === undefined) {
		current.stopReason = current.toolCalls.size > 0 ? "toolUse" : "stop";
	}
}

function serializeRounds(rounds: readonly RunRoundDraft[], keepFinalText: boolean): RunRound[] {
	return rounds.map((round, index) => {
		const isLast = index === rounds.length - 1;
		const keepText =
			round.intermediateText.length > 0 && (round.toolCalls.size > 0 || (keepFinalText && isLast));
		return {
			...(round.durationMs === undefined ? {} : { durationMs: round.durationMs }),
			...(round.failure === undefined ? {} : { failure: round.failure }),
			...(keepText ? { intermediateText: round.intermediateText } : {}),
			...(round.model === undefined ? {} : { model: round.model }),
			roundIndex: round.roundIndex,
			...(round.stopReason === undefined ? {} : { stopReason: round.stopReason }),
			...(round.thinking.length === 0 ? {} : { thinking: round.thinking }),
			toolCalls: [...round.toolCalls.values()].map((tool) => ({
				argumentsText: tool.argumentsText ?? "",
				callId: tool.callId,
				isError: tool.isError === true,
				output: tool.output ?? "",
				status: tool.status,
				toolName: tool.toolName,
			})),
		};
	});
}

export function runTrackRounds(run: RunTrackState, keepFinalText = false): RunRound[] {
	return serializeRounds(run.rounds, keepFinalText);
}

/**
 * Freeze and return all rounds accumulated before a steer message, resetting per-segment
 * round buffers so continuation rounds start cleanly at `roundIndex: 0` with zero leakage.
 */
export function freezeBeforeSteer(run: RunTrackState, now = Date.now()): RunRound[] {
	finalizeOpenRound(run, now);
	const frozen = serializeRounds(run.rounds, false);
	run.rounds = [];
	run.toolCallRoundIndex.clear();
	run.tools.clear();
	run.draftTools.clear();
	run.currentCallText = "";
	run.currentCallToolNames = [];
	run.partialText = "";
	run.partialThinking = "";
	return frozen;
}

export function applyRunChunk(run: RunTrackState, chunk: StreamChunk): void {
	const now = chunk.timestamp ?? Date.now();
	switch (chunk.type) {
		case EventType.RUN_STARTED:
			finalizeOpenRound(run, now);
			run.turns += 1;
			run.generationIndex += 1;
			run.generationStartedAtMs = now;
			run.lastFinishReason = null;
			run.currentCallText = "";
			run.currentCallToolNames = [];
			run.partialText = "";
			run.partialThinking = "";
			run.draftTools.clear();
			run.tools.clear();
			run.rounds.push({
				durationMs: undefined,
				failure: undefined,
				generationIndex: run.generationIndex,
				intermediateText: "",
				model: run.model,
				roundIndex: run.rounds.length,
				startedAtMs: now,
				stopReason: undefined,
				thinking: "",
				toolCalls: new Map(),
			});
			return;
		case EventType.TEXT_MESSAGE_CONTENT: {
			run.currentCallText += chunk.delta;
			run.partialText += chunk.delta;
			const current = ensureCurrentRound(run, now);
			current.intermediateText += chunk.delta;
			return;
		}
		case EventType.REASONING_MESSAGE_CONTENT: {
			run.partialThinking += chunk.delta;
			const current = ensureCurrentRound(run, now);
			current.thinking += chunk.delta;
			return;
		}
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
			const current = ensureCurrentRound(run, now);
			const slot: LiveRunSnapshot["tools"][number] = {
				argumentsText: argumentsTextOf(draft.argumentsText),
				callId: draft.callId,
				output: undefined,
				status: "pending",
				toolName: draft.toolName,
			};
			if (draft.toolName === "load_skill" || draft.toolName === "skills.load") {
				try {
					const parsedArgs = JSON.parse(draft.argumentsText) as { readonly name?: unknown };
					if (typeof parsedArgs.name === "string" && parsedArgs.name.trim().length > 0) {
						run.loadedSkillNames.add(parsedArgs.name.trim());
					}
				} catch {}
			}
			run.tools.set(chunk.toolCallId, slot);
			current.toolCalls.set(chunk.toolCallId, slot);
			current.stopReason = "toolUse";
			run.toolCallRoundIndex.set(chunk.toolCallId, current.roundIndex);
			return;
		}
		case EventType.TOOL_CALL_RESULT: {
			const ownerIndex = run.toolCallRoundIndex.get(chunk.toolCallId);
			const ownerRound = ownerIndex !== undefined ? run.rounds[ownerIndex] : run.rounds.at(-1);
			const slot = ownerRound?.toolCalls.get(chunk.toolCallId) ?? run.tools.get(chunk.toolCallId);
			if (slot === undefined) return;
			const error =
				(chunk as { readonly error?: unknown }).error !== undefined ||
				(
					chunk as {
						readonly metadata?: { readonly tanstack?: { readonly toolResultOutcome?: unknown } };
					}
				).metadata?.tanstack?.toolResultOutcome !== undefined;
			const outputText = toolResultOutputText(chunk.content);
			if (error || (outputText !== undefined && /^\s*\{\s*"error"\s*:/u.test(outputText))) {
				run.toolErrorCount += 1;
			}
			const updated: LiveRunSnapshot["tools"][number] = {
				...slot,
				...(error ? { isError: true } : {}),
				output: outputText,
				status: "done",
			};
			if (ownerRound !== undefined) {
				ownerRound.toolCalls.set(chunk.toolCallId, updated);
			}
			if (ownerRound === run.rounds.at(-1) || run.tools.has(chunk.toolCallId)) {
				run.tools.set(chunk.toolCallId, updated);
			}
			return;
		}
		case EventType.RUN_FINISHED: {
			const finishReason =
				(chunk as { readonly finishReason?: string | null }).finishReason ?? null;
			run.lastFinishReason = finishReason;
			const current = run.rounds.at(-1);
			if (current !== undefined) {
				current.durationMs = Math.max(0, Math.round(now - current.startedAtMs));
				current.stopReason = toStopReason(finishReason, current.toolCalls.size > 0);
			}
			return;
		}
		case EventType.RUN_ERROR: {
			run.failure = chunk.message;
			run.attempt += 1;
			const current = run.rounds.at(-1);
			if (current !== undefined) {
				current.failure = chunk.message;
				current.stopReason = "error";
				current.durationMs = Math.max(0, Math.round(now - current.startedAtMs));
			}
			return;
		}
	}
}

export function executeRunTool(run: RunTrackState, toolCallId: string, toolName: string): void {
	const ownerIndex = run.toolCallRoundIndex.get(toolCallId);
	const current = ensureCurrentRound(run, Date.now());
	const ownerRound = ownerIndex !== undefined ? (run.rounds[ownerIndex] ?? current) : current;
	const existing = ownerRound.toolCalls.get(toolCallId) ?? run.tools.get(toolCallId);
	const slot: LiveRunSnapshot["tools"][number] = {
		argumentsText: existing?.argumentsText,
		callId: toolCallId,
		output: existing?.output,
		status: "running",
		toolName,
	};
	ownerRound.toolCalls.set(toolCallId, slot);
	ownerRound.stopReason = "toolUse";
	run.toolCallRoundIndex.set(toolCallId, ownerRound.roundIndex);
	if (ownerRound === current) {
		run.tools.set(toolCallId, slot);
	}
}

export function liveRunSnapshot(conversationId: string, run: RunTrackState): LiveRunSnapshot {
	const rounds = runTrackRounds(run, run.failure !== undefined);
	return {
		attempt: run.attempt,
		conversationId,
		draftTools: [...run.draftTools.values()].map((draft) => ({
			argumentsText: argumentsTextOf(draft.argumentsText),
			callId: draft.callId,
			toolName: draft.toolName,
		})),
		failure: run.failure,
		generationIndex: run.generationIndex,
		generationStartedAtMs: run.generationStartedAtMs,
		model: run.model,
		partialText: run.partialText.length === 0 ? undefined : run.partialText,
		partialThinking: run.partialThinking.length === 0 ? undefined : run.partialThinking,
		retry: undefined,
		rounds,
		runId: run.operationId,
		settled: false,
		startedAtMs: run.startedAtMs,
		stepCount: computeRunStepCount(rounds),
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
		generationIndex: 0,
		generationStartedAtMs: undefined,
		model: undefined,
		partialText: undefined,
		partialThinking: undefined,
		retry: undefined,
		rounds: [],
		settled: true,
		startedAtMs,
		stepCount: 0,
		tools: [],
		turns: 0,
	};
}
