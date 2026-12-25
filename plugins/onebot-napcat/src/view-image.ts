import type { MessagePart } from "@tsukaima/contracts";
import {
	isMediaScopedToConversation,
	type OutboundTarget,
	type PluginConversationsApi,
	type PluginMediaApi,
} from "@tsukaima/sdk";
import type { OneBotActionActor } from "./actions.ts";
import type { OneBotChannelAdapter } from "./adapter.ts";
import { cleanMessageId } from "./message-ref.ts";

/** Hard cap for image bytes returned inside a tool result (base64 expands them ~4/3). */
export const MAX_VIEW_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ViewedOneBotImageResult {
	readonly data: string;
	readonly mediaId?: string;
	readonly mimeType: string;
	readonly partType: "image" | "sticker";
	readonly platformMessageId?: string;
	readonly previewText?: string;
	readonly sha256?: string;
	readonly sizeBytes: number;
}

const toIdString = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
};

const pickMessageId = (
	record: Record<string, unknown>,
	keys: readonly string[],
): string | undefined => {
	for (const key of keys) {
		const raw = toIdString(record[key]);
		if (raw !== undefined) return cleanMessageId(raw);
	}
	return undefined;
};

export interface ViewOneBotImageDeps {
	readonly actor: OneBotActionActor;
	readonly adapter: OneBotChannelAdapter;
	readonly asTarget: (
		value: unknown,
		rootInput?: Record<string, unknown>,
		actor?: OneBotActionActor,
	) => OutboundTarget;
	readonly conversations: PluginConversationsApi | undefined;
	readonly crossChatDenial: (
		target: OutboundTarget,
		actor: OneBotActionActor,
	) => Promise<string | undefined>;
	readonly input: Record<string, unknown>;
	readonly isCrossChat: (target: OutboundTarget, actor: OneBotActionActor) => boolean;
	readonly media: PluginMediaApi | undefined;
}

