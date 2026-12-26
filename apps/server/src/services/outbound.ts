import { randomUUID } from "node:crypto";
import { and, desc, eq, or } from "drizzle-orm";
import {
	messagePartsText,
	messagePartSchema,
	type ConversationPolicy,
	type MessageEnvelope,
	type MessagePart,
} from "@tsukaima/contracts";
import { resolveOutboundEmojiPolicy, sanitizeOutboundEmojiParts } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	identities,
	messages,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	hasPermission,
	type AuditEntry,
	type OutboundTarget,
	type PluginOutboundApi,
	type PluginOutboundConversationSendInput,
	type PluginOutboundInteractionInput,
	type PluginOutboundSendInput,
	type SendResult,
} from "@tsukaima/sdk";
import { previewText, type Logger } from "../logging.ts";
import type { ChannelRegistry } from "./channel-registry.ts";
import type { ConversationRouter } from "./conversation-router.ts";
import type { ConversationRunService } from "./conversation-runs.ts";
import type { HookBus } from "./hook-bus.ts";

export interface OutboundServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void>;
	readonly channels: ChannelRegistry;
	readonly database: () => TsukaimaDatabase | undefined;
	/**
	 * Resolve the effective conversation policy for a domain session so the outbound Unicode emoji
	 * guardrail honors `pacing.emojiPolicy`. Without it, IM conversations default to `"forbid"`.
	 */
	readonly effectivePolicy?: (sessionId: string) => Promise<ConversationPolicy | undefined>;
	readonly hooks?: HookBus;
	readonly logger: Logger;
	/**
	 * Report a successful channel send to the reply dispatcher, so a final answer repeating the
	 * text a tool already posted is not delivered twice.
	 */
	readonly onDirectSend?: (durableConversationId: string, text: string) => void;
	readonly onToolSend?: (input: {
		readonly durableConversationId: string;
		readonly hasMedia: boolean;
		readonly parts: readonly MessagePart[];
		readonly pluginId: string;
		readonly sessionId: string;
		readonly text: string;
	}) => void;
	readonly router: () => ConversationRouter;
	readonly runs?: (() => ConversationRunService | undefined) | undefined;
	/** Run a send on the target conversation's outbound lane, behind pending replies. */
	readonly runOnOutboundLane?: <T>(conversationId: string, task: () => Promise<T>) => Promise<T>;
}

interface ResolvedConversation {
	readonly channelId: string | null;
	readonly chatKind: string;
	readonly chatObjectId: string;
	readonly durableConversationId: string;
	readonly platformConversationId: string | null;
	readonly sessionId: string;
}

const isExternalChatKind = (kind: string): kind is "private" | "group" =>
	kind === "private" || kind === "group";

/**
 * Host-owned outbound path for plugin-initiated channel actions. A plugin that sends directly
 * through its adapter leaves no durable trace, so the WebUI transcript and later turns never see
 * the message. Everything here lands in the same `messages` rows the reply dispatcher writes.
 */
export class OutboundService {
	readonly #audit: ((entry: AuditEntry) => Promise<void>) | undefined;
	readonly #channels: ChannelRegistry;
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #effectivePolicy: OutboundServiceOptions["effectivePolicy"];
	readonly #hooks: HookBus | undefined;
	readonly #logger: Logger;
	readonly #onDirectSend: OutboundServiceOptions["onDirectSend"];
	readonly #onToolSend: OutboundServiceOptions["onToolSend"];
	readonly #runOnOutboundLane: OutboundServiceOptions["runOnOutboundLane"];
	readonly #router: () => ConversationRouter;
	readonly #runs: OutboundServiceOptions["runs"];

	constructor(options: OutboundServiceOptions) {
		this.#audit = options.audit;
		this.#channels = options.channels;
		this.#database = options.database;
		this.#effectivePolicy = options.effectivePolicy;
		this.#hooks = options.hooks;
		this.#logger = options.logger;
		this.#onDirectSend = options.onDirectSend;
		this.#onToolSend = options.onToolSend;
		this.#runOnOutboundLane = options.runOnOutboundLane;
		this.#router = options.router;
		this.#runs = options.runs;
	}

