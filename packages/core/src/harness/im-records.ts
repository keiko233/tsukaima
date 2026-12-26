import type { ModelMessage } from "@tanstack/ai";
import type { ProjectOptions, ReduceOptions } from "@tanstack/ai-harness";
import type { LogRecord } from "@tanstack/ai-persistence";
import type { TurnContextInput, TurnTrigger } from "../context.ts";

export const IM_ENVELOPE_RECORD_TYPE = "tsukaima.im.envelope";
export const IM_TURN_RECORD_TYPE = "tsukaima.im.turn";
export const IM_RUNTIME_UPDATE_RECORD_TYPE = "tsukaima.im.runtime_update";

export interface ImEnvelopeRecord extends LogRecord {
	readonly type: typeof IM_ENVELOPE_RECORD_TYPE;
	readonly message: ModelMessage;
}

export interface ImTurnControl {
	readonly activityId: string;
	readonly conversationId: string;
	readonly inputId: string;
	readonly inputs: readonly TurnContextInput[];
	readonly kind: "background" | "chat";
	readonly runningRequest: string;
	readonly triggers: readonly TurnTrigger[];
}

export interface ImTurnRecord extends LogRecord {
	readonly type: typeof IM_TURN_RECORD_TYPE;
	readonly turn: ImTurnControl;
}

export interface ImRuntimeUpdateRecord extends LogRecord {
	readonly type: typeof IM_RUNTIME_UPDATE_RECORD_TYPE;
	readonly message: ModelMessage;
}

export interface ImLogState {
	readonly messages: readonly ModelMessage[];
	readonly turns: readonly ImTurnControl[];
}

const initialImLogState: ImLogState = { messages: [], turns: [] };

function isDuplicateMessage(messages: readonly ModelMessage[], message: ModelMessage): boolean {
	return message.id !== undefined && messages.some((existing) => existing.id === message.id);
}

/**
 * `imLogState.messages` is read exclusively for `id` deduplication and `metadata.tsukaima`
 * lookup (`conversationMessageCount`, `envelopeId` matching). Clearing `content` avoids storing a
 * duplicate copy of full message text and inline base64 media in `reduced.messages` alongside
 * `session.messages` / `session.transcript`.
 */
function compactLogStateMessage(message: ModelMessage): ModelMessage {
	return {
		content: "",
		...(message.id === undefined ? {} : { id: message.id }),
		...(message.metadata === undefined ? {} : { metadata: message.metadata }),
		role: message.role,
	};
}

function activityId(message: ModelMessage): string | undefined {
	const metadata = message.metadata?.tsukaima;
	if (typeof metadata !== "object" || metadata === null || !("activityId" in metadata)) {
		return undefined;
	}
	const value = (metadata as { readonly activityId?: unknown }).activityId;
	return typeof value === "string" ? value : undefined;
}

function mergeContent(
	left: ModelMessage["content"],
	right: ModelMessage["content"],
): ModelMessage["content"] {
	if (typeof left === "string" && typeof right === "string") return `${left}\n${right}`;
	const leftParts =
		typeof left === "string" ? [{ content: left, type: "text" as const }] : (left ?? []);
	const rightParts =
		typeof right === "string" ? [{ content: right, type: "text" as const }] : (right ?? []);
	return [...leftParts, ...rightParts];
}

export const imLogState: ReduceOptions<ImLogState> = {
	initial: initialImLogState,
	record: ({ state, record }) => {
		if (isImEnvelopeRecord(record) && !isDuplicateMessage(state.messages, record.message)) {
			return {
				...state,
				messages: [...state.messages, compactLogStateMessage(record.message)],
			};
		}
		if (isImTurnRecord(record)) {
			return {
				...state,
				turns: [...state.turns.filter((turn) => turn.inputId !== record.turn.inputId), record.turn],
			};
		}
		return state;
	},
	version: "2",
};

export const imModelProjection: ProjectOptions = {
	record: ({ messages, record }) => {
		if (isImRuntimeUpdateRecord(record)) {
			return isDuplicateMessage(messages, record.message)
				? undefined
				: [...messages, record.message];
		}
		if (!isImEnvelopeRecord(record) || isDuplicateMessage(messages, record.message)) {
			return undefined;
		}
		const previous = messages.at(-1);
		const currentActivityId = activityId(record.message);
		if (
			previous?.role === "user" &&
			currentActivityId !== undefined &&
			activityId(previous) === currentActivityId
		) {
			return [
				...messages.slice(0, -1),
				{
					...previous,
					content: mergeContent(previous.content, record.message.content),
				},
			];
		}
		return [...messages, record.message];
	},
	version: "2",
};

export function imEnvelopeRecord(message: ModelMessage): ImEnvelopeRecord {
	return { message, type: IM_ENVELOPE_RECORD_TYPE };
}

export function imTurnRecord(turn: ImTurnControl): ImTurnRecord {
	return { turn, type: IM_TURN_RECORD_TYPE };
}

export function isImEnvelopeRecord(record: LogRecord): record is ImEnvelopeRecord {
	return record.type === IM_ENVELOPE_RECORD_TYPE;
}

export function isImTurnRecord(record: LogRecord): record is ImTurnRecord {
	return record.type === IM_TURN_RECORD_TYPE;
}

export function imRuntimeUpdateRecord(message: ModelMessage): ImRuntimeUpdateRecord {
	return { message, type: IM_RUNTIME_UPDATE_RECORD_TYPE };
}

export function isImRuntimeUpdateRecord(record: LogRecord): record is ImRuntimeUpdateRecord {
	return record.type === IM_RUNTIME_UPDATE_RECORD_TYPE;
}
