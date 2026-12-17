import type {
	AnyTextAdapter,
	ContentPart,
	ModelMessage,
	ReasoningRequest,
	TextPart,
} from "@tanstack/ai";
import {
	messagePartModelText,
	messagePartSchema,
	messagePartText,
	type ConversationPolicy,
	type MessageEnvelope,
	type MessagePart,
} from "@tsukaima/contracts";
import type { UserInput } from "@tanstack/ai-harness";
import type { ModelThinkingLevel } from "../model-types.ts";
import { LENGTH_CONTINUATION_PROMPT, type TurnContextInput, type TurnTrigger } from "../context.ts";
import type { ChatRunKind } from "../run-hooks.ts";
import {
	applyMentionLabels,
	envelopeHeader,
	formatEnvelopeLine,
	type RenderableEnvelope,
	type TurnFormatOptions,
} from "../turn-format.ts";
import type { AppendConversationInput } from "./chat-host-types.ts";

/**
 * Pinned in harness `systemPrompts` on every turn so compaction can never summarize away the
 * Unicode emoji prohibition rule.
 */
export const PINNED_UNICODE_EMOJI_RULE =
	"Never output Unicode emoji characters (such as smiley faces, pictographs, hand gestures, or flag emoji) in chat text. Use an image sticker tool if one is available instead; never type Unicode emoji characters.";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const MIN_COMPACTION_RESERVE_TOKENS = 2_048;
export const COMPACTION_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
export const COMPACT_COMMAND_NAME = "tsukaima:compact";

export const NS_WINDOW = "tsukaima:chat:window";
export const NS_RECEIPT = "tsukaima:chat:receipt";
export const NS_POLICY = "tsukaima:chat:policy";
export const NS_SUBMISSION = "tsukaima:chat:submission";
export const NS_TOOLS = "tsukaima:chat:tools";
export const NS_META = "tsukaima:chat:meta";

export interface TurnControl {
	readonly activityId: string;
	readonly conversationId: string;
	readonly inputs: readonly TurnContextInput[];
	readonly kind: ChatRunKind;
	readonly runningRequest: string;
	readonly triggers: readonly TurnTrigger[];
}

export type StoredEnvelope = Record<string, unknown> & {
	readonly id: string;
	readonly source: {
		readonly messageId?: string | number | undefined;
		readonly receivedAtMs?: number | undefined;
		readonly timestampMs: number;
	};
	attachedContext?: string;
	sender?: {
		readonly displayName?: string;
		readonly id?: string;
		readonly platformId?: string;
	};
	triggerContext?: string;
	turnContext?: {
		classification?: "direct" | "soft" | "ambient";
		cue?: string;
		promptHooks?: string;
	};
};

export interface ActivityWindowState {
	closedAtMs: number | null;
	envelopes: StoredEnvelope[];
	openedAtMs: number;
	status: "collecting" | "submitted" | "closed";
}

export interface MessageReceiptState {
	readonly acceptedAtMs: number;
	readonly activityId: string;
	readonly messageId: string;
}

export interface StoredThreadPolicyState {
	readonly model?: { readonly modelId: string; readonly providerId: string } | null | undefined;
	readonly policy: ConversationPolicy;
	readonly thinkingLevel?: ModelThinkingLevel | null | undefined;
}

export interface StoredSubmissionState {
	readonly activityId: string;
	readonly entryId?: string | undefined;
	readonly kind: "background" | "chat";
	readonly reason?: string | undefined;
	readonly status: "answered" | "placed" | "queued" | "unanswered";
	readonly text?: string | undefined;
	readonly truncated?: boolean | undefined;
}

export function senderExternalId(envelope: StoredEnvelope | undefined): string | undefined {
	const sender = envelope?.sender;
	if (typeof sender !== "object" || sender === null) return undefined;
	const platformId =
		"platformId" in sender && typeof sender.platformId === "string" ? sender.platformId : undefined;
	if (platformId !== undefined && platformId.trim().length > 0) return platformId;
	const id = "id" in sender && typeof sender.id === "string" ? sender.id : undefined;
	return id !== undefined && id.trim().length > 0 ? id : undefined;
}

