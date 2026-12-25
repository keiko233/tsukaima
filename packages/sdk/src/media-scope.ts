import type { PluginMediaRecord } from "./types.ts";

/**
 * Metadata that lets later tool calls of `conversationId` open the stored media by its id. The id
 * is the durable conversation id, the one a tool receives as `ToolInvocationContext.conversationId`.
 */
export function conversationMediaMetadata(conversationId: string): {
	readonly conversationId: string;
	readonly conversationIds: readonly string[];
} {
	return { conversationId, conversationIds: [conversationId] };
}

/**
 * True when a tool call or channel stored this media for `conversationId`. Media tools accept
 * such a record without a chat message that references it, so a file the bot produced or opened
 * itself never has to be posted to the chat before the bot can look at it. `conversationId` is the
 * durable conversation id.
 */
export function isMediaScopedToConversation(
	record: Pick<PluginMediaRecord, "metadata" | "source">,
	conversationId: string,
): boolean {
	if (record.source !== "generated" && record.source !== "channel") return false;
	const meta = record.metadata;
	if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return false;
	const bag = meta as Record<string, unknown>;
	if (bag.conversationId === conversationId) return true;
	return (
		Array.isArray(bag.conversationIds) && bag.conversationIds.some((id) => id === conversationId)
	);
}
