import type { ToolResult } from "@tsukaima/sdk";

interface CurrentChatToolContext {
	readonly chatKind?: string;
	readonly platformConversationId?: string;
}

const CURRENT_CHAT_DELIVERY_NOTE =
	"Delivered to the current chat. Your final assistant response will ALSO be sent to this chat unless you reply with TSUKAIMA_LURK. Do not write a status report (such as '已发送' or '已发给她了'); output TSUKAIMA_LURK if nothing new needs to be said to the user.";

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

/** Format the JSON result of `send` / `sendForward`, annotating current-chat deliveries. */
export function formatSendToolResult(
	method: string,
	input: unknown,
	toolContext: CurrentChatToolContext,
	result: unknown,
): ToolResult {
	if (
		(method === "send" || method === "sendForward") &&
		isCurrentChatSend(input, toolContext) &&
		typeof result === "object" &&
		result !== null
	) {
		return {
			content: [
				{
					text: JSON.stringify({
						...result,
						deliveredToCurrentChat: true,
						note: CURRENT_CHAT_DELIVERY_NOTE,
					}),
					type: "text",
				},
			],
		};
	}
	return {
		content: [{ text: JSON.stringify(result ?? null), type: "text" }],
	};
}