export function triggerSenderExternalId(envelopes: readonly StoredEnvelope[]): string | undefined {
	let trigger: string | undefined;
	for (const envelope of envelopes) {
		const sender = senderExternalId(envelope);
		if (sender === undefined) return undefined;
		if (trigger === undefined) {
			trigger = sender;
			continue;
		}
		if (sender !== trigger) return undefined;
	}
	return trigger;
}

export const envelopeObservedAtMs = (envelope: StoredEnvelope | undefined): number | undefined =>
	envelope?.source.receivedAtMs ?? envelope?.source.timestampMs;

export function estimateTextTokens(text: string): number {
	return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export function modelMessageText(message: ModelMessage): string {
	if (message.content === null) return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((part): part is TextPart => part.type === "text")
		.map((part) => part.content)
		.join("\n");
}

export function estimateModelMessageTokens(message: ModelMessage): number {
	const text = modelMessageText(message);
	const calls = (message.toolCalls ?? [])
		.map((call) => `${call.function.name}${call.function.arguments}`)
		.join("");
	return estimateTextTokens(text) + estimateTextTokens(calls) + 4;
}

export function isResetMarker(message: ModelMessage): boolean {
	const meta = message.metadata as Record<string, unknown> | undefined;
	const harness = meta?.harness;
	return typeof harness === "object" && harness !== null && "reset" in harness;
}

export function activeModelMessages(messages: readonly ModelMessage[]): ModelMessage[] {
	const lastReset = messages.findLastIndex((msg) => isResetMarker(msg));
	if (lastReset < 0) return [...messages];
	const marker = messages[lastReset];
	const note = marker === undefined ? "" : modelMessageText(marker).trim();
	return note.length > 0 ? messages.slice(lastReset) : messages.slice(lastReset + 1);
}

export function extractCompactionSummaryFromText(text: string): string | undefined {
	if (!text.startsWith(COMPACTION_SUMMARY_PREFIX)) return undefined;
	const end = text.lastIndexOf(COMPACTION_SUMMARY_SUFFIX);
	if (end < COMPACTION_SUMMARY_PREFIX.length) return undefined;
	const inner = text.slice(COMPACTION_SUMMARY_PREFIX.length, end).trim();
	return inner.length === 0 ? undefined : inner;
}

export function extractCompactionSummaryFromMessage(message: ModelMessage): string | undefined {
	if (message.role !== "user") return undefined;
	return extractCompactionSummaryFromText(modelMessageText(message));
}

export function previousSummaryFromModelMessages(
	messages: readonly ModelMessage[],
): string | undefined {
	const active = activeModelMessages(messages);
	for (const message of active) {
		const summary = extractCompactionSummaryFromMessage(message);
		if (summary !== undefined) return summary;
		if (message.role === "user" || message.role === "assistant") return undefined;
	}
	return undefined;
}

export function chatTranscriptFromModelMessages(messages: readonly ModelMessage[]): string {
	const active = activeModelMessages(messages);
	const lines: string[] = [];
	let headConsumed = false;
	for (const message of active) {
		if (!headConsumed && extractCompactionSummaryFromMessage(message) !== undefined) {
			headConsumed = true;
			continue;
		}
		if (message.role === "user") {
			const text = modelMessageText(message).trim();
			if (text.length > 0 && text !== LENGTH_CONTINUATION_PROMPT) {
				lines.push(text.slice(0, 2_000));
			}
		} else if (message.role === "assistant") {
			const text = modelMessageText(message).trim();
			if (text.length > 0) lines.push(`(you): ${text.slice(0, 2_000)}`);
			const toolNames = (message.toolCalls ?? []).map((call) => call.function.name);
			if (toolNames.length > 0) lines.push(`(you used: ${toolNames.join(", ")})`);
		} else if (message.role === "tool") {
			const text = modelMessageText(message).trim();
			if (text.length > 0) {
				lines.push(`(result of ${message.name ?? "tool"}): ${text.slice(0, 600)}`);
			}
		}
	}
	return lines.join("\n");
}

export function toReasoningRequest(
	level: ModelThinkingLevel | null | undefined,
): ReasoningRequest | undefined {
	if (level === undefined || level === null) return undefined;
	return { level, summary: true };
}

export async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	fallback: T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), Math.max(1, timeoutMs));
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export function envelopesToText(
	envelopes: readonly StoredEnvelope[],
	turnFormat: TurnFormatOptions,
): string {
	const attached = [
		...new Set(
			envelopes
				.map((env) => env.attachedContext)
				.filter((value): value is string => typeof value === "string" && value.length > 0),
		),
	];
	const text = envelopes
		.map((envelope) => {
			const parts = Array.isArray(envelope.parts) ? envelope.parts : [];
			const content = parts
				.map((part) => {
					const parsed = messagePartSchema.safeParse(part);
					if (parsed.success) return messagePartModelText(parsed.data);
					return typeof part === "object" && part !== null && "type" in part
						? `[${String((part as { type: unknown }).type)}]`
						: "";
				})
				.filter(Boolean)
				.join(" ");
			return formatEnvelopeLine(envelope as unknown as RenderableEnvelope, content, turnFormat);
		})
		.join("\n");
	return attached.length === 0 ? text : `${attached.join("\n\n")}\n\n${text}`;
}

