import {
	inboundReplyDecisionSchema,
	messagePartSchema,
	messageQuoteSchema,
	type MessagePart,
	type MessageReplyPreview,
	type MessageSummary as ContractMessageSummary,
} from "@tsukaima/contracts";
import { sanitizeOutboundMetaLeaks } from "@tsukaima/core";
import { and, inArray, or } from "drizzle-orm";
import { messages, type TsukaimaDatabase } from "@tsukaima/db";
import type { TsukaimaLifecycle } from "../lifecycle.ts";
import {
	collectMentionIds,
	loadMentionLabels,
	replaceMentionIds,
	type MentionLabelScope,
} from "./mention-labels.ts";

/** Store the adapter's own kind; the WebUI must not know which platforms exist. */
export const toMessageKind = (channelKind: string | undefined): string => channelKind ?? "plugin";

export type MessageSummary = ContractMessageSummary;

export type MessageRow = typeof messages.$inferSelect;

function parseParts(value: string | null): MessagePart[] {
	if (value === null) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		return parsed.flatMap((part) => {
			const result = messagePartSchema.safeParse(part);
			return result.success ? [result.data] : [];
		});
	} catch {
		return [];
	}
}

/** Ids mentioned anywhere in these rows, read straight from the stored text. */
function messageMentionIds(rows: readonly MessageRow[]): string[] {
	const ids = new Set<string>();
	for (const row of rows) {
		if (row.contentText !== null) collectMentionIds(row.contentText, ids);
		// The resolved part text is the same string, so scanning the JSON avoids parsing it twice.
		if (row.partsJson !== null) collectMentionIds(row.partsJson, ids);
	}
	return [...ids];
}

/**
 * Conversation scopes that bind a page's mention labels to the right channel account. Multiple
 * conversations on one page share one lookup; the same numeric id under two accounts is not
 * expected in practice.
 */
function messageScopes(
	rows: readonly MessageRow[],
	sessions: readonly { channelId?: string | null | undefined; id: string }[],
): MentionLabelScope[] {
	const channelBySession = new Map(sessions.map((session) => [session.id, session.channelId]));
	const scopes = new Map<string, MentionLabelScope>();
	for (const row of rows) {
		const platformAccountId = channelBySession.get(row.conversationId);
		if (platformAccountId === null || platformAccountId === undefined) continue;
		scopes.set(row.conversationId, {
			conversationId: row.conversationId,
			platformAccountId,
		});
	}
	return [...scopes.values()];
}

export async function mentionLabelsFor(
	database: TsukaimaDatabase,
	rows: readonly MessageRow[],
	sessions: readonly { channelId?: string | null | undefined; id: string }[],
) {
	return loadMentionLabels(database, messageScopes(rows, sessions), messageMentionIds(rows));
}

function readReplyDecision(raw: string | null) {
	if (raw === null) return undefined;
	try {
		return inboundReplyDecisionSchema.safeParse(JSON.parse(raw)?.replyDecision).data;
	} catch {
		return undefined;
	}
}

function readReplyQuote(raw: string | null) {
	if (raw === null) return undefined;
	try {
		return messageQuoteSchema.safeParse(JSON.parse(raw)?.target?.quote).data;
	} catch {
		return undefined;
	}
}

export function replyTargetKey(conversationId: string, messageId: string): string {
	return `${conversationId}\0${messageId}`;
}

export async function loadReplyTargets(
	database: TsukaimaDatabase,
	rows: readonly MessageRow[],
): Promise<Map<string, MessageRow>> {
	const conversationIds = new Set<string>();
	const replyIds = new Set<string>();
	for (const row of rows) {
		if (row.replyToMessageId === null || row.replyToMessageId.length === 0) continue;
		conversationIds.add(row.conversationId);
		replyIds.add(row.replyToMessageId);
	}
	const targets = new Map<string, MessageRow>();
	if (conversationIds.size === 0 || replyIds.size === 0) return targets;
	const idList = [...replyIds];
	const targetRows = await database
		.select()
		.from(messages)
		.where(
			and(
				inArray(messages.conversationId, [...conversationIds]),
				or(inArray(messages.platformMessageId, idList), inArray(messages.id, idList)),
			),
		);
	for (const target of targetRows) {
		targets.set(replyTargetKey(target.conversationId, target.id), target);
		if (target.platformMessageId !== null) {
			targets.set(replyTargetKey(target.conversationId, target.platformMessageId), target);
		}
	}
	return targets;
}

