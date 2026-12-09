import type {
	ActivityPart,
	MessagePart,
	TextPart,
	ThinkingPart,
	ToolCallPart,
	ToolResultPart,
	UIMessage,
} from "@tanstack/ai/client";
import type {
	LiveDraftToolCall,
	LiveRunState,
	LiveToolCall,
	MessagePart as TsukaimaPart,
	MessageSummary,
	RunRound,
	RunSegmentSummary,
	RunStep,
	RunToolCall,
} from "@tsukaima/contracts";
import { buildConversationTimeline } from "../conversation-timeline";

/**
 * Activity types this mapper emits. The UI phase owns their renderers; keeping the strings here
 * means the data model and the renderers cannot drift.
 */
export const TSUKAIMA_ACTIVITY = {
	answer: "tsukaima.answer",
	deliveryMode: "tsukaima.delivery-mode",
	deliveryStatus: "tsukaima.delivery-status",
	failure: "tsukaima.failure",
	media: "tsukaima.media",
	modelCall: "tsukaima.model-call",
	phase: "tsukaima.phase",
	replyDecision: "tsukaima.reply-decision",
	replyLurk: "tsukaima.reply-lurk",
	replyTo: "tsukaima.reply-to",
	round: "tsukaima.round",
	segmentStatus: "tsukaima.segment-status",
} as const;

export type TsukaimaActivityType = (typeof TSUKAIMA_ACTIVITY)[keyof typeof TSUKAIMA_ACTIVITY];

export interface RoundActivityContent {
	readonly roundIndex: number;
	readonly model?: { readonly modelId: string; readonly providerId: string };
	readonly durationMs?: number;
	readonly stopReason?: RunRound["stopReason"];
	/** Set on the round that is still streaming. */
	readonly active?: boolean;
}

export interface PhaseActivityContent {
	readonly phase?: LiveRunState["phase"];
	readonly status?: LiveRunState["status"];
	readonly model?: LiveRunState["model"];
	readonly attempt?: number;
	readonly retry?: LiveRunState["retry"];
	readonly segmentIndex?: number;
	readonly triggerKind?: LiveRunState["triggerKind"];
	readonly startedAtMs: number;
	readonly settled: boolean;
	readonly turns?: number;
	readonly failure?: string;
}

export interface SegmentStatusActivityContent {
	readonly segmentId: string;
	readonly runId: string;
	readonly segmentIndex: number;
	readonly status: RunSegmentSummary["status"];
	readonly triggerKind: RunSegmentSummary["triggerKind"];
	readonly durationMs?: number;
	readonly failureDetail?: string;
}

export interface TsukaimaMessageMetadata {
	readonly tsukaima: {
		readonly messageId: string;
		readonly seq: number;
		readonly runId: string | null;
		readonly segmentIndex: number | null;
		readonly kind: string;
		readonly senderKind: MessageSummary["senderKind"];
		readonly senderDisplayName: string;
		readonly senderExternalId: string | null;
		readonly direction: MessageSummary["direction"];
		readonly deliveryStatus: MessageSummary["deliveryStatus"];
		readonly deliveryMode: MessageSummary["deliveryMode"];
		readonly durableEntryId: string | null;
		readonly platformMessageId: string | null;
		readonly replyToMessageId: string | null;
		readonly triggerClassification: MessageSummary["triggerClassification"];
	};
}

function activityPart(activityType: TsukaimaActivityType, content: object): ActivityPart {
	return { activityType, content: { ...content }, type: "activity" };
}

function textPart(content: string): TextPart {
	return { content, type: "text" };
}

function thinkingPart(content: string): ThinkingPart {
	return { content, type: "thinking" };
}

