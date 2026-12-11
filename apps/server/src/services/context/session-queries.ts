import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { TurnContextRequest } from "@tsukaima/core";
import type { PersonaSummary } from "@tsukaima/contracts";
import {
	chatSnapshots,
	conversationMembers,
	conversations,
	messages,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { PersonaBehavior } from "../conversation-policy.ts";
import {
	RECALL_QUERY_MESSAGE_LIMIT,
	type ContextRuntimeDeps,
	type PlatformSpeaker,
	type ResolvedContextSession,
	type RunSpeaker,
	type RunSpeakers,
} from "./types.ts";

export interface RecentContextMessageRow {
	contentText: string | null;
	direction: string;
	id: string;
	kind: string;
	occurredAt: string;
	platformMessageId: string | null;
	rawRefJson: string | null;
	senderDisplayName: string | null;
	senderExternalId: string | null;
	senderUserId: string | null;
}

export async function resolveContextSession(
	database: TsukaimaDatabase,
	durableConversationId: string,
): Promise<ResolvedContextSession | undefined> {
	const [session] = await database
		.select({
			channelId: conversations.channelId,
			chatKind: conversations.kind,
			chatObjectId: conversations.chatObjectId,
			id: conversations.id,
			platformConversationId: conversations.platformConversationId,
		})
		.from(conversations)
		.where(eq(conversations.durableConversationId, durableConversationId))
		.orderBy(desc(conversations.updatedAt))
		.limit(1);
	if (session === undefined) return undefined;
	return {
		channelId: session.channelId,
		chatKind: session.chatKind,
		chatObjectId: session.chatObjectId,
		platformConversationId: session.platformConversationId,
		sessionId: session.id,
	};
}

export async function personaProfile(
	deps: ContextRuntimeDeps,
	durableConversationId: string,
): Promise<
	| {
			readonly behavior: PersonaBehavior;
			readonly persona: PersonaSummary;
	  }
	| undefined
> {
	const database = deps.database();
	if (database === undefined) return undefined;
	const session = await resolveContextSession(database, durableConversationId);
	if (session === undefined || session.chatKind === "workspace") return undefined;
	return deps.policyService.personaProfileForSession({
		...session,
		conversationId: session.sessionId,
	});
}

export async function resolveParticipants(
	database: TsukaimaDatabase,
	sessionIds: readonly string[],
): Promise<string[]> {
	if (sessionIds.length === 0) return [];
	const targetIds = [...sessionIds];
	const [memberRows, senderRows] = await Promise.all([
		database
			.select({ userId: conversationMembers.userId })
			.from(conversationMembers)
			.where(inArray(conversationMembers.conversationId, targetIds)),
		database
			.select({ userId: messages.senderUserId })
			.from(messages)
			.where(and(inArray(messages.conversationId, targetIds), eq(messages.direction, "inbound")))
			.orderBy(desc(messages.occurredAt))
			.limit(50),
	]);
	const participants = new Set<string>();
	for (const row of [...memberRows, ...senderRows]) {
		if (row.userId !== null) participants.add(row.userId);
	}
	return [...participants];
}

export async function recentMessages(
	database: TsukaimaDatabase,
	sessionId: string | undefined,
	limit = RECALL_QUERY_MESSAGE_LIMIT,
): Promise<RecentContextMessageRow[]> {
	if (sessionId === undefined) return [];
	const [restore] = await database
		.select({ appliedAt: chatSnapshots.appliedAt, payload: chatSnapshots.payloadJson })
		.from(chatSnapshots)
		.innerJoin(conversations, eq(conversations.id, chatSnapshots.conversationId))
		.where(
			and(
				eq(chatSnapshots.conversationId, sessionId),
				eq(chatSnapshots.status, "applied"),
				eq(chatSnapshots.durableConversationId, conversations.durableConversationId),
			),
		)
		.orderBy(desc(chatSnapshots.appliedAt))
		.limit(1);
	const restoreWindow = restore?.appliedAt
		? sql`(julianday(${messages.ingestedAt}) > julianday(${restore.appliedAt}) OR EXISTS (
			SELECT 1 FROM json_each(${restore.payload}, '$.messages') AS snapshot_message
			WHERE json_extract(snapshot_message.value, '$.id') = ${messages.id}
		))`
		: undefined;
	const recent = await database
		.select({
			contentText: messages.contentText,
			direction: messages.direction,
			id: messages.id,
			kind: messages.kind,
			occurredAt: messages.occurredAt,
			platformMessageId: messages.platformMessageId,
			rawRefJson: messages.rawRefJson,
			senderDisplayName: messages.senderDisplayName,
			senderExternalId: messages.senderExternalId,
			senderUserId: messages.senderUserId,
		})
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, sessionId),
				ne(messages.kind, "tool"),
				ne(messages.kind, "reply-lurk"),
				restoreWindow,
			),
		)
		.orderBy(desc(messages.occurredAt), desc(messages.id))
		.limit(limit);
	return recent.toReversed();
}