function buildReplyPreview(
	row: MessageRow,
	replyTarget: MessageRow | undefined,
	displayText: (text: string) => string,
): MessageReplyPreview | undefined {
	if (row.replyToMessageId === null) return undefined;
	const rawQuote = readReplyQuote(row.rawRefJson);
	if (replyTarget !== undefined) {
		const fromSelf =
			replyTarget.direction === "outbound" || replyTarget.senderExternalId === "tsukaima";
		const targetParts = parseParts(replyTarget.partsJson).map((part) =>
			part.type === "text" ? { ...part, text: displayText(part.text) } : part,
		);
		const rawText = replyTarget.contentText ?? "";
		const contentText =
			rawText.trim().length > 0
				? displayText(rawText)
				: rawQuote?.excerpt !== undefined
					? displayText(rawQuote.excerpt)
					: "";
		const senderDisplayName =
			replyTarget.senderDisplayName ?? (fromSelf ? "Tsukaima" : rawQuote?.senderDisplayName);
		return {
			contentText,
			...(fromSelf ? { fromSelf: true } : {}),
			messageId: replyTarget.id,
			parts: targetParts,
			...(senderDisplayName !== undefined && senderDisplayName.trim().length > 0
				? { senderDisplayName }
				: {}),
			...(replyTarget.senderExternalId !== null
				? { senderExternalId: replyTarget.senderExternalId }
				: {}),
		};
	}
	if (rawQuote !== undefined) {
		const senderDisplayName =
			rawQuote.fromSelf === true
				? "Tsukaima"
				: (rawQuote.senderDisplayName ?? rawQuote.senderPlatformId);
		return {
			contentText: displayText(rawQuote.excerpt ?? ""),
			...(rawQuote.fromSelf === true ? { fromSelf: true } : {}),
			...(senderDisplayName !== undefined && senderDisplayName.trim().length > 0
				? { senderDisplayName }
				: {}),
			...(rawQuote.senderPlatformId !== undefined
				? { senderExternalId: rawQuote.senderPlatformId }
				: {}),
		};
	}
	return undefined;
}

export function toMessageSummary(
	row: MessageRow,
	labels: ReadonlyMap<string, string> = new Map(),
	replyTarget?: MessageRow,
): MessageSummary {
	// Rows are stored with the platform id in mention text (`@<qq>`); the transcript shows the
	// display name instead. Nothing here is persisted, so a renamed contact shows up on the next
	// read and the stored envelope keeps the id the channel actually sent.
	const isWebui =
		row.kind === "webui" || row.direction === "outbound" || row.senderExternalId === "webui-admin";
	const isBot = row.kind === "assistant";
	const replyDecision = row.direction === "inbound" ? readReplyDecision(row.rawRefJson) : undefined;
	const displayText = (text: string) =>
		replaceMentionIds(
			row.direction === "outbound" ? sanitizeOutboundMetaLeaks(text).text : text,
			labels,
		);
	const replyTo = buildReplyPreview(row, replyTarget, displayText);
	return {
		contentText: displayText(row.contentText ?? ""),
		deliveryMode: row.deliveryMode,
		direction: row.direction,
		deliveryStatus: row.deliveryStatus,
		durableEntryId: row.durableEntryId,
		id: row.id,
		kind: row.kind,
		occurredAt: row.occurredAt,
		parts: parseParts(row.partsJson).map((part) =>
			part.type === "text" ? { ...part, text: displayText(part.text) } : part,
		),
		platformMessageId: row.platformMessageId,
		...(replyTo === undefined ? {} : { replyTo }),
		replyToMessageId: row.replyToMessageId,
		replyDecision,
		runId: row.runId,
		segmentIndex: row.segmentIndex,
		seq: row.seq,
		senderDisplayName: row.senderDisplayName ?? (isWebui ? "WebUI" : "Unknown"),
		senderExternalId: row.senderExternalId,
		// The WebUI operator is the system side of a local conversation, not a channel user: it
		// drives the bot directly, so it is distinguished from the people in the chat.
		senderKind: isBot
			? "assistant"
			: row.senderExternalId === "webui-admin"
				? "system"
				: row.senderExternalId === "tsukaima"
					? "assistant"
					: "human",
		triggerClassification: row.triggerClassification,
	};
}

export function requireDatabase(lifecycle: TsukaimaLifecycle) {
	const database = lifecycle.domainDatabase;
	if (database === undefined) throw new Error("Database is not ready");
	return database;
}