function tryParseJson(text: string): unknown {
	if (text.trim().length === 0) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Hide text that already arrived as its own transcript bubble from the live preview.
 *
 * A mid-turn narration, an immediate sticker caption, or a flushed stream line is persisted and
 * rendered before the run settles; the same text still sits in `partialText`, so the preview
 * would show it twice. Only whole-line prefixes are removed, never an arbitrary substring.
 *
 * Mirrors the transcript renderer's copy so both views hide exactly the same prefix.
 */
export function stripDeliveredPreview(partial: string, delivered: readonly string[]): string {
	let remaining = partial;
	let changed = true;
	while (changed) {
		changed = false;
		const candidateText = remaining.trimStart();
		for (const text of delivered) {
			const candidate = text.trim();
			if (candidate.length === 0) continue;
			if (candidateText === candidate) {
				remaining = "";
				changed = true;
				break;
			}
			if (!candidateText.startsWith(candidate)) continue;
			const next = candidateText.charAt(candidate.length);
			if (next !== "" && !/\s/u.test(next)) continue;
			remaining = candidateText.slice(candidate.length).replace(/^\s+/u, "");
			changed = true;
			break;
		}
	}
	return remaining;
}

/**
 * Assistant bubbles that appeared while this run was working: narration, immediate stickers,
 * and flushed stream lines. Match by run/segment when the server gives those ids; the timestamp
 * fallback only covers a legacy run with no anchor at all.
 */
export function deliveredTextsFor(
	messages: readonly MessageSummary[],
	liveRun: LiveRunState | undefined,
): string[] {
	if (liveRun === undefined) return [];
	const texts: string[] = [];
	for (const message of messages) {
		if (message.senderKind !== "assistant") continue;
		if (liveRun.runId !== undefined && message.runId !== null) {
			if (message.runId !== liveRun.runId) continue;
			if (
				liveRun.segmentIndex !== undefined &&
				message.segmentIndex !== null &&
				message.segmentIndex !== liveRun.segmentIndex
			) {
				continue;
			}
		} else {
			const occurredAtMs = Date.parse(message.occurredAt);
			if (!Number.isFinite(occurredAtMs) || occurredAtMs < liveRun.startedAtMs) continue;
		}
		const text = message.contentText.trim();
		if (text.length > 0) texts.push(text);
	}
	return texts;
}

function toolCallIdOf(
	callId: string | undefined,
	base: string,
	roundIndex: number,
	index: number,
	toolName: string,
): string {
	return callId ?? `${base}:round-${roundIndex}:tool-${index}:${toolName}`;
}

function mapRunToolCall(
	tool: RunToolCall,
	base: string,
	roundIndex: number,
	index: number,
): MessagePart[] {
	const id = toolCallIdOf(tool.callId, base, roundIndex, index, tool.toolName);
	const state: ToolCallPart["state"] = tool.isError
		? "error"
		: tool.status === "done"
			? "complete"
			: "input-complete";
	const input = tryParseJson(tool.argumentsText);
	const call: ToolCallPart = {
		arguments: tool.argumentsText.length > 0 ? tool.argumentsText : "{}",
		id,
		name: tool.toolName,
		state,
		type: "tool-call",
		...(input === undefined ? {} : { input }),
		...(tool.output.length > 0 ? { output: tool.output } : {}),
	};
	const result: ToolResultPart = {
		content: tool.output,
		name: tool.toolName,
		state: tool.isError ? "error" : tool.status === "done" ? "complete" : "streaming",
		toolCallId: id,
		type: "tool-result",
		...(tool.isError && tool.output.length > 0 ? { error: tool.output } : {}),
	};
	return [call, result];
}

function mapLiveToolCall(tool: LiveToolCall): MessagePart[] {
	const id = tool.callId;
	const state: ToolCallPart["state"] = tool.isError
		? "error"
		: tool.status === "done"
			? "complete"
			: "input-complete";
	const input = tryParseJson(tool.argumentsText ?? "");
	const output = tool.output ?? "";
	const call: ToolCallPart = {
		arguments: tool.argumentsText !== undefined ? tool.argumentsText : "{}",
		id,
		name: tool.toolName,
		state,
		type: "tool-call",
		...(input === undefined ? {} : { input }),
		...(output.length > 0 ? { output } : {}),
	};
	const hasResult = output.length > 0 || tool.status === "done" || tool.isError === true;
	if (!hasResult) return [call];
	const result: ToolResultPart = {
		content: output,
		name: tool.toolName,
		state: tool.isError === true ? "error" : tool.status === "done" ? "complete" : "streaming",
		toolCallId: id,
		type: "tool-result",
		...(tool.isError === true && output.length > 0 ? { error: output } : {}),
	};
	return [call, result];
}

function mapDraftToolCall(tool: LiveDraftToolCall): ToolCallPart {
	const input = tryParseJson(tool.argumentsText ?? "");
	return {
		arguments: tool.argumentsText !== undefined ? tool.argumentsText : "",
		id: tool.callId,
		name: tool.toolName,
		state: "input-streaming",
		type: "tool-call",
		...(input === undefined ? {} : { input }),
	};
}

function roundActivityPart(round: RunRound, active: boolean): ActivityPart {
	return activityPart(TSUKAIMA_ACTIVITY.round, {
		...(round.durationMs === undefined ? {} : { durationMs: round.durationMs }),
		...(round.model === undefined ? {} : { model: round.model }),
		roundIndex: round.roundIndex,
		...(round.stopReason === undefined ? {} : { stopReason: round.stopReason }),
		...(active ? { active: true } : {}),
	} satisfies RoundActivityContent);
}

/** Convert one persisted round into native parts, in the order the model produced them. */
export function mapRoundParts(round: RunRound, base: string): MessagePart[] {
	const parts: MessagePart[] = [roundActivityPart(round, false)];
	if (round.thinking !== undefined && round.thinking.length > 0) {
		parts.push(thinkingPart(round.thinking));
	}
	round.toolCalls.forEach((tool, index) => {
		parts.push(...mapRunToolCall(tool, base, round.roundIndex, index));
	});
	if (round.intermediateText !== undefined && round.intermediateText.length > 0) {
		parts.push(textPart(round.intermediateText));
	}
	if (round.failure !== undefined) {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.failure, { detail: round.failure }));
	}
	return parts;
}

