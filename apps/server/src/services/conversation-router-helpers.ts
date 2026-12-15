import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
	MESSAGE_QUOTE_EXCERPT_MAX_CHARS,
	messagePartsText,
	type ChannelNotice,
	type InboundReplyDecision,
	type MessageEnvelope,
	type MessageQuote,
} from "@tsukaima/contracts";
import {
	buildTurnCue,
	classifyConversationTrigger,
	type ResolvedReplyTarget,
	type TurnTrigger,
} from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	conversationMembers,
	identities,
	messages,
	userAliases,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import type { ConversationRunService } from "./conversation-runs.ts";
import { loadMentionLabels } from "./mention-labels.ts";
import { isValidTimeZone, localParts } from "./schedule-time.ts";

export const AUTO_QUIET_FEEDBACK_MS = 15 * 60_000;
export const MIN_BOT_RATIO_SAMPLE = 4;

export const messageText = messagePartsText;

export function resolveRouterTimeZone(configured: string | undefined): string {
	if (configured !== undefined && isValidTimeZone(configured)) return configured;
	const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return detected !== undefined && isValidTimeZone(detected) ? detected : "UTC";
}

/** Local calendar date (`YYYY-MM-DD`) used to split external chat sessions by day. */
export function localDateKey(atMs: number, timeZone: string): string {
	const safeZone = isValidTimeZone(timeZone) ? timeZone : "UTC";
	const parts = localParts(atMs, safeZone);
	return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

/**
 * Resolve the local date key of a stored `conversations.created_at` timestamp. Handles both
 * ISO-8601 strings and SQLite's `CURRENT_TIMESTAMP` (`YYYY-MM-DD HH:MM:SS`, which is UTC).
 */
export function sessionDateKey(storedTimestamp: string, timeZone: string): string | undefined {
	const trimmed = storedTimestamp.trim();
	if (trimmed.length === 0) return undefined;
	const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(trimmed)
		? `${trimmed.replace(" ", "T")}Z`
		: trimmed;
	const parsed = Date.parse(normalized);
	if (!Number.isFinite(parsed)) return undefined;
	return localDateKey(parsed, timeZone);
}

/**
 * Ordering key for the domain timeline. Every row that reaches the timeline must use the same
 * clock domain, so this is always local receipt time.
 *
 * Platform timestamps are NOT a safe ordering key: a remote OneBot host runs its own clock and
 * nothing guarantees it agrees with this process. NapCat hosts are commonly a few tens of
 * seconds off, and an inbound message stamped in the future sorts *after* the assistant reply it
 * caused, which reads as a scrambled transcript. Outbound rows are written from `Date.now()`,
 * so mixing platform time into the same column splits the timeline across two clock domains.
 *
 * The platform timestamp stays available as evidence on `raw_ref_json`.
 */
export const timelineAt = (now: string): string => now;

export const noticeSummary = (notice: ChannelNotice): string => {
	const actor = notice.actorDisplayName ?? notice.actorId ?? "unknown";
	const target = notice.targetUserId ?? notice.targetMessageId;
	const self = notice.isSelfTarget === true ? " (bot)" : "";
	return target === undefined
		? `[${notice.noticeType}] ${actor}${self}`
		: `[${notice.noticeType}] ${actor} -> ${target}${self}`;
};

export const safeChannelId = (envelope: unknown): string => {
	if (typeof envelope === "object" && envelope !== null && "channelId" in envelope) {
		const value = (envelope as { channelId?: unknown }).channelId;
		if (typeof value === "string" && value.length > 0) return value;
	}
	return "unknown";
};

/**
 * Channel-agnostic ingestion: identity resolution, chat-object/session resolution, durable
 * append, and domain message persistence. Any channel adapter can drive it with a
 * `MessageEnvelope`.
 */

export async function resolveReplyContext(
	database: TsukaimaDatabase,
	chatObjectId: string,
	replyToEnvelopeId: string | undefined,
): Promise<{ quote: MessageQuote; target: ResolvedReplyTarget } | undefined> {
	if (replyToEnvelopeId === undefined) return undefined;
	const [row] = await database
		.select({
			contentText: messages.contentText,
			direction: messages.direction,
			senderDisplayName: messages.senderDisplayName,
			senderExternalId: messages.senderExternalId,
			senderUserId: messages.senderUserId,
		})
		.from(messages)
		.where(
			and(
				eq(messages.chatObjectId, chatObjectId),
				eq(messages.platformMessageId, replyToEnvelopeId),
			),
		)
		.limit(1);
	if (row === undefined) return undefined;
	const fromSelf = row.direction === "outbound" || row.senderExternalId === "tsukaima";
	const excerpt = (row.contentText ?? "").replace(/\s+/gu, " ").trim();
	const quote: MessageQuote = {
		...(excerpt.length === 0 ? {} : { excerpt: excerpt.slice(0, MESSAGE_QUOTE_EXCERPT_MAX_CHARS) }),
		...(fromSelf ? { fromSelf: true } : {}),
		...(row.senderDisplayName === null || row.senderDisplayName.trim().length === 0
			? {}
			: { senderDisplayName: row.senderDisplayName }),
		...(row.senderUserId === null || row.senderUserId.trim().length === 0
			? {}
			: { senderId: row.senderUserId }),
		...(row.senderExternalId === null || row.senderExternalId.length === 0
			? {}
			: { senderPlatformId: row.senderExternalId }),
	};
	return {
		quote,
		target: {
			direction: row.direction,
			senderExternalId: row.senderExternalId,
			senderKind: fromSelf ? "assistant" : "human",
		},
	};
}

/**
 * Fill mention labels from known identities and merge the stored quote under whatever the
 * channel already supplied. Best-effort: a lookup failure keeps the envelope as received,
 * including a quote the channel hydrated through `get_msg` for an unstored message.
 */
export async function enrichReferences(
	logger: Logger,
	database: TsukaimaDatabase,
	envelope: MessageEnvelope,
	sessionId: string,
	storedQuote: MessageQuote | undefined,
): Promise<MessageEnvelope> {
	let mentions = envelope.mentions;
	const unlabeled = mentions
		.filter((mention) => mention.id !== undefined && mention.label === undefined)
		.map((mention) => mention.id as string);
	if (unlabeled.length > 0) {
		try {
			const labels = (
				await loadMentionLabels(
					database,
					[{ conversationId: sessionId, platformAccountId: envelope.channelId }],
					unlabeled,
				)
			).get(sessionId);
			if (labels !== undefined && labels.size > 0) {
				mentions = mentions.map((mention) => {
					const label = mention.id === undefined ? undefined : labels.get(mention.id);
					return label === undefined || mention.label !== undefined
						? mention
						: { ...mention, label };
				});
			}
		} catch (error) {
			logger.debug("mention labels unavailable", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const channelQuote = envelope.target?.quote;
	const quote =
		storedQuote === undefined
			? channelQuote
			: channelQuote === undefined
				? storedQuote
				: { ...storedQuote, ...channelQuote };
	if (mentions === envelope.mentions && quote === channelQuote) return envelope;
	return {
		...envelope,
		mentions,
		...(envelope.target === undefined && quote === undefined
			? {}
			: { target: { ...envelope.target, ...(quote === undefined ? {} : { quote }) } }),
	};
}

export async function persistInbound(
	database: TsukaimaDatabase,
	input: {
		busy: boolean;
		classification: "ambient" | "direct" | "soft";
		envelope: MessageEnvelope;
		replyDecision: InboundReplyDecision;
		runs: ConversationRunService | undefined;
		sender: { displayName: string; userId: string };
		target: { chatObjectId: string; sessionId: string };
	},
): Promise<void> {
	const message = input.envelope;
	const parts = message.parts;
	const now = new Date().toISOString();
	const occurredAt = timelineAt(now);
	if (input.busy && input.runs !== undefined) {
		const closed = await input.runs.closeActiveSegmentForSteer({
			conversationId: input.target.sessionId,
		});
		if (closed !== undefined) {
			// Allocate the steer row after the frozen segment, so the transcript interleaves
			// the old work, the steer, and the continuation in that order.
			const seq = (await input.runs.allocateSeq(input.target.sessionId)) ?? 0;
			const messageId = randomUUID();
			await database
				.insert(messages)
				.values({
					chatObjectId: input.target.chatObjectId,
					contentText: messageText(parts),
					conversationId: input.target.sessionId,
					deliveryMode: "steer",
					direction: "inbound",
					id: messageId,
					ingestedAt: now,
					kind: message.channelKind,
					occurredAt,
					partsJson: JSON.stringify(parts),
					platformMessageId: message.source.messageId ?? message.id,
					rawRefJson: JSON.stringify({ ...message, replyDecision: input.replyDecision }),
					...(message.target?.replyToEnvelopeId === undefined
						? {}
						: { replyToMessageId: message.target.replyToEnvelopeId }),
					senderDisplayName: input.sender.displayName,
					senderExternalId: message.sender.platformId,
					seq,
					senderUserId: input.sender.userId,
					triggerClassification: input.classification,
					updatedAt: now,
				})
				.onConflictDoNothing();
			await input.runs.openSegment({
				conversationId: input.target.sessionId,
				runId: closed.runId,
				triggerKind: "steer",
				triggerMessageId: messageId,
			});
			await touchInboundTargets(database, input.target, now, message, occurredAt, input.sender);
			return;
		}
	}
	// Local clock only: outbound rows are stamped from `Date.now()` and both share this
	// ordering key, so a remote platform timestamp here would reorder the transcript.
	const seq = (await input.runs?.allocateSeq(input.target.sessionId)) ?? 0;
	await database
		.insert(messages)
		.values({
			chatObjectId: input.target.chatObjectId,
			contentText: messageText(parts),
			conversationId: input.target.sessionId,
			deliveryMode: input.busy ? "steer" : null,
			direction: "inbound",
			id: randomUUID(),
			ingestedAt: now,
			kind: message.channelKind,
			occurredAt,
			partsJson: JSON.stringify(parts),
			platformMessageId: message.source.messageId ?? message.id,
			rawRefJson: JSON.stringify({ ...message, replyDecision: input.replyDecision }),
			...(message.target?.replyToEnvelopeId === undefined
				? {}
				: { replyToMessageId: message.target.replyToEnvelopeId }),
			senderDisplayName: input.sender.displayName,
			senderExternalId: message.sender.platformId,
			seq,
			senderUserId: input.sender.userId,
			triggerClassification: input.classification,
			updatedAt: now,
		})
		.onConflictDoNothing();
	await touchInboundTargets(database, input.target, now, message, occurredAt, input.sender);
}

export async function touchInboundTargets(
	database: TsukaimaDatabase,
	target: { chatObjectId: string; sessionId: string },
	now: string,
	message: MessageEnvelope,
	occurredAt: string,
	sender: { userId: string },
): Promise<void> {
	await Promise.all([
		database
			.update(chatObjects)
			.set({ updatedAt: now })
			.where(eq(chatObjects.id, target.chatObjectId)),
		database
			.update(conversations)
			.set({ updatedAt: now })
			.where(eq(conversations.id, target.sessionId)),
	]);
	if (message.conversationKey.kind === "group") {
		await database
			.insert(conversationMembers)
			.values({
				conversationId: target.sessionId,
				lastSeenAt: occurredAt,
				role: message.sender.groupRole === "admin" ? "admin" : "member",
				userId: sender.userId,
				...(message.sender.groupRole === undefined
					? {}
					: { platformRole: message.sender.groupRole }),
			})
			.onConflictDoUpdate({
				set: { lastSeenAt: occurredAt },
				target: [conversationMembers.conversationId, conversationMembers.userId],
			});
	}
}

export async function rememberIdentity(
	database: TsukaimaDatabase,
	input: {
		readonly displayName: string;
		readonly externalId: string;
		readonly kind: "human" | "bot";
		readonly platform: string;
		readonly platformAccountId: string;
	},
): Promise<{ displayName: string; userId: string }> {
	const { displayName, externalId, kind, platform, platformAccountId } = input;
	const now = new Date().toISOString();

	// A single synchronous transaction over the serialized Bun SQLite connection: no
	// concurrent ingestion can observe or create a duplicate identity for this key, so we
	// never return (or leak) an orphan user that a losing insert would have produced.
	return database.transaction((tx) => {
		const findIdentity = () =>
			tx
				.select({
					displayName: users.displayName,
					identityDisplayName: identities.displayName,
					identityId: identities.id,
					userId: users.id,
				})
				.from(identities)
				.innerJoin(users, eq(users.id, identities.canonicalUserId))
				.where(
					and(
						eq(identities.platform, platform),
						eq(identities.platformAccountId, platformAccountId),
						eq(identities.externalId, externalId),
						eq(identities.kind, "user"),
					),
				)
				.limit(1)
				.get();
		const existing = findIdentity();
		if (existing !== undefined) {
			if (existing.displayName !== displayName) {
				tx.update(users)
					.set({ displayName, updatedAt: now })
					.where(eq(users.id, existing.userId))
					.run();
				// Names are durable aliases: a rename must retain the old spelling so memory
				// prompts and identity resolution can still map a historical nickname.
				tx.insert(userAliases)
					.values({
						alias: displayName,
						createdAt: now,
						id: randomUUID(),
						source: platform,
						userId: existing.userId,
					})
					.onConflictDoNothing()
					.run();
			}
			// Keep the identity copy in the same transaction. It bypassed this refresh before,
			// so the WebUI could show a permanently stale name even though `users` was current.
			if (existing.identityDisplayName !== displayName) {
				tx.update(identities)
					.set({ displayName, updatedAt: now })
					.where(eq(identities.id, existing.identityId))
					.run();
			}
			return { displayName, userId: existing.userId };
		}
		const userId = randomUUID();
		tx.insert(users)
			.values({
				createdAt: now,
				displayName,
				id: userId,
				kind,
				updatedAt: now,
			})
			.run();
		const inserted = tx
			.insert(identities)
			.values({
				canonicalUserId: userId,
				createdAt: now,
				displayName,
				externalId,
				id: randomUUID(),
				kind: "user",
				platform,
				platformAccountId,
				updatedAt: now,
			})
			.onConflictDoNothing()
			.returning({ id: identities.id })
			.get();
		if (inserted !== undefined) {
			tx.insert(userAliases)
				.values({
					alias: displayName,
					createdAt: now,
					id: randomUUID(),
					source: platform,
					userId,
				})
				.onConflictDoNothing()
				.run();
			return { displayName, userId };
		}
		// Another connection already inserted this identity: discard our orphan user and adopt
		// the canonical one. No messages can reference the orphan yet, so the delete is safe.
		tx.delete(users).where(eq(users.id, userId)).run();
		const winner = findIdentity();
		if (winner === undefined) {
			throw new Error("Failed to resolve identity after insert conflict");
		}
		return { displayName: winner.displayName ?? displayName, userId: winner.userId };
	});
}

export interface IngestedNotice {
	readonly duplicated: boolean;
	readonly persisted: boolean;
	readonly sessionId?: string;
	readonly durableConversationId?: string;
	/** The notice as a single channel-native envelope, for an optional wake turn. */
	readonly envelope?: MessageEnvelope;
}

export function turnContextFor(
	trigger: ReturnType<typeof classifyConversationTrigger>,
	envelope: MessageEnvelope,
	promptHooks: string | undefined,
): TurnTrigger {
	const decision = trigger.classification;
	const classification: TurnTrigger["classification"] =
		decision === "ignored" ? undefined : decision;
	const cue = buildTurnCue({
		classification: trigger.classification,
		result: trigger,
		...(envelope.sender.isBot === undefined ? {} : { senderIsBot: envelope.sender.isBot }),
	});
	return {
		...(classification === undefined ? {} : { classification }),
		...(cue === undefined ? {} : { cue }),
		...(promptHooks === undefined || promptHooks.trim().length === 0 ? {} : { promptHooks }),
	};
}