export async function currentSpeaker(
	database: TsukaimaDatabase,
	sessionId: string,
	request: TurnContextRequest,
): Promise<RunSpeakers> {
	const inputIds = [
		...new Set(
			request.inputs.flatMap((input) =>
				[input.envelopeId, input.platformMessageId].filter((id): id is string => id !== undefined),
			),
		),
	];
	const inputText = request.inputs.flatMap((input) =>
		input.text === undefined ? [] : [input.text],
	);
	if (inputIds.length === 0) {
		return {
			name: undefined,
			platformSpeakers: [],
			speakers: [],
			text: inputText.join("\n"),
			userId: undefined,
		};
	}
	const rows = await database
		.select({
			contentText: messages.contentText,
			senderDisplayName: messages.senderDisplayName,
			senderExternalId: messages.senderExternalId,
			senderUserId: messages.senderUserId,
		})
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, sessionId),
				eq(messages.direction, "inbound"),
				or(inArray(messages.id, inputIds), inArray(messages.platformMessageId, inputIds)),
			),
		)
		.orderBy(desc(messages.occurredAt))
		.limit(Math.max(1, request.inputs.length));
	const newest = rows[0];
	const speakerIds = new Set<string>();
	const speakers: RunSpeaker[] = [];
	const platformSpeakerIds = new Set<string>();
	const platformSpeakers: PlatformSpeaker[] = [];
	for (const row of rows) {
		const name = row.senderDisplayName?.trim() || undefined;
		const platformId = row.senderExternalId?.trim() || undefined;
		if (platformId !== undefined && !platformSpeakerIds.has(platformId)) {
			platformSpeakerIds.add(platformId);
			platformSpeakers.push(name === undefined ? { platformId } : { name, platformId });
		}
		const userId = row.senderUserId ?? undefined;
		if (userId === undefined || speakerIds.has(userId) || speakers.length >= 3) continue;
		speakerIds.add(userId);
		speakers.push(name === undefined ? { userId } : { name, userId });
	}
	return {
		name: newest?.senderDisplayName?.trim() || undefined,
		platformSpeakers,
		speakers,
		text:
			inputText.length > 0
				? inputText.join("\n")
				: rows
						.map((row) => row.contentText ?? "")
						.toReversed()
						.join("\n"),
		userId: newest?.senderUserId ?? undefined,
	};
}

export async function recentOutboundReplies(
	database: TsukaimaDatabase,
	sessionIds: readonly string[],
	limit: number,
): Promise<string[]> {
	if (sessionIds.length === 0) return [];
	const rows = await database
		.select({ contentText: messages.contentText })
		.from(messages)
		.where(
			and(
				inArray(messages.conversationId, [...sessionIds]),
				eq(messages.direction, "outbound"),
				ne(messages.kind, "tool"),
			),
		)
		.orderBy(desc(messages.occurredAt), desc(messages.id))
		.limit(Math.max(1, limit));
	return rows
		.toReversed()
		.map((row) => (row.contentText ?? "").trim())
		.filter((text) => text.length > 0);
}