function mapTsukaimaPart(part: TsukaimaPart): MessagePart[] {
	if (part.type === "text") return [textPart(part.text)];
	return [activityPart(TSUKAIMA_ACTIVITY.media, { mediaKind: part.type, ...part })];
}

function messageRole(message: MessageSummary): UIMessage["role"] {
	return message.senderKind === "assistant" ? "assistant" : "user";
}

function messageMetadata(message: MessageSummary): TsukaimaMessageMetadata {
	return {
		tsukaima: {
			deliveryMode: message.deliveryMode,
			deliveryStatus: message.deliveryStatus,
			direction: message.direction,
			durableEntryId: message.durableEntryId,
			kind: message.kind,
			messageId: message.id,
			platformMessageId: message.platformMessageId,
			replyToMessageId: message.replyToMessageId,
			runId: message.runId,
			segmentIndex: message.segmentIndex,
			senderDisplayName: message.senderDisplayName,
			senderExternalId: message.senderExternalId,
			senderKind: message.senderKind,
			seq: message.seq,
			triggerClassification: message.triggerClassification,
		},
	};
}

/**
 * Convert one persisted transcript row to a canonical UI message. When the row owns a run
 * segment, the segment's rounds are laid out before the answer so the process reads top-down.
 */
export function mapMessageSummary(message: MessageSummary, segment?: RunSegmentSummary): UIMessage {
	const parts: MessagePart[] = [];
	if (segment !== undefined) {
		for (const round of segment.rounds) {
			parts.push(...mapRoundParts(round, segment.id));
		}
	}
	if (message.replyTo !== undefined) {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.replyTo, message.replyTo));
	}
	if (message.replyDecision !== undefined) {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.replyDecision, message.replyDecision));
	}
	if (message.deliveryMode !== null) {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.deliveryMode, { mode: message.deliveryMode }));
	}
	if (message.direction === "outbound" || message.senderKind === "system") {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.deliveryStatus, { status: message.deliveryStatus }));
	}
	if (message.kind === "reply-lurk") {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.replyLurk, { reason: message.contentText }));
	}
	// Mark where the assistant's own answer starts. Everything before it is process (rounds,
	// reasoning, tools); the renderer keeps the answer in its bubble and the process in a
	// collapsible turn-activity disclosure.
	if (messageRole(message) === "assistant") {
		parts.push(activityPart(TSUKAIMA_ACTIVITY.answer, {}));
	}
	for (const part of message.parts) parts.push(...mapTsukaimaPart(part));
	return {
		createdAt: new Date(message.occurredAt),
		id: message.id,
		metadata: messageMetadata(message),
		parts,
		role: messageRole(message),
	};
}

