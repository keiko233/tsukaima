import type {
	ActivityPart,
	MessagePart,
	ToolCallPart,
	ToolResultPart,
	UIMessage,
} from "@tanstack/ai/client";
import type {
	InboundReplyDecision,
	MessageDeliveryMode,
	MessageReplyPreview,
	MessageSummary,
} from "@tsukaima/contracts";
import type { ProcessRound, ProcessTool, ProcessToolStatus } from "@/lib/process-rounds";
import {
	TSUKAIMA_ACTIVITY,
	type PhaseActivityContent,
	type RoundActivityContent,
	type SegmentStatusActivityContent,
	type SubagentActivityContent,
	type TsukaimaMessageMetadata,
} from "@/lib/tanstack-ai/tsukaima-messages";

type DeliveryStatus = MessageSummary["deliveryStatus"];

export interface TsukaimaMeta {
	readonly deliveryMode: MessageDeliveryMode | null;
	readonly deliveryStatus: DeliveryStatus;
	readonly direction: MessageSummary["direction"];
	readonly kind: string;
	readonly messageId: string;
	readonly replyToMessageId: string | null;
	readonly runId: string | null;
	readonly segmentIndex: number | null;
	readonly senderDisplayName: string;
	readonly senderExternalId: string | null;
	readonly senderKind: MessageSummary["senderKind"];
	readonly triggerClassification: MessageSummary["triggerClassification"];
}

export interface MediaContent {
	readonly fileName?: string;
	readonly height?: number;
	readonly mediaId?: string;
	readonly mediaKind: string;
	readonly mediaUnavailableReason?: string;
	readonly nativeType?: string;
	readonly previewText?: string;
	readonly summary?: string;
	readonly transcript?: string;
	readonly width?: number;
}

export interface ParsedAssistant {
	answerMedia: MediaContent[];
	answerText: string;
	deliveryStatus?: DeliveryStatus;
	phase?: PhaseActivityContent;
	process: ProcessRound[];
	replyDecision?: InboundReplyDecision;
	replyLurk?: string;
	replyTo?: MessageReplyPreview;
	segment?: SegmentStatusActivityContent;
	segmentRef?: SegmentStatusActivityContent;
	subagents: SubagentActivityContent[];
}

export interface DisplayRow {
	key: string;
	message: UIMessage;
	phase?: PhaseActivityContent | undefined;
	active: boolean;
}

export function tsukaimaMeta(message: UIMessage): TsukaimaMeta | undefined {
	const metadata = message.metadata as TsukaimaMessageMetadata | undefined;
	return metadata?.tsukaima as TsukaimaMeta | undefined;
}

function activityContent<T>(part: ActivityPart): T {
	return (part.content ?? {}) as T;
}

function isActivity(part: MessagePart, activityType: string): part is ActivityPart {
	return part.type === "activity" && part.activityType === activityType;
}

function mediaOf(part: ActivityPart): MediaContent {
	const content = activityContent<Record<string, unknown> & { mediaKind?: string }>(part);
	return { ...content, mediaKind: content.mediaKind ?? "file" };
}

export function sameSender(left: UIMessage, right: UIMessage): boolean {
	const a = tsukaimaMeta(left);
	const b = tsukaimaMeta(right);
	if (a === undefined || b === undefined) return false;
	return (
		a.senderKind === b.senderKind &&
		a.senderExternalId === b.senderExternalId &&
		a.senderDisplayName === b.senderDisplayName
	);
}

/** True when this activity message is the standalone phase row the connection republishes. */
export function isPhaseActivityMessage(message: UIMessage, sessionId: string): boolean {
	if (message.id === `activity:${sessionId}:phase`) return true;
	return (
		message.parts.length === 1 &&
		message.parts[0]?.type === "activity" &&
		message.parts[0].activityType === TSUKAIMA_ACTIVITY.phase
	);
}

export function phaseOfMessage(message: UIMessage): PhaseActivityContent | undefined {
	for (const part of message.parts) {
		if (isActivity(part, TSUKAIMA_ACTIVITY.phase)) {
			return activityContent<PhaseActivityContent>(part);
		}
	}
	return undefined;
}

export function isLiveAssistantMessage(message: UIMessage): boolean {
	return message.role === "assistant" && message.id.startsWith("live:");
}

/**
 * Fold the standalone phase row into the live assistant bubble.
 */
export function buildDisplayRows(
	messages: ReadonlyArray<UIMessage>,
	sessionId: string,
	sessionGenerating: boolean,
	isLoading: boolean,
): { rows: DisplayRow[]; phase: PhaseActivityContent | undefined } {
	const phaseMessage = messages.find((message) => isPhaseActivityMessage(message, sessionId));
	const phase = phaseMessage === undefined ? undefined : phaseOfMessage(phaseMessage);
	const visible = messages.filter((message) => message !== phaseMessage);
	const active = sessionGenerating || isLoading;
	let activeAssistantId: string | undefined;
	if (active) {
		for (let index = visible.length - 1; index >= 0; index -= 1) {
			const message = visible[index];
			if (message !== undefined && isLiveAssistantMessage(message)) {
				activeAssistantId = message.id;
				break;
			}
		}
	}
	const rows: DisplayRow[] = visible.map((message) => ({
		active: active && message.id === activeAssistantId,
		key: `message:${message.id}`,
		message,
	}));
	return { phase, rows };
}

function toolOutputOf(result: ToolResultPart | undefined): string {
	if (result === undefined) return "";
	if (typeof result.content === "string") return result.content;
	return result.content.map((part) => (part.type === "text" ? part.content : "")).join("");
}

function resultStateOf(state: ToolResultPart["state"]): ProcessToolStatus {
	return state === "streaming" ? "running" : state;
}