export function buildBackgroundUserInput(
	prompt: string,
	images: readonly { readonly data: string; readonly mimeType: string }[] | undefined,
	adapter: AnyTextAdapter,
): UserInput {
	const acceptsImages = adapter.inputModalities?.includes("image") === true;
	if (!acceptsImages || images === undefined || images.length === 0) {
		return prompt;
	}
	const contentParts: ContentPart[] = [{ content: prompt, type: "text" }];
	for (const img of images) {
		contentParts.push({
			source: {
				mimeType: img.mimeType,
				type: "data",
				value: img.data,
			},
			type: "image",
		});
	}
	return contentParts;
}

export async function envelopesToUserInput(
	envelopes: readonly StoredEnvelope[],
	adapter: AnyTextAdapter,
	turnFormat: TurnFormatOptions,
	resolveImage?: (part: MessagePart) => Promise<{ data: string; mimeType: string } | undefined>,
): Promise<UserInput> {
	const acceptsImages = adapter.inputModalities?.includes("image") === true;
	if (resolveImage === undefined || !acceptsImages) {
		return envelopesToText(envelopes, turnFormat);
	}

	const contentParts: ContentPart[] = [];
	const attached = [
		...new Set(
			envelopes
				.map((env) => env.attachedContext)
				.filter((value): value is string => typeof value === "string" && value.length > 0),
		),
	];
	if (attached.length > 0) {
		contentParts.push({ content: attached.join("\n\n"), type: "text" });
	}

	let sawMedia = false;
	for (const envelope of envelopes) {
		let textParts: string[] = [
			`${envelopeHeader(envelope as unknown as RenderableEnvelope, turnFormat)}:`,
		];
		const flushText = () => {
			const text = applyMentionLabels(
				textParts.join(" ").trim(),
				(envelope as unknown as RenderableEnvelope).mentions,
			);
			if (text.length > 0) contentParts.push({ content: text, type: "text" });
			textParts = [];
		};
		const parts = Array.isArray(envelope.parts) ? envelope.parts : [];
		for (const part of parts) {
			const parsed = messagePartSchema.safeParse(part);
			if (!parsed.success) {
				if (typeof part === "object" && part !== null && "type" in part) {
					textParts.push(`[${String((part as { type: unknown }).type)}]`);
				}
				continue;
			}
			const messagePart = parsed.data;
			if (messagePart.type !== "image" && messagePart.type !== "sticker") {
				textParts.push(messagePartModelText(messagePart));
				continue;
			}
			sawMedia = true;
			let resolved: { data: string; mimeType: string } | undefined;
			try {
				resolved = await resolveImage(messagePart);
			} catch {}
			if (resolved === undefined) {
				textParts.push(
					messagePart.type === "sticker" && messagePart.channelRef?.startsWith("face:") === true
						? messagePartText(messagePart)
						: `[${messagePart.type} unavailable${messagePart.mediaId === undefined ? "" : ` mediaId=${messagePart.mediaId}`}]`,
				);
				continue;
			}
			if (messagePart.mediaId !== undefined) {
				textParts.push(`[${messagePart.type} mediaId=${messagePart.mediaId}]`);
			}
			flushText();
			contentParts.push({
				source: {
					mimeType: resolved.mimeType,
					type: "data",
					value: resolved.data,
				},
				type: "image",
			});
		}
		flushText();
	}
	return sawMedia ? contentParts : envelopesToText(envelopes, turnFormat);
}

