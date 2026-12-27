import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { MessageDeliveryMode, MessagePart, MessageSummary } from "@tsukaima/contracts";
import { chatObjects, conversations, messages } from "@tsukaima/db";
import type { TsukaimaLifecycle } from "../lifecycle.ts";
import {
	collectMentionIds,
	loadMentionLabels,
	mentionLabelsForConversation,
} from "./mention-labels.ts";
import { requireDatabase, toMessageKind, toMessageSummary } from "./webui-helpers.ts";
import { validateMessagePartsMedia } from "./workspace-media.ts";

export async function sendMessage(
	lifecycle: TsukaimaLifecycle,
	input: {
		mode?: MessageDeliveryMode;
		parts?: readonly MessagePart[];
		references?: readonly { messageId?: string | undefined; sessionId: string }[];
		sessionId: string;
		target: "channel" | "tsukaima";
		text: string;
	},
): Promise<MessageSummary> {
	const database = requireDatabase(lifecycle);
	const [session] = await database
		.select({ chat: chatObjects, session: conversations })
		.from(conversations)
		.innerJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
		.where(eq(conversations.id, input.sessionId))
		.limit(1);
	if (session === undefined) throw new Error("Session not found");
	if (session.session.status !== "active") throw new Error("Session is archived");
	if (session.chat.status !== "active") throw new Error("Chat object is archived");
	const text = input.text.trim();
	if (text.length === 0) throw new Error("Message is empty");
	const parts: MessagePart[] =
		input.parts !== undefined && input.parts.length > 0
			? [...input.parts]
			: [{ text, type: "text" }];
	const id = randomUUID();
	const now = new Date().toISOString();
	if (input.target === "channel") {
		if (input.parts !== undefined && input.parts.length > 0) {
			await validateMessagePartsMedia(lifecycle.media, input.parts);
		}
		if (session.chat.kind !== "private" && session.chat.kind !== "group") {
			throw new Error("This chat has no external channel");
		}
		const platformConversationId = session.chat.platformConversationId;
		const channelId = session.chat.channelId;
		if (platformConversationId === null) {
			throw new Error("External chat has no destination id");
		}
		if (channelId === null) {
			throw new Error("External chat has no channel");
		}
		const channelKind = lifecycle.channels.get(channelId)?.kind;
		const runs = lifecycle.conversationRuns;
		const activeAnchor = await runs.activeAnchor(session.session.id);
		const seq = await runs.allocateSeq(session.session.id);
		await database.insert(messages).values({
			chatObjectId: session.chat.id,
			contentText: text,
			conversationId: session.session.id,
			deliveryStatus: "pending",
			direction: "outbound",
			id,
			ingestedAt: now,
			kind: toMessageKind(channelKind),
			occurredAt: now,
			partsJson: JSON.stringify(parts),
			...(activeAnchor === undefined
				? {}
				: { runId: activeAnchor.runId, segmentIndex: activeAnchor.segmentIndex }),
			senderDisplayName: "WebUI admin",
			senderExternalId: "webui-admin",
			seq,
			updatedAt: now,
		});
		try {
			const result = await lifecycle.channels.send(
				channelId,
				session.chat.kind,
				platformConversationId,
				parts,
			);
			const platformMessageId = result.platformMessageId ?? null;
			await database
				.update(messages)
				.set({ deliveryStatus: "sent", platformMessageId, updatedAt: new Date().toISOString() })
				.where(eq(messages.id, id));
			await lifecycle.writeAudit({
				action: "message.send-channel",
				payload: {
					chatKind: session.chat.kind,
					platformConversationId: session.chat.platformConversationId,
				},
				result: "ok",
				targetId: session.session.id,
				targetKind: "session",
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const deliveryStatus = /timeout/i.test(message) ? "uncertain" : "failed";
			await database
				.update(messages)
				.set({ deliveryStatus, updatedAt: new Date().toISOString() })
				.where(eq(messages.id, id));
			await lifecycle.writeAudit({
				action: "message.send-channel",
				payload: {
					chatKind: session.chat.kind,
					platformConversationId: session.chat.platformConversationId,
				},
				reason: message,
				result: "failed",
				targetId: session.session.id,
				targetKind: "session",
			});
		}
		const [saved] = await database.select().from(messages).where(eq(messages.id, id)).limit(1);
		if (saved === undefined) throw new Error("Failed to persist outbound message");
		const labels = await loadMentionLabels(
			database,
			[{ conversationId: session.session.id, platformAccountId: channelId }],
			collectMentionIds(text),
		);
		return toMessageSummary(saved, mentionLabelsForConversation(labels, saved.conversationId));
	}

	const sent = await lifecycle.sessionMessaging.sendAgentMessage({
		...(input.mode === undefined ? {} : { deliveryMode: input.mode }),
		...(input.parts !== undefined && input.parts.length > 0 ? { parts } : {}),
		...(input.references === undefined ? {} : { references: input.references }),
		sessionId: session.session.id,
		source: "webui",
		text,
	});
	const [saved] = await database
		.select()
		.from(messages)
		.where(eq(messages.id, sent.messageId))
		.limit(1);
	if (saved === undefined) throw new Error("Failed to persist message");
	const labels = await loadMentionLabels(
		database,
		session.session.channelId === null
			? []
			: [
					{
						conversationId: session.session.id,
						platformAccountId: session.session.channelId,
					},
				],
		collectMentionIds(text),
	);
	return toMessageSummary(saved, mentionLabelsForConversation(labels, saved.conversationId));
}
