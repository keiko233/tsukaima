import type { ToolInvocationContext, ToolResult } from "@tsukaima/sdk";
import type { OneBotActionActor } from "./actions.ts";

interface CurrentChatToolContext {
	readonly chatKind?: string;
	readonly platformConversationId?: string;
}

const CURRENT_CHAT_DELIVERY_NOTE =
	"Delivered to the current chat. Your final assistant response will ALSO be sent to this chat unless you reply with TSUKAIMA_LURK. Do not write a status report (such as '已发送' or '已发给她了'); output TSUKAIMA_LURK if nothing new needs to be said to the user.";

const DEGRADED_MEDIA_NOTE =
	"WARNING: One or more media parts could not be resolved and were downgraded to '[<type> unavailable]' text placeholders (see degradedMedia). The actual media was NOT sent. Check the reason/path and retry with a valid mediaId or allowed local path, or inform the user honestly.";

const DEGRADED_MEDIA_CURRENT_CHAT_NOTE = `${DEGRADED_MEDIA_NOTE} Your final assistant response will also be sent to this chat unless you reply with TSUKAIMA_LURK.`;

/** True when `onebot-napcat.send` / `sendForward` targeted the conversation it was called from. */
export function isCurrentChatSend(input: unknown, toolContext: CurrentChatToolContext): boolean {
	if (toolContext.platformConversationId === undefined) return false;
	if (typeof input !== "object" || input === null) return true;
	const record = input as Record<string, unknown>;
	if (typeof record.target === "object" && record.target !== null) {
		const target = record.target as Record<string, unknown>;
		if (
			typeof target.platformConversationId === "string" &&
			target.platformConversationId.length > 0 &&
			target.platformConversationId !== toolContext.platformConversationId
		) {
			return false;
		}
		if (
			typeof target.kind === "string" &&
			target.kind.length > 0 &&
			toolContext.chatKind !== undefined &&
			target.kind !== toolContext.chatKind
		) {
			return false;
		}
		return true;
	}
	if (typeof record.groupId === "string" && record.groupId.length > 0) {
		return (
			toolContext.chatKind === "group" && record.groupId === toolContext.platformConversationId
		);
	}
	if (typeof record.userId === "string" && record.userId.length > 0) {
		return (
			toolContext.chatKind === "private" && record.userId === toolContext.platformConversationId
		);
	}
	return true;
}

/**
 * Format OneBot tool results, attaching ephemeral multimodal `images` blocks for `viewImage` and
 * `viewAvatar` and annotating current-chat deliveries on `send` / `sendForward`.
 */
export function formatSendToolResult(
	method: string,
	input: unknown,
	toolContext: CurrentChatToolContext,
	result: unknown,
): ToolResult {
	if (
		(method === "viewImage" || method === "viewAvatar") &&
		typeof result === "object" &&
		result !== null &&
		"data" in result &&
		typeof (result as { data?: unknown }).data === "string"
	) {
		const imageResult = result as {
			readonly data: string;
			readonly mimeType?: string;
		} & Record<string, unknown>;
		const { data, ...summary } = imageResult;
		return {
			content: [{ text: JSON.stringify(summary), type: "text" }],
			images: [
				{
					data,
					mimeType: imageResult.mimeType ?? "image/png",
				},
			],
		};
	}
	if (
		(method === "send" || method === "sendForward") &&
		typeof result === "object" &&
		result !== null
	) {
		const record = result as Record<string, unknown>;
		const hasDegradedMedia = Array.isArray(record.degradedMedia) && record.degradedMedia.length > 0;
		const isCurrentChat = isCurrentChatSend(input, toolContext);
		if (hasDegradedMedia) {
			return {
				content: [
					{
						text: JSON.stringify({
							...record,
							...(isCurrentChat ? { deliveredToCurrentChat: true } : {}),
							mediaDegraded: true,
							note: isCurrentChat ? DEGRADED_MEDIA_CURRENT_CHAT_NOTE : DEGRADED_MEDIA_NOTE,
						}),
						type: "text",
					},
				],
			};
		}
		if (isCurrentChat) {
			return {
				content: [
					{
						text: JSON.stringify({
							...record,
							deliveredToCurrentChat: true,
							note: CURRENT_CHAT_DELIVERY_NOTE,
						}),
						type: "text",
					},
				],
			};
		}
	}
	return {
		content: [{ text: JSON.stringify(result ?? null), type: "text" }],
	};
}

const NON_ONEBOT_CALLER_CHANNELS = new Set(["goal", "webui"]);

export function toOneBotToolActor(
	toolContext: ToolInvocationContext,
	defaultChannelId?: string,
): OneBotActionActor {
	const rawChannelId = toolContext.channelId;
	// Goal and WebUI sessions live on synthetic non-OneBot channels; forwarding them as the
	// actor's channelId makes outbound sends fail with "Channel goal is not registered".
	const useDefaultChannel =
		defaultChannelId !== undefined &&
		(rawChannelId === undefined ||
			toolContext.chatKind === "goal" ||
			NON_ONEBOT_CALLER_CHANNELS.has(rawChannelId));
	const channelId = useDefaultChannel ? defaultChannelId : rawChannelId;
	return {
		...(toolContext.userId === undefined ? {} : { actorId: toolContext.userId }),
		actorKind: "agent",
		...(channelId === undefined ? {} : { channelId }),
		...(toolContext.chatKind === undefined ? {} : { chatKind: toolContext.chatKind }),
		...(toolContext.conversationId === undefined
			? {}
			: { conversationId: toolContext.conversationId }),
		...(toolContext.platformConversationId === undefined
			? {}
			: { platformConversationId: toolContext.platformConversationId }),
		...(toolContext.senderPlatformId === undefined
			? {}
			: { senderPlatformId: toolContext.senderPlatformId }),
		...(toolContext.isAdmin === true ? { trustedAdmin: true } : {}),
	};
}