export function envelopesForArbitration(envelopes: readonly StoredEnvelope[]): string {
	return envelopes
		.map((envelope) => {
			const parts = Array.isArray(envelope.parts) ? envelope.parts : [];
			const content = parts
				.map((part) => {
					const parsed = messagePartSchema.safeParse(part);
					return parsed.success ? messagePartText(parsed.data) : "";
				})
				.filter((value) => value.length > 0)
				.join(" ");
			const sender = envelope.sender?.displayName ?? "Unknown";
			return `${sender}: ${content}`;
		})
		.join("\n");
}

export function envelopeTrigger(envelope: StoredEnvelope): TurnTrigger | undefined {
	const turn = envelope.turnContext;
	if (turn === undefined) return undefined;
	if (
		turn.classification === undefined &&
		turn.cue === undefined &&
		turn.promptHooks === undefined
	) {
		return undefined;
	}
	return {
		...(turn.classification === undefined ? {} : { classification: turn.classification }),
		...(turn.cue === undefined ? {} : { cue: turn.cue }),
		...(turn.promptHooks === undefined ? {} : { promptHooks: turn.promptHooks }),
	};
}

export function envelopeTurnInput(envelope: StoredEnvelope): TurnContextInput | undefined {
	const envelopeId = envelope.id.length > 0 ? envelope.id : undefined;
	const rawPlatformId = envelope.source.messageId;
	const platformMessageId =
		typeof rawPlatformId === "string" || typeof rawPlatformId === "number"
			? String(rawPlatformId)
			: undefined;
	const parts = Array.isArray((envelope as unknown as { parts?: unknown }).parts)
		? (envelope as unknown as { parts: unknown[] }).parts
		: [];
	const text = parts
		.flatMap((part) => {
			if (
				typeof part === "object" &&
				part !== null &&
				"type" in part &&
				(part as { type: unknown }).type === "text" &&
				"text" in part &&
				typeof (part as { text: unknown }).text === "string"
			) {
				return [(part as { text: string }).text];
			}
			return [];
		})
		.join("\n")
		.trim();
	if (envelopeId === undefined && platformMessageId === undefined) return undefined;
	return {
		...(envelopeId === undefined ? {} : { envelopeId }),
		...(platformMessageId === undefined ? {} : { platformMessageId }),
		...(text.length === 0 ? {} : { text }),
	};
}

export function toStoredEnvelope(
	envelope: MessageEnvelope,
	input: Pick<AppendConversationInput, "attachedContext" | "turnContext">,
): StoredEnvelope {
	const stored = JSON.parse(JSON.stringify(envelope)) as StoredEnvelope;
	const turn = input.turnContext;
	if (turn !== undefined) {
		const turnContext: NonNullable<StoredEnvelope["turnContext"]> = {};
		if (turn.classification !== undefined) turnContext.classification = turn.classification;
		if (turn.cue !== undefined && turn.cue.trim().length > 0) turnContext.cue = turn.cue;
		if (turn.promptHooks !== undefined && turn.promptHooks.trim().length > 0) {
			turnContext.promptHooks = turn.promptHooks;
		}
		if (Object.keys(turnContext).length > 0) stored.turnContext = turnContext;
	}
	if (input.attachedContext !== undefined && input.attachedContext.trim().length > 0) {
		stored.attachedContext = input.attachedContext;
	}
	return stored;
}