/** Split one assistant `UIMessage` into process rounds, the answer, and its sidecar metadata. */
export function parseAssistant(message: UIMessage): ParsedAssistant {
	const parsed: ParsedAssistant = {
		answerMedia: [],
		answerText: "",
		process: [],
		subagents: [],
	};
	const tools = new Map<string, ProcessTool>();
	const calls = new Map<string, ToolCallPart>();
	let current: ProcessRound | undefined;
	let answerStarted = false;
	const hasExplicitAnswerMarker = message.parts.some((part) =>
		isActivity(part, TSUKAIMA_ACTIVITY.answer),
	);
	const hasSegmentStatus = message.parts.some((part) =>
		isActivity(part, TSUKAIMA_ACTIVITY.segmentStatus),
	);
	let lastProcessPartIndex = -1;
	if (!hasExplicitAnswerMarker && !hasSegmentStatus) {
		for (let index = message.parts.length - 1; index >= 0; index -= 1) {
			const part = message.parts[index];
			if (
				part !== undefined &&
				(part.type === "thinking" ||
					part.type === "tool-call" ||
					part.type === "tool-result" ||
					isActivity(part, TSUKAIMA_ACTIVITY.round) ||
					isActivity(part, TSUKAIMA_ACTIVITY.failure))
			) {
				lastProcessPartIndex = index;
				break;
			}
		}
	}
	const loose = (): ProcessRound => {
		if (current === undefined) {
			current = { active: false, roundIndex: 0, texts: [], thinking: "", tools: [] };
			parsed.process.push(current);
		}
		return current;
	};
	const answerTexts: string[] = [];
	for (const [partIndex, part] of message.parts.entries()) {
		if (part.type === "activity") {
			switch (part.activityType) {
				case TSUKAIMA_ACTIVITY.answer:
					answerStarted = true;
					continue;
				case TSUKAIMA_ACTIVITY.phase:
					parsed.phase = activityContent<PhaseActivityContent>(part);
					continue;
				case TSUKAIMA_ACTIVITY.round: {
					const content = activityContent<RoundActivityContent>(part);
					current = {
						active: content.active === true,
						...(content.durationMs === undefined ? {} : { durationMs: content.durationMs }),
						...(content.model === undefined ? {} : { model: content.model }),
						roundIndex: content.roundIndex,
						...(content.stopReason === undefined ? {} : { stopReason: content.stopReason }),
						texts: [],
						thinking: "",
						tools: [],
					};
					parsed.process.push(current);
					continue;
				}
				case TSUKAIMA_ACTIVITY.failure: {
					const content = activityContent<{ detail?: string }>(part);
					if (content.detail !== undefined) loose().failure = content.detail;
					continue;
				}
				case TSUKAIMA_ACTIVITY.segmentRef:
					parsed.segmentRef = activityContent<SegmentStatusActivityContent>(part);
					continue;
				case TSUKAIMA_ACTIVITY.segmentStatus:
					parsed.segment = activityContent<SegmentStatusActivityContent>(part);
					continue;
				case TSUKAIMA_ACTIVITY.deliveryStatus: {
					const content = activityContent<{ status?: DeliveryStatus }>(part);
					if (content.status !== undefined) parsed.deliveryStatus = content.status;
					continue;
				}
				case TSUKAIMA_ACTIVITY.replyTo:
					parsed.replyTo = activityContent<MessageReplyPreview>(part);
					continue;
				case TSUKAIMA_ACTIVITY.replyDecision:
					parsed.replyDecision = activityContent<InboundReplyDecision>(part);
					continue;
				case TSUKAIMA_ACTIVITY.replyLurk: {
					const content = activityContent<{ reason?: string }>(part);
					parsed.replyLurk = content.reason ?? "";
					continue;
				}
				case TSUKAIMA_ACTIVITY.media:
					parsed.answerMedia.push(mediaOf(part));
					continue;
				case TSUKAIMA_ACTIVITY.subagent:
					parsed.subagents.push(activityContent<SubagentActivityContent>(part));
					continue;
				default:
					continue;
			}
		}
		if (part.type === "text") {
			const isTrailingLiveAnswer =
				!hasExplicitAnswerMarker && !hasSegmentStatus && partIndex > lastProcessPartIndex;
			if (answerStarted || isTrailingLiveAnswer) answerTexts.push(part.content);
			else if (part.content.trim().length > 0) loose().texts.push(part.content);
			continue;
		}
		if (part.type === "thinking") {
			const round = loose();
			round.thinking =
				round.thinking.length === 0 ? part.content : `${round.thinking}\n\n${part.content}`;
			continue;
		}
		if (part.type === "tool-call") {
			const round = loose();
			const tool: ProcessTool = {
				argumentsText: part.arguments,
				id: part.id,
				isError: part.state === "error",
				name: part.name,
				output: typeof part.output === "string" ? part.output : "",
				state: part.state,
			};
			round.tools.push(tool);
			tools.set(part.id, tool);
			calls.set(part.id, part);
			continue;
		}
		if (part.type === "tool-result") {
			const tool = tools.get(part.toolCallId);
			const output = toolOutputOf(part);
			if (tool === undefined) {
				loose().tools.push({
					argumentsText: "",
					id: part.toolCallId,
					isError: part.state === "error",
					name: part.name ?? "tool",
					output,
					state: resultStateOf(part.state),
				});
				continue;
			}
			tool.output = output;
			tool.isError = part.state === "error";
			if (calls.get(part.toolCallId) === undefined) tool.state = resultStateOf(part.state);
		}
	}
	parsed.answerText = answerTexts.join("");
	return parsed;
}
