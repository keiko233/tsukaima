import type {
	ActivityPart,
	MessagePart,
	TextPart,
	ThinkingPart,
	ToolCallPart,
	ToolResultPart,
	UIMessage,
} from "@tanstack/ai/client";
import type { ViewPart } from "@tanstack/ai-harness/view";
import type {
	LiveRunModel,
	LiveRunPhase,
	LiveRunRetry,
	MessagePart as TsukaimaPart,
	MessageSummary,
	RunRound,
	RunSegmentStatus,
	RunSegmentSummary,
	RunToolCall,
} from "@tsukaima/contracts";
import { buildConversationTimeline } from "../conversation-timeline";
import type { HarnessLiveTurn } from "../use-harness-session";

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
	segmentRef: "tsukaima.segment-ref",
	segmentStatus: "tsukaima.segment-status",
	subagent: "tsukaima.subagent",
} as const;

export type TsukaimaActivityType = (typeof TSUKAIMA_ACTIVITY)[keyof typeof TSUKAIMA_ACTIVITY];

export interface RoundActivityContent {
	readonly roundIndex: number;
	readonly model?: LiveRunModel;
	readonly durationMs?: number;
	readonly stopReason?: RunRound["stopReason"];
	/** Set on the round that is still streaming. */
	readonly active?: boolean;
}

export interface PhaseActivityContent {
	readonly phase?: LiveRunPhase;
	readonly status?: RunSegmentStatus;
	readonly model?: LiveRunModel;
	readonly attempt?: number;
	readonly retry?: LiveRunRetry;
	readonly segmentIndex?: number;
	readonly triggerKind?: RunSegmentSummary["triggerKind"];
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
	readonly deliveredTexts?: readonly string[];
	readonly roundCount?: number;
	readonly roundsLoaded?: boolean;
	readonly stepCount?: number;
}