/** Convert a standalone persisted segment (no final answer row) to an assistant message. */
export function mapSegment(segment: RunSegmentSummary): UIMessage {
	const status: SegmentStatusActivityContent = {
		...(segment.durationMs === null ? {} : { durationMs: segment.durationMs }),
		...(segment.failureDetail === null ? {} : { failureDetail: segment.failureDetail }),
		runId: segment.runId,
		segmentId: segment.id,
		segmentIndex: segment.segmentIndex,
		status: segment.status,
		triggerKind: segment.triggerKind,
	};
	const parts: MessagePart[] = [activityPart(TSUKAIMA_ACTIVITY.segmentStatus, status)];
	for (const round of segment.rounds) parts.push(...mapRoundParts(round, segment.id));
	return {
		createdAt: new Date(segment.startedAt),
		id: `segment:${segment.id}`,
		metadata: {
			tsukaima: {
				runId: segment.runId,
				segmentId: segment.id,
				segmentIndex: segment.segmentIndex,
				seq: segment.seq,
				senderDisplayName: "",
				senderExternalId: null,
				senderKind: "assistant",
				status: segment.status,
				triggerKind: segment.triggerKind,
			},
		},
		parts,
		role: "assistant",
	};
}

/** Stable id of the assistant bubble a live run streams into. */
export function liveRunMessageId(run: LiveRunState): string {
	return `live:${run.segmentId ?? run.runId ?? run.startedAtMs}`;
}

function mapLegacyStep(step: RunStep, base: string, rawPartial: string): MessagePart[] {
	switch (step.kind) {
		case "model":
			return [
				activityPart(TSUKAIMA_ACTIVITY.modelCall, {
					attempt: step.attempt,
					call: step.call,
					...(step.endedAtMs === undefined ? {} : { endedAtMs: step.endedAtMs }),
					...(step.error === undefined ? {} : { error: step.error }),
					...(step.modelId === undefined ? {} : { modelId: step.modelId }),
					...(step.providerId === undefined ? {} : { providerId: step.providerId }),
					startedAtMs: step.startedAtMs,
					status: step.status,
				}),
			];
		case "thinking":
			return step.text.length > 0 ? [thinkingPart(step.text)] : [];
		case "tool": {
			const id = `${base}:tool-${step.toolName}`;
			const input = tryParseJson(step.argumentsText);
			const call: ToolCallPart = {
				arguments: step.argumentsText.length > 0 ? step.argumentsText : "{}",
				id,
				name: step.toolName,
				state: step.isError ? "error" : "complete",
				type: "tool-call",
				...(input === undefined ? {} : { input }),
				...(step.output.length > 0 ? { output: step.output } : {}),
			};
			const result: ToolResultPart = {
				content: step.output,
				name: step.toolName,
				state: step.isError ? "error" : "complete",
				toolCallId: id,
				type: "tool-result",
				...(step.isError && step.output.length > 0 ? { error: step.output } : {}),
			};
			return [call, result];
		}
		case "text":
			return step.text === rawPartial || step.text.length === 0 ? [] : [textPart(step.text)];
		case "failure":
			return [activityPart(TSUKAIMA_ACTIVITY.failure, { detail: step.detail })];
	}
}

/**
 * Convert the in-flight run into one assistant message.
 *
 * The phase activity comes first so it labels the bubble; the stripped partial answer stays last
 * so the TanStack stream processor can keep replacing the same text part as more text arrives.
 */