	/** Absent without a channel permission, so plugins cannot reach the outbound path unauthorised. */
	forPlugin(pluginId: string, permissions: readonly string[]): PluginOutboundApi | undefined {
		const canSend = hasPermission(permissions, "channel.send");
		const canInteract = hasPermission(permissions, "channel.interact");
		if (!canSend && !canInteract) return undefined;
		return {
			send: async (input) => {
				if (!canSend) throw new Error(`Plugin ${pluginId} cannot send to channels`);
				return await this.send(pluginId, input);
			},
			sendToConversation: async (input) => {
				if (!canSend) throw new Error(`Plugin ${pluginId} cannot send to channels`);
				return await this.sendToConversation(pluginId, input);
			},
			recordInteraction: async (input) => {
				if (!canInteract) throw new Error(`Plugin ${pluginId} cannot interact with channels`);
				await this.recordInteraction(pluginId, input);
			},
		};
	}

	async send(pluginId: string, input: PluginOutboundSendInput): Promise<SendResult> {
		const { target } = input;
		const adapter = this.#channels.get(target.channelId);
		if (adapter === undefined) {
			throw new Error(`Channel ${target.channelId} is not registered`);
		}
		const resolved = await this.#resolve(target);
		const run = () => this.#sendResolved(pluginId, input, resolved, adapter.kind);
		// Order the send behind replies already queued for this conversation, while a cross-chat
		// send still resolves to, and queues on, the target conversation's own lane.
		return this.#runOnOutboundLane === undefined
			? run()
			: await this.#runOnOutboundLane(resolved.durableConversationId, run);
	}

	/**
	 * Immediate send addressed by durable conversation. Works for external chats (over their
	 * channel) and WebUI sessions (persisted and pushed live), always on the conversation's
	 * outbound lane so stickers and files keep their place relative to replies.
	 */
	async sendToConversation(
		pluginId: string,
		input: PluginOutboundConversationSendInput,
	): Promise<SendResult> {
		const session = await this.#resolveConversation(input.conversationId);
		const run = () => this.#sendToConversationNow(pluginId, input, session);
		return this.#runOnOutboundLane === undefined
			? run()
			: await this.#runOnOutboundLane(session.durableConversationId, run);
	}