export function mergeNativeModelContext(
	providerMessages: readonly ModelMessage[],
	modelMessages: readonly ModelMessage[],
): ModelMessage[] {
	const known = new Set(providerMessages.map((message) => message.id));
	const hasNewContext = modelMessages.some(
		(message, index) => message.id !== providerMessages[index]?.id,
	);
	if (!hasNewContext) return [...providerMessages];
	const missing = modelMessages.filter((message) => !known.has(message.id));
	const lastProviderMessage = providerMessages.at(-1);
	const lastModelIndex = modelMessages.findLastIndex(
		(message) =>
			message.id !== undefined &&
			lastProviderMessage?.id !== undefined &&
			message.id === lastProviderMessage.id,
	);
	if (lastModelIndex < 0) return [...providerMessages, ...missing];
	return [...modelMessages.slice(0, lastModelIndex + 1), ...providerMessages.slice(0, -1)];
}

export function extractDiscoveredToolsFromMessages(messages: readonly ModelMessage[]): string[] {
	const searchCallIds = new Set<string>();
	for (const msg of messages) {
		if (msg.role !== "assistant" || msg.toolCalls === undefined) continue;
		for (const call of msg.toolCalls) {
			if (call.function.name === "tool_search") searchCallIds.add(call.id);
		}
	}
	if (searchCallIds.size === 0) return [];
	const discovered: string[] = [];
	for (const msg of messages) {
		if (msg.role !== "tool" || msg.toolCallId === undefined || !searchCallIds.has(msg.toolCallId)) {
			continue;
		}
		try {
			const parsed = JSON.parse(modelMessageText(msg)) as { tools?: unknown };
			if (Array.isArray(parsed.tools)) {
				for (const item of parsed.tools) {
					if (
						typeof item === "object" &&
						item !== null &&
						"name" in item &&
						typeof (item as { name: unknown }).name === "string"
					) {
						discovered.push((item as { name: string }).name);
					}
				}
			}
		} catch {}
	}
	return discovered;
}

export function stashEphemeralToolImagesInMap(
	store: Map<string, Map<string, readonly ContentPart[]>>,
	threadId: string,
	callId: string,
	parts: readonly ContentPart[],
): void {
	if (parts.length === 0) return;
	let byCall = store.get(threadId);
	if (byCall === undefined) {
		byCall = new Map();
		store.set(threadId, byCall);
	}
	byCall.delete(callId);
	byCall.set(callId, parts);
	while (byCall.size > 4) {
		const oldest = byCall.keys().next().value;
		if (oldest === undefined) break;
		byCall.delete(oldest);
	}
}

export function injectEphemeralToolImagesFromMap(
	store: Map<string, Map<string, readonly ContentPart[]>>,
	threadId: string,
	messages: ModelMessage[],
): ModelMessage[] {
	const byCall = store.get(threadId);
	if (byCall === undefined || byCall.size === 0) return messages;
	let mutated = false;
	const next = messages.map((msg) => {
		if (msg.role !== "tool" || msg.toolCallId === undefined) return msg;
		const parts = byCall.get(msg.toolCallId);
		if (parts === undefined || parts.length === 0) return msg;
		mutated = true;
		const content: ContentPart[] = [];
		if (typeof msg.content === "string") {
			if (msg.content.length > 0) {
				content.push({ content: msg.content, type: "text" });
			}
		} else if (Array.isArray(msg.content)) {
			content.push(...msg.content);
		}
		content.push(...parts);
		return { ...msg, content };
	});
	return mutated ? next : messages;
}