/** A child agent rendered inside the assistant turn. */
export interface SubagentActivityContent {
	readonly id: string;
	readonly name: string;
	readonly status: "running" | "done" | "failed";
	readonly error?: string;
	readonly result?: unknown;
	readonly parts: readonly ViewPart[];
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

function formatJson(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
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
 * Assistant bubbles that appeared while this turn was working: narration, immediate stickers,
 * and flushed stream lines. The Harness turn has no run/segment ids on the WebUI side, so the
 * turn start time is the only anchor.
 */
export function deliveredTextsFor(
	messages: readonly MessageSummary[],
	liveTurn: HarnessLiveTurn | undefined,
): string[] {
	if (liveTurn === undefined) return [];
	const texts: string[] = [];
	for (const message of messages) {
		if (message.senderKind !== "assistant") continue;
		const occurredAtMs = Date.parse(message.occurredAt);
		if (!Number.isFinite(occurredAtMs) || occurredAtMs < liveTurn.startedAtMs) continue;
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
export function mapMessageSummary(
	message: MessageSummary,
	segment?: RunSegmentSummary,
	deliveredTexts?: readonly string[],
): UIMessage {
	const parts: MessagePart[] = [];
	if (segment !== undefined) {
		if (segment.rounds.length > 0) {
			for (const round of segment.rounds) {
				parts.push(...mapRoundParts(round, segment.id));
			}
		} else if (segment.roundsLoaded === false && (segment.roundCount ?? 0) > 0) {
			parts.push(
				activityPart(TSUKAIMA_ACTIVITY.segmentRef, {
					...(deliveredTexts !== undefined && deliveredTexts.length > 0 ? { deliveredTexts } : {}),
					...(segment.durationMs === null ? {} : { durationMs: segment.durationMs }),
					...(segment.failureDetail === null ? {} : { failureDetail: segment.failureDetail }),
					roundCount: segment.roundCount ?? 0,
					roundsLoaded: false,
					runId: segment.runId,
					segmentId: segment.id,
					segmentIndex: segment.segmentIndex,
					status: segment.status,
					...(segment.stepCount === undefined ? {} : { stepCount: segment.stepCount }),
					triggerKind: segment.triggerKind,
				} satisfies SegmentStatusActivityContent),
			);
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
export function mapSegment(
	segment: RunSegmentSummary,
	deliveredTexts?: readonly string[],
): UIMessage {
	const status: SegmentStatusActivityContent = {
		...(deliveredTexts !== undefined && deliveredTexts.length > 0 ? { deliveredTexts } : {}),
		...(segment.durationMs === null ? {} : { durationMs: segment.durationMs }),
		...(segment.failureDetail === null ? {} : { failureDetail: segment.failureDetail }),
		...(segment.roundCount === undefined ? {} : { roundCount: segment.roundCount }),
		...(segment.roundsLoaded === undefined ? {} : { roundsLoaded: segment.roundsLoaded }),
		runId: segment.runId,
		segmentId: segment.id,
		segmentIndex: segment.segmentIndex,
		status: segment.status,
		...(segment.stepCount === undefined ? {} : { stepCount: segment.stepCount }),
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

function activeToolPart(
	parts: readonly ViewPart[],
): Extract<ViewPart, { type: "tool-call" }> | undefined {
	for (let index = parts.length - 1; index >= 0; index -= 1) {
		const part = parts[index];
		if (
			part !== undefined &&
			part.type === "tool-call" &&
			(part.status === "running" || part.status === "needs-approval")
		) {
			return part;
		}
	}
	return undefined;
}

/** Coarse phase of the live turn, mirroring the status line the Coding Agent UI shows. */
export function harnessTurnPhase(turn: HarnessLiveTurn): LiveRunPhase {
	const tool = activeToolPart(turn.parts);
	if (tool !== undefined) return tool.args === undefined ? "tool_calls" : "tools";
	const last = turn.parts.at(-1);
	if (last?.type === "text" && last.text.trim().length > 0) return "writing";
	if (last?.type === "reasoning" && last.text.trim().length > 0) return "thinking";
	return "queued";
}

function toolCallPartOf(part: Extract<ViewPart, { type: "tool-call" }>): MessagePart[] {
	const argsText = part.argsText.trim().length > 0 ? part.argsText : formatJson(part.args);
	const state: ToolCallPart["state"] =
		part.status === "failed"
			? "error"
			: part.status === "done"
				? "complete"
				: part.status === "needs-approval"
					? "approval-requested"
					: part.args === undefined
						? "input-streaming"
						: "input-complete";
	const result = formatJson(part.result);
	const call: ToolCallPart = {
		arguments: argsText.length > 0 ? argsText : "{}",
		id: part.id,
		name: part.name,
		state,
		type: "tool-call",
		...(part.args === undefined ? {} : { input: part.args }),
		...(result.length > 0 ? { output: result } : {}),
	};
	const toolResult: ToolResultPart = {
		content: result,
		name: part.name,
		state: part.status === "failed" ? "error" : part.status === "done" ? "complete" : "streaming",
		toolCallId: part.id,
		type: "tool-result",
		...(part.status === "failed" && result.length > 0 ? { error: result } : {}),
	};
	return [call, toolResult];
}

/**
 * Media parts carry a `load()` closure, so they can never be serialized into activity content.
 * Drop them recursively from a child agent's parts.
 */
function serializableParts(parts: readonly ViewPart[]): ViewPart[] {
	const kept: ViewPart[] = [];
	for (const part of parts) {
		if (part.type === "media") continue;
		if (part.type === "agent") {
			kept.push({ ...part, parts: serializableParts(part.parts) });
			continue;
		}
		kept.push(part);
	}
	return kept;
}

/**
 * Convert the in-flight Harness turn into one assistant message.
 *
 * The phase activity comes first so it labels the bubble; the stripped partial answer stays last
 * so the TanStack stream processor can keep replacing the same text part as more text arrives.
 */
export function mapHarnessLiveTurn(
	turn: HarnessLiveTurn,
	deliveredTexts: readonly string[] = [],
): UIMessage {
	const working =
		(turn.status === "running" || turn.status === "requires_action") && turn.error === undefined;
	const phase: PhaseActivityContent = {
		...(turn.error === undefined ? {} : { failure: turn.error }),
		phase: harnessTurnPhase(turn),
		settled: !working,
		startedAtMs: turn.startedAtMs,
		status: working ? "running" : turn.error === undefined ? "completed" : "failed",
	};
	const parts: MessagePart[] = [activityPart(TSUKAIMA_ACTIVITY.phase, phase)];
	const trailing = turn.parts.at(-1);
	const body = trailing?.type === "text" ? turn.parts.slice(0, -1) : turn.parts;
	const processParts: MessagePart[] = [];
	let roundIndex = -1;
	let sawTool = false;
	let lastRoundActivityOffset = -1;
	const openRound = () => {
		roundIndex += 1;
		sawTool = false;
		lastRoundActivityOffset = processParts.length;
		processParts.push(
			activityPart(TSUKAIMA_ACTIVITY.round, {
				roundIndex,
			} satisfies RoundActivityContent),
		);
	};
	for (const part of body) {
		switch (part.type) {
			case "reasoning":
				if (part.text.trim().length > 0) {
					if (roundIndex < 0 || sawTool) openRound();
					processParts.push(thinkingPart(part.text));
				}
				break;
			case "tool-call":
				if (roundIndex < 0) openRound();
				sawTool = true;
				processParts.push(...toolCallPartOf(part));
				break;
			case "text":
				if (part.text.trim().length > 0) {
					if (roundIndex < 0 || sawTool) openRound();
					processParts.push(textPart(part.text));
				}
				break;
			case "agent":
				processParts.push(
					activityPart(TSUKAIMA_ACTIVITY.subagent, {
						...(part.error === undefined ? {} : { error: part.error }),
						id: part.id,
						name: part.name,
						parts: serializableParts(part.parts),
						...(part.result === undefined ? {} : { result: part.result }),
						status: part.status,
					} satisfies SubagentActivityContent),
				);
				break;
			case "media":
				break;
		}
	}
	if (working && trailing?.type !== "text" && lastRoundActivityOffset >= 0) {
		processParts[lastRoundActivityOffset] = activityPart(TSUKAIMA_ACTIVITY.round, {
			active: true,
			roundIndex,
		} satisfies RoundActivityContent);
	}
	parts.push(...processParts);
	if (trailing?.type === "text") {
		const answer = stripDeliveredPreview(trailing.text, deliveredTexts);
		if (answer.length > 0) {
			parts.push(activityPart(TSUKAIMA_ACTIVITY.answer, {}));
			parts.push(textPart(answer));
		}
	}
	return {
		createdAt: new Date(turn.startedAtMs),
		id: `live:${turn.threadId}`,
		metadata: {
			tsukaima: {
				senderDisplayName: "",
				senderExternalId: null,
				senderKind: "assistant",
			},
		},
		parts,
		role: "assistant",
	};
}

function segmentGroupKey(
	runId: string | null,
	segmentIndex: number | null,
	singleSegmentRuns: ReadonlySet<string>,
): string | null {
	if (runId === null) return null;
	if (segmentIndex !== null) return `${runId}::${segmentIndex}`;
	if (singleSegmentRuns.has(runId)) return `${runId}::0`;
	return null;
}

/**
 * Build the canonical ordered transcript. Ordering, segment attachment, and live overlay all
 * come from `buildConversationTimeline`, so a steer message stays strictly between the frozen
 * segment and its continuation. For a multi-message reply belonging to one run segment, the
 * ledger is hoisted onto the first assistant message of that reply (P-CH-11).
 */
export function mapTimeline(input: {
	readonly messages: readonly MessageSummary[];
	readonly runSegments: readonly RunSegmentSummary[];
	readonly liveTurn?: HarnessLiveTurn | undefined;
	readonly deliveredTexts?: readonly string[] | undefined;
}): UIMessage[] {
	const delivered = input.deliveredTexts ?? deliveredTextsFor(input.messages, input.liveTurn);
	const timeline = buildConversationTimeline({
		liveTurn: input.liveTurn,
		messages: input.messages,
		runSegments: input.runSegments,
	});
	const deliveredByRun = new Map<string, string[]>();
	for (const message of input.messages) {
		if (message.direction !== "outbound" || message.runId === null) continue;
		const trimmed = message.contentText.trim();
		if (trimmed.length === 0) continue;
		const list = deliveredByRun.get(message.runId) ?? [];
		list.push(trimmed);
		deliveredByRun.set(message.runId, list);
	}

	const segmentCountByRun = new Map<string, number>();
	for (const segment of input.runSegments) {
		segmentCountByRun.set(segment.runId, (segmentCountByRun.get(segment.runId) ?? 0) + 1);
	}
	const singleSegmentRuns = new Set<string>();
	for (const [runId, count] of segmentCountByRun) {
		if (count === 1) singleSegmentRuns.add(runId);
	}

	// Map each (runId, segmentIndex) to the first assistant message index in the timeline.
	const firstAssistantIndexByGroup = new Map<string, number>();
	timeline.forEach((item, index) => {
		if (item.kind !== "message" || item.message.senderKind !== "assistant") return;
		const key = segmentGroupKey(item.message.runId, item.message.segmentIndex, singleSegmentRuns);
		if (key !== null && !firstAssistantIndexByGroup.has(key)) {
			firstAssistantIndexByGroup.set(key, index);
		}
	});

	// Hoist attached segments (and standalone completed segments) onto the first assistant bubble.
	const hoistedByIndex = new Map<number, RunSegmentSummary>();
	const suppressedIndices = new Set<number>();
	timeline.forEach((item, index) => {
		if (item.kind === "message" && item.segment !== undefined) {
			const key = segmentGroupKey(item.segment.runId, item.segment.segmentIndex, singleSegmentRuns);
			const targetIndex = key === null ? undefined : firstAssistantIndexByGroup.get(key);
			if (targetIndex !== undefined && targetIndex < index && !hoistedByIndex.has(targetIndex)) {
				hoistedByIndex.set(targetIndex, item.segment);
				suppressedIndices.add(index);
			}
			return;
		}
		if (
			item.kind === "segment" &&
			item.liveTurn === undefined &&
			item.segment.status === "completed"
		) {
			const key = segmentGroupKey(item.segment.runId, item.segment.segmentIndex, singleSegmentRuns);
			const targetIndex = key === null ? undefined : firstAssistantIndexByGroup.get(key);
			if (targetIndex !== undefined && !hoistedByIndex.has(targetIndex)) {
				hoistedByIndex.set(targetIndex, item.segment);
				suppressedIndices.add(index);
			}
		}
	});

	const mapped: UIMessage[] = [];
	timeline.forEach((item, index) => {
		switch (item.kind) {
			case "message": {
				const segment =
					hoistedByIndex.get(index) ?? (suppressedIndices.has(index) ? undefined : item.segment);
				const runDelivered = segment !== undefined ? deliveredByRun.get(segment.runId) : undefined;
				mapped.push(mapMessageSummary(item.message, segment, runDelivered));
				break;
			}
			case "segment":
				if (suppressedIndices.has(index)) break;
				mapped.push(
					item.liveTurn === undefined
						? mapSegment(item.segment, deliveredByRun.get(item.segment.runId))
						: mapHarnessLiveTurn(item.liveTurn, delivered),
				);
				break;
			case "live-run":
				mapped.push(mapHarnessLiveTurn(item.turn, delivered));
				break;
		}
	});
	return mapped;
}