	async #sendToConversationNow(
		pluginId: string,
		input: PluginOutboundConversationSendInput,
		session: ResolvedConversation,
	): Promise<SendResult> {
		const database = this.#requireDatabase();
		const chatKind = isExternalChatKind(session.chatKind) ? session.chatKind : undefined;
		const external = chatKind !== undefined;
		const adapter =
			external && session.channelId !== null ? this.#channels.get(session.channelId) : undefined;
		if (external && (session.channelId === null || session.platformConversationId === null)) {
			throw new Error("External chat has no destination");
		}
		if (external && adapter === undefined) {
			throw new Error(`Channel ${session.channelId} is not registered`);
		}
		const transformedParts = await this.#transformParts(input.parts, {
			channelId: session.channelId,
			chatKind: session.chatKind,
			chatObjectId: session.chatObjectId,
			conversationId: session.durableConversationId,
			sessionId: session.sessionId,
		});
		const parts = await this.#applyEmojiGuard(
			transformedParts,
			session.chatKind,
			session.sessionId,
		);
		if (parts.length === 0) {
			this.#logger.info("plugin conversation send suppressed: emoji-only payload", {
				conversationId: session.sessionId,
				pluginId,
			});
			return {};
		}
		const now = new Date().toISOString();
		const id = randomUUID();
		const durableEntryId = `outbound:${id}`;
		const runs = this.#runs?.();
		const anchor = await runs?.activeAnchor(session.sessionId);
		const seq = (await runs?.allocateSeq(session.sessionId)) ?? 0;
		const text = messagePartsText(parts);
		const chatText = parts
			.filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		await database.insert(messages).values({
			chatObjectId: session.chatObjectId,
			contentText: text || null,
			conversationId: session.sessionId,
			deliveryStatus: external ? "pending" : "sent",
			direction: "outbound",
			durableEntryId,
			id,
			ingestedAt: now,
			kind: external ? (adapter?.kind ?? "plugin") : session.chatKind,
			occurredAt: now,
			partsJson: JSON.stringify(parts),
			...(anchor === undefined ? {} : { runId: anchor.runId, segmentIndex: anchor.segmentIndex }),
			seq,
			senderDisplayName: "Tsukaima",
			senderExternalId: "tsukaima",
			updatedAt: now,
		});
		if (anchor !== undefined && runs !== undefined) {
			await runs.splitSegmentForOutbound({
				conversationId: session.sessionId,
				finalMessageId: id,
			});
		}
		const recordEmission = () => {
			// Only real chat text counts as a direct send; a sticker/media-only part renders as
			// placeholder text and must never block narration or the final reply.
			if (chatText.trim().length > 0) this.#onDirectSend?.(session.durableConversationId, chatText);
			this.#onToolSend?.({
				durableConversationId: session.durableConversationId,
				hasMedia: parts.some((part) => part.type !== "text" && part.type !== "mention"),
				parts,
				pluginId,
				sessionId: session.sessionId,
				text,
			});
		};
		if (!external) {
			await this.#touch(session.chatObjectId, session.sessionId);
			recordEmission();
			// A WebUI session has no channel event, so notify the transcript directly.
			this.#hooks?.emitDetached("after.reply", {
				channelId: null,
				chatObjectId: session.chatObjectId,
				deliveryStatus: "sent",
				entryId: durableEntryId,
				text,
				sessionId: session.sessionId,
			});
			this.#logger.debug("plugin conversation send recorded", {
				conversationId: session.sessionId,
				messageId: id,
				pluginId,
				preview: previewText(text),
			});
			return {};
		}
		const channelId = session.channelId;
		const platformConversationId = session.platformConversationId;
		if (channelId === null || platformConversationId === null || chatKind === undefined) {
			throw new Error("External chat has no destination");
		}
		try {
			const result = await this.#channels.send(
				channelId,
				chatKind,
				platformConversationId,
				parts,
				input.options,
			);
			await database
				.update(messages)
				.set({
					deliveryStatus: "sent",
					...(result.platformMessageId === undefined
						? {}
						: { platformMessageId: result.platformMessageId }),
					updatedAt: new Date().toISOString(),
				})
				.where(eq(messages.id, id));
			if (result.degradedMedia !== undefined && result.degradedMedia.length > 0) {
				this.#logger.warn("plugin outbound send degraded media", {
					conversationId: session.sessionId,
					degradedMedia: result.degradedMedia,
					messageId: id,
					pluginId,
					targetKind: chatKind,
				});
			}
			await this.#touch(session.chatObjectId, session.sessionId);
			recordEmission();
			this.#notify({
				channelId,
				chatObjectId: session.chatObjectId,
				messageId: id,
				sessionId: session.sessionId,
			});
			return result;
		} catch (error) {
			await database
				.update(messages)
				.set({ deliveryStatus: "failed", updatedAt: new Date().toISOString() })
				.where(eq(messages.id, id));
			await this.#touch(session.chatObjectId, session.sessionId);
			this.#logger.warn("plugin conversation send failed", {
				conversationId: session.sessionId,
				messageId: id,
				pluginId,
				reason: error instanceof Error ? error.message : String(error),
			});
			await this.#audit?.({
				action: "channel.outbound-send",
				actorId: pluginId,
				actorKind: "plugin",
				payload: { conversationId: session.sessionId, messageId: id },
				reason: error instanceof Error ? error.message : String(error),
				result: "failed",
				targetId: session.sessionId,
				targetKind: "session",
			});
			throw error;
		}
	}

	async #transformParts(
		parts: readonly MessagePart[],
		context: {
			readonly channelId?: string | null;
			readonly chatKind?: string | null;
			readonly chatObjectId?: string | null;
			readonly conversationId: string;
			readonly sessionId?: string;
		},
	): Promise<readonly MessagePart[]> {
		if (this.#hooks === undefined || !parts.some((part) => part.type === "text")) {
			return parts;
		}
		try {
			const fullText = messagePartsText(parts);
			const result = await this.#hooks.transform("reply.transform", {
				channelId: context.channelId ?? null,
				chatKind: context.chatKind ?? null,
				chatObjectId: context.chatObjectId ?? null,
				conversationId: context.conversationId,
				parts,
				sessionId: context.sessionId ?? context.conversationId,
				text: fullText,
			});
			if (typeof result === "object" && result !== null && "parts" in result) {
				const candidate = (result as { readonly parts?: unknown }).parts;
				const parsed = messagePartSchema.array().safeParse(candidate);
				if (parsed.success && parsed.data.length > 0) {
					return parsed.data;
				}
			}
		} catch (error) {
			this.#logger.debug("outbound reply transform failed; using original parts", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return parts;
	}

	/**
	 * Deterministically enforce the conversation's outbound Unicode emoji policy on a send.
	 * Non-text parts (image/sticker/audio/video/file) pass through completely untouched; only
	 * text parts are stripped, and an emoji-only text part is dropped. When nothing remains the
	 * caller suppresses the send instead of posting an empty message.
	 */
	async #applyEmojiGuard(
		parts: readonly MessagePart[],
		chatKind: string,
		sessionId: string,
	): Promise<readonly MessagePart[]> {
		let emojiPolicy = resolveOutboundEmojiPolicy(chatKind);
		if (this.#effectivePolicy !== undefined) {
			try {
				const policy = await this.#effectivePolicy(sessionId);
				emojiPolicy = resolveOutboundEmojiPolicy(chatKind, policy?.pacing.emojiPolicy);
			} catch (error) {
				this.#logger.debug("outbound emoji policy lookup failed; defaulting to forbid", {
					conversationId: sessionId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		const result = sanitizeOutboundEmojiParts(parts, { policy: emojiPolicy });
		if (result.hadEmoji) {
			this.#logger.debug("outbound unicode emoji stripped from channel send", {
				becameEmpty: result.becameEmpty,
				conversationId: sessionId,
				removedCount: result.removedCount,
			});
		}
		return result.parts;
	}

	async #sendResolved(
		pluginId: string,
		input: PluginOutboundSendInput,
		resolved: { chatObjectId: string; durableConversationId: string; sessionId: string },
		kind: string,
	): Promise<SendResult> {
		const database = this.#requireDatabase();
		const { target } = input;
		const transformedParts = await this.#transformParts(input.parts, {
			channelId: target.channelId,
			chatKind: target.kind,
			chatObjectId: resolved.chatObjectId,
			conversationId: resolved.durableConversationId,
			sessionId: resolved.sessionId,
		});
		const parts = await this.#applyEmojiGuard(transformedParts, kind, resolved.sessionId);
		if (parts.length === 0) {
			this.#logger.info("plugin outbound send suppressed: emoji-only payload", {
				conversationId: resolved.sessionId,
				pluginId,
				targetKind: target.kind,
			});
			return {};
		}
		// A tool send from another conversation (cross-chat `onebot-napcat.send`) is recorded in
		// the target transcript, but it must never mark the target's active turn as already
		// shown: the reply to that turn is unrelated to this message.
		const originMatches =
			input.originConversationId === undefined ||
			input.originConversationId === resolved.durableConversationId;
		const now = new Date().toISOString();
		const id = randomUUID();
		const text = messagePartsText(parts);
		const runs = this.#runs?.();
		const anchor = await runs?.activeAnchor(resolved.sessionId);
		const seq = (await runs?.allocateSeq(resolved.sessionId)) ?? 0;
		const chatText = parts
			.filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		await database.insert(messages).values({
			chatObjectId: resolved.chatObjectId,
			contentText: text || null,
			conversationId: resolved.sessionId,
			direction: "outbound",
			deliveryStatus: "pending",
			id,
			ingestedAt: now,
			kind,
			occurredAt: now,
			partsJson: JSON.stringify(parts),
			...(anchor === undefined ? {} : { runId: anchor.runId, segmentIndex: anchor.segmentIndex }),
			seq,
			senderDisplayName: "Tsukaima",
			senderExternalId: "tsukaima",
			updatedAt: now,
		});
		if (originMatches && anchor !== undefined && runs !== undefined) {
			await runs.splitSegmentForOutbound({
				conversationId: resolved.sessionId,
				finalMessageId: id,
			});
		}
		this.#logger.debug("plugin outbound send recorded", {
			conversationId: resolved.sessionId,
			messageId: id,
			pluginId,
			preview: previewText(text),
			targetKind: target.kind,
		});
		try {
			const result = await this.#channels.send(
				target.channelId,
				target.kind,
				target.platformConversationId,
				parts,
				input.options,
			);
			await database
				.update(messages)
				.set({
					deliveryStatus: "sent",
					...(result.platformMessageId === undefined
						? {}
						: { platformMessageId: result.platformMessageId }),
					updatedAt: new Date().toISOString(),
				})
				.where(eq(messages.id, id));
			if (result.degradedMedia !== undefined && result.degradedMedia.length > 0) {
				this.#logger.warn("plugin outbound send degraded media", {
					conversationId: resolved.sessionId,
					degradedMedia: result.degradedMedia,
					messageId: id,
					pluginId,
					targetKind: target.kind,
				});
			}
			if (originMatches && chatText.trim().length > 0) {
				this.#onDirectSend?.(resolved.durableConversationId, chatText);
			}
			await this.#touch(resolved.chatObjectId, resolved.sessionId);
			this.#notify({ channelId: target.channelId, ...resolved, messageId: id });
			if (originMatches) {
				this.#onToolSend?.({
					durableConversationId: resolved.durableConversationId,
					hasMedia: parts.some((part) => part.type !== "text" && part.type !== "mention"),
					parts,
					pluginId,
					sessionId: resolved.sessionId,
					text,
				});
			}
			return result;
		} catch (error) {
			await database
				.update(messages)
				.set({ deliveryStatus: "failed", updatedAt: new Date().toISOString() })
				.where(eq(messages.id, id));
			await this.#touch(resolved.chatObjectId, resolved.sessionId);
			this.#logger.warn("plugin outbound send failed", {
				conversationId: resolved.sessionId,
				messageId: id,
				pluginId,
				reason: error instanceof Error ? error.message : String(error),
			});
			await this.#audit?.({
				action: "channel.outbound-send",
				actorId: pluginId,
				actorKind: "plugin",
				payload: { conversationId: resolved.sessionId, messageId: id },
				reason: error instanceof Error ? error.message : String(error),
				result: "failed",
				targetId: resolved.sessionId,
				targetKind: "session",
			});
			throw error;
		}
	}

	/**
	 * Persist an interaction the plugin already performed on the platform (a poke, a forward
	 * bundle) so it appears in the transcript next to inbound notices.
	 */
	async recordInteraction(pluginId: string, input: PluginOutboundInteractionInput): Promise<void> {
		const database = this.#requireDatabase();
		const adapter = this.#channels.get(input.target.channelId);
		const resolved = await this.#resolve(input.target);
		const now = new Date().toISOString();
		const id = randomUUID();
		const nativeType = input.nativeType ?? "notice:interaction";
		const parts: MessagePart[] = [{ nativeType, summary: input.summary, type: "channel-native" }];
		const runs = this.#runs?.();
		const anchor = await runs?.activeAnchor(resolved.sessionId);
		const seq = (await runs?.allocateSeq(resolved.sessionId)) ?? 0;
		await database.insert(messages).values({
			chatObjectId: resolved.chatObjectId,
			contentText: input.summary,
			conversationId: resolved.sessionId,
			direction: "system",
			deliveryStatus: "sent",
			id,
			ingestedAt: now,
			kind: "notice",
			occurredAt: now,
			partsJson: JSON.stringify(parts),
			...(anchor === undefined ? {} : { runId: anchor.runId, segmentIndex: anchor.segmentIndex }),
			seq,
			senderDisplayName: "Tsukaima",
			senderExternalId: "tsukaima",
			updatedAt: now,
		});
		await this.#touch(resolved.chatObjectId, resolved.sessionId);
		this.#notify({ channelId: input.target.channelId, ...resolved, messageId: id });
		this.#logger.debug("plugin channel interaction recorded", {
			conversationId: resolved.sessionId,
			kind: adapter?.kind ?? "plugin",
			messageId: id,
			nativeType,
			pluginId,
		});
	}

	#requireDatabase(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	async #touch(chatObjectId: string, sessionId: string): Promise<void> {
		const database = this.#requireDatabase();
		const now = new Date().toISOString();
		await Promise.all([
			database.update(chatObjects).set({ updatedAt: now }).where(eq(chatObjects.id, chatObjectId)),
			database.update(conversations).set({ updatedAt: now }).where(eq(conversations.id, sessionId)),
		]);
	}

	async #resolveConversation(durableConversationId: string): Promise<ResolvedConversation> {
		const database = this.#requireDatabase();
		const [row] = await database
			.select({
				channelId: chatObjects.channelId,
				chatKind: chatObjects.kind,
				chatObjectId: chatObjects.id,
				durableConversationId: conversations.durableConversationId,
				platformConversationId: chatObjects.platformConversationId,
				sessionId: conversations.id,
			})
			.from(conversations)
			.innerJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
			.where(
				or(
					eq(conversations.durableConversationId, durableConversationId),
					eq(conversations.id, durableConversationId),
				),
			)
			.orderBy(desc(conversations.updatedAt))
			.limit(1);
		if (row === undefined) {
			throw new Error(`Conversation ${durableConversationId} has no domain session`);
		}
		return row;
	}

	async #resolve(target: OutboundTarget): Promise<{
		chatObjectId: string;
		durableConversationId: string;
		sessionId: string;
	}> {
		if (target.kind !== "private" && target.kind !== "group") {
			throw new Error(`Outbound recording does not support ${target.kind} targets`);
		}
		const conversationKey: MessageEnvelope["conversationKey"] =
			target.kind === "group"
				? { groupId: target.platformConversationId, kind: "group" }
				: { kind: "private", peerId: target.platformConversationId };
		const displayName = await this.#displayName(target);
		const recipient = await this.#router().resolveSession(
			{ channelId: target.channelId, conversationKey },
			displayName,
		);
		return {
			chatObjectId: recipient.chatObjectId,
			durableConversationId: recipient.durableConversationId,
			sessionId: recipient.sessionId,
		};
	}

	/** Prefer the identity display name; the platform id keeps an unknown peer readable. */
	async #displayName(target: OutboundTarget): Promise<string> {
		if (target.kind === "group") return `Group ${target.platformConversationId}`;
		const database = this.#database();
		const adapter = this.#channels.get(target.channelId);
		if (database === undefined || adapter === undefined) {
			return `Private ${target.platformConversationId}`;
		}
		const [row] = await database
			.select({ displayName: users.displayName })
			.from(identities)
			.innerJoin(users, eq(users.id, identities.canonicalUserId))
			.where(
				and(
					eq(identities.platform, adapter.kind),
					eq(identities.platformAccountId, target.channelId),
					eq(identities.externalId, target.platformConversationId),
					eq(identities.kind, "user"),
				),
			)
			.limit(1);
		return row?.displayName ?? `Private ${target.platformConversationId}`;
	}

	#notify(event: {
		channelId: string;
		chatObjectId: string;
		messageId: string;
		sessionId: string;
	}): void {
		this.#hooks?.emitDetached("message.received", {
			channelId: event.channelId,
			chatObjectId: event.chatObjectId,
			envelope: { id: event.messageId },
			sessionId: event.sessionId,
		});
	}
}