export async function viewOneBotImage(deps: ViewOneBotImageDeps): Promise<ViewedOneBotImageResult> {
	const { actor, adapter, asTarget, conversations, crossChatDenial, input, isCrossChat, media } =
		deps;
	const channel = adapter.channel;
	if (channel === undefined) throw new Error("channel-unavailable");
	if (conversations === undefined) throw new Error("image-scope-unavailable");
	const requestedMessageId = pickMessageId(input, ["messageId", "message_id", "platformMessageId"]);
	const requestedMediaId = toIdString(input.mediaId ?? input.media_id);
	const requestedSha = toIdString(input.sha256);
	const requestedFile = toIdString(input.file ?? input.channelRef ?? input.url ?? input.sourceUrl);
	const hasExplicitReference =
		requestedMediaId !== undefined || requestedSha !== undefined || requestedFile !== undefined;
	// Every lookup is scoped to the current conversation, or to an explicitly authorized
	// cross-chat target. Arbitrary media ids/URLs are never resolved without a message
	// reference in that scope, except media a tool stored for this very conversation.
	const scopeIds: string[] = [];
	if (actor.conversationId !== undefined) scopeIds.push(actor.conversationId);
	if (input.target !== undefined) {
		let target: OutboundTarget;
		try {
			target = asTarget(input.target, input, actor);
		} catch {
			throw new Error("cross-chat-target-invalid");
		}
		if (isCrossChat(target, actor)) {
			const denial = await crossChatDenial(target, actor);
			if (denial !== undefined) throw new Error(denial);
			const match = (await conversations.list()).find(
				(entry) =>
					entry.kind === target.kind &&
					entry.platformConversationId === target.platformConversationId,
			);
			if (match === undefined) throw new Error("cross-chat-target-unknown");
			if (!scopeIds.includes(match.id)) scopeIds.push(match.id);
		}
	}
	if (scopeIds.length === 0) throw new Error("image-scope-unavailable");
	const scopedMessages: readonly {
		readonly id: string;
		readonly parts?: readonly MessagePart[];
		readonly platformMessageId?: string | null;
	}[] = (
		await Promise.all(
			scopeIds.map((conversationId) => conversations.recentMessages(conversationId, 50)),
		)
	)
		.flat()
		.toReversed();
	const referenceMatches = (part: Extract<MessagePart, { type: "image" | "sticker" }>): boolean => {
		if (requestedMediaId !== undefined && part.mediaId === requestedMediaId) return true;
		if (requestedSha !== undefined && part.sha256 === requestedSha) return true;
		if (requestedFile !== undefined) {
			return part.channelRef === requestedFile || part.sourceUrl === requestedFile;
		}
		return false;
	};
	const messageMatches = (message: (typeof scopedMessages)[number]): boolean =>
		requestedMessageId === undefined ||
		message.platformMessageId === requestedMessageId ||
		message.id === requestedMessageId;
	let resolvedPart: Extract<MessagePart, { type: "image" | "sticker" }> | undefined;
	let resolvedPlatformMessageId = requestedMessageId;
	for (const message of scopedMessages) {
		if (!messageMatches(message)) continue;
		const candidates = (message.parts ?? []).filter(
			(part): part is Extract<MessagePart, { type: "image" | "sticker" }> =>
				part.type === "image" || part.type === "sticker",
		);
		const imagePart = hasExplicitReference ? candidates.find(referenceMatches) : candidates[0];
		if (imagePart === undefined) continue;
		resolvedPart = imagePart;
		resolvedPlatformMessageId = message.platformMessageId ?? message.id;
		break;
	}
	if (resolvedPart === undefined && media !== undefined && requestedMessageId === undefined) {
		const record =
			requestedMediaId !== undefined
				? await media.findById(requestedMediaId)
				: requestedSha !== undefined
					? await media.findBySha(requestedSha)
					: undefined;
		if (
			record !== undefined &&
			(record.kind === "image" || record.kind === "sticker") &&
			scopeIds.some((conversationId) => isMediaScopedToConversation(record, conversationId))
		) {
			resolvedPart = {
				mediaId: record.id,
				mimeType: record.mimeType,
				sha256: record.sha256,
				type: record.kind,
			};
		}
	}
	if (resolvedPart === undefined && hasExplicitReference) {
		throw new Error(
			"Requested image is not referenced by a message in this conversation; pass a recent [msg:<id>], mediaId, or sha256 from this chat",
		);
	}

	const mediaId = resolvedPart?.mediaId;
	const sha256 = resolvedPart?.sha256;
	const mimeType = resolvedPart?.mimeType ?? "image/png";
	const partType = resolvedPart?.type ?? "image";

	if (media !== undefined && (mediaId !== undefined || sha256 !== undefined)) {
		const record =
			mediaId !== undefined
				? await media.findById(mediaId)
				: sha256 !== undefined
					? await media.findBySha(sha256)
					: undefined;
		if (record !== undefined) {
			const bytes = await media.readBytes(record.id);
			if (bytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
				throw new Error("Image exceeds the viewImage size cap");
			}
			return {
				data: Buffer.from(bytes).toString("base64"),
				mediaId: record.id,
				mimeType: record.mimeType || mimeType,
				partType,
				...(resolvedPlatformMessageId === undefined
					? {}
					: { platformMessageId: resolvedPlatformMessageId }),
				...(resolvedPart?.previewText === undefined
					? {}
					: { previewText: resolvedPart.previewText }),
				sha256: record.sha256,
				sizeBytes: bytes.byteLength,
			};
		}
	}

	if (resolvedPart !== undefined) {
		const bytes = await channel.fetchMedia(resolvedPart);
		if (bytes !== undefined) {
			if (bytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
				throw new Error("Image exceeds the viewImage size cap");
			}
			return {
				data: Buffer.from(bytes).toString("base64"),
				...(resolvedPart.mediaId === undefined ? {} : { mediaId: resolvedPart.mediaId }),
				mimeType: resolvedPart.mimeType ?? mimeType,
				partType: resolvedPart.type,
				...(resolvedPlatformMessageId === undefined
					? {}
					: { platformMessageId: resolvedPlatformMessageId }),
				...(resolvedPart.previewText === undefined
					? {}
					: { previewText: resolvedPart.previewText }),
				...(resolvedPart.sha256 === undefined ? {} : { sha256: resolvedPart.sha256 }),
				sizeBytes: bytes.byteLength,
			};
		}
	}
	throw new Error(
		"Requested image or sticker could not be resolved; pass a recent [msg:<id>], mediaId, or sha256 from this chat",
	);
}
