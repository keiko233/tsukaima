import type { PluginConversationsApi } from "@tsukaima/sdk";

/** Strip optional `[msg:<id>]` or `msg:<id>` reference wrappers from model-supplied message IDs. */
export const cleanMessageId = (value: string): string => {
	const match = /^\[?msg:([^\]]+)\]?$/iu.exec(value.trim());
	return match?.[1]?.trim() ?? value.trim();
};

/**
 * Resolve a model-supplied message reference (`[msg:<id>]`, platform message id, or internal
 * conversation message id from `chat_history`) to a platform message id for OneBot actions.
 */
export async function resolvePlatformMessageId(
	rawId: string | undefined,
	conversations: PluginConversationsApi | undefined,
	conversationId: string | undefined,
): Promise<string | undefined> {
	if (rawId === undefined) return undefined;
	const cleaned = cleanMessageId(rawId);
	if (cleaned.length === 0 || /^\[?msg:\]?$/iu.test(cleaned)) return undefined;
	if (conversations === undefined || conversationId === undefined) {
		return cleaned;
	}
	try {
		const recent = await conversations.recentMessages(conversationId, 50);
		const match = recent.find((msg) => msg.id === cleaned || msg.platformMessageId === cleaned);
		if (match?.platformMessageId !== undefined && match.platformMessageId !== null) {
			const platformId = match.platformMessageId.trim();
			if (platformId.length > 0) return platformId;
		}
	} catch {
		// Best-effort lookup; keep the cleaned id when history is unavailable.
	}
	return cleaned;
}