export function mapLiveRun(run: LiveRunState, deliveredTexts: readonly string[] = []): UIMessage {
	const base = run.segmentId ?? run.runId ?? `live:${run.startedAtMs}`;
	const rawPartial = run.partialText ?? "";
	const partial = stripDeliveredPreview(rawPartial, deliveredTexts);
	const phase: PhaseActivityContent = {
		...(run.attempt === undefined ? {} : { attempt: run.attempt }),
		...(run.failure === undefined ? {} : { failure: run.failure }),
		...(run.model === undefined ? {} : { model: run.model }),
		...(run.phase === undefined ? {} : { phase: run.phase }),
		...(run.retry === undefined ? {} : { retry: run.retry }),
		...(run.segmentIndex === undefined ? {} : { segmentIndex: run.segmentIndex }),
		settled: run.settled,
		startedAtMs: run.startedAtMs,
		...(run.status === undefined ? {} : { status: run.status }),
		...(run.triggerKind === undefined ? {} : { triggerKind: run.triggerKind }),
		...(run.turns === undefined ? {} : { turns: run.turns }),
	};
	const parts: MessagePart[] = [activityPart(TSUKAIMA_ACTIVITY.phase, phase)];
	const rounds = run.rounds;
	if (rounds !== undefined) {
		for (const round of rounds) parts.push(...mapRoundParts(round, base));
		const activeRoundIndex = rounds.reduce((max, round) => Math.max(max, round.roundIndex + 1), 0);
		const hasActiveBody =
			(run.partialThinking ?? "").length > 0 ||
			partial.length > 0 ||
			run.tools.length > 0 ||
			(run.draftTools?.length ?? 0) > 0;
		if (hasActiveBody || run.model !== undefined) {
			parts.push(
				activityPart(TSUKAIMA_ACTIVITY.round, {
					active: true,
					...(run.model === undefined ? {} : { model: run.model }),
					roundIndex: activeRoundIndex,
				} satisfies RoundActivityContent),
			);
		}
	} else {
		for (const step of run.steps ?? []) {
			parts.push(...mapLegacyStep(step, base, rawPartial));
		}
	}
	const thinking = run.partialThinking ?? "";
	if (thinking.length > 0) parts.push(thinkingPart(thinking));
	for (const draft of run.draftTools ?? []) parts.push(mapDraftToolCall(draft));
	for (const tool of run.tools) parts.push(...mapLiveToolCall(tool));
	if (partial.length > 0) parts.push(activityPart(TSUKAIMA_ACTIVITY.answer, {}));
	if (partial.length > 0) parts.push(textPart(partial));
	return {
		createdAt: new Date(run.startedAtMs),
		id: liveRunMessageId(run),
		metadata: {
			tsukaima: {
				...(run.runId === undefined ? {} : { runId: run.runId }),
				...(run.segmentId === undefined ? {} : { segmentId: run.segmentId }),
				...(run.segmentIndex === undefined ? {} : { segmentIndex: run.segmentIndex }),
				...(run.status === undefined ? {} : { status: run.status }),
				...(run.triggerKind === undefined ? {} : { triggerKind: run.triggerKind }),
				senderDisplayName: "",
				senderExternalId: null,
				senderKind: "assistant",
			},
		},
		parts,
		role: "assistant",
	};
}

/**
 * Build the canonical ordered transcript. Ordering, segment attachment, and live overlay all
 * come from `buildConversationTimeline`, so a steer message stays strictly between the frozen
 * segment and its continuation.
 */
export function mapTimeline(input: {
	readonly messages: readonly MessageSummary[];
	readonly runSegments: readonly RunSegmentSummary[];
	readonly liveRun?: LiveRunState | undefined;
	readonly deliveredTexts?: readonly string[] | undefined;
}): UIMessage[] {
	const delivered = input.deliveredTexts ?? deliveredTextsFor(input.messages, input.liveRun);
	const timeline = buildConversationTimeline({
		liveRun: input.liveRun,
		messages: input.messages,
		runSegments: input.runSegments,
	});
	return timeline.map((item) => {
		switch (item.kind) {
			case "message":
				return mapMessageSummary(item.message, item.segment);
			case "segment":
				return item.liveRun === undefined
					? mapSegment(item.segment)
					: mapLiveRun(item.liveRun, delivered);
			case "live-run":
				return mapLiveRun(item.run, delivered);
		}
	});
}
