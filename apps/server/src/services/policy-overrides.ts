import { and, eq } from "drizzle-orm";
import type { PolicyOverriddenConversation } from "@tsukaima/contracts";
import { chatObjects, conversations, policies, type TsukaimaDatabase } from "@tsukaima/db";

export class PolicyConversationNotFoundError extends Error {
	constructor(conversationId: string) {
		super(`Conversation not found: ${conversationId}`);
		this.name = "PolicyConversationNotFoundError";
	}
}

export async function listOverriddenConversations(
	database: TsukaimaDatabase,
): Promise<PolicyOverriddenConversation[]> {
	const rows = await database
		.select({
			chatTitle: chatObjects.title,
			conversationId: conversations.id,
			sessionTitle: conversations.title,
		})
		.from(policies)
		.innerJoin(conversations, eq(conversations.id, policies.conversationId))
		.leftJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
		.where(and(eq(policies.scope, "conversation"), eq(policies.isActive, 1)));
	const byId = new Map<string, PolicyOverriddenConversation>();
	for (const row of rows) {
		if (byId.has(row.conversationId)) continue;
		const sessionTitle = row.sessionTitle?.trim();
		const chatTitle = row.chatTitle?.trim();
		const title =
			sessionTitle !== undefined && sessionTitle.length > 0
				? sessionTitle
				: chatTitle !== undefined && chatTitle.length > 0
					? chatTitle
					: row.conversationId;
		byId.set(row.conversationId, { conversationId: row.conversationId, title });
	}
	return [...byId.values()].toSorted(
		(a, b) => a.title.localeCompare(b.title) || a.conversationId.localeCompare(b.conversationId),
	);
}

/**
 * Deactivate any active conversation-scoped policy revision while keeping the full revision
 * history intact, so effective policy resolution falls back to the global (or built-in) policy.
 */
export function resetConversationPolicyRevision(
	database: TsukaimaDatabase,
	conversationId: string,
	now: string,
): { hadOverride: boolean } {
	return database.transaction((tx) => {
		const [session] = tx
			.select({ id: conversations.id })
			.from(conversations)
			.where(eq(conversations.id, conversationId))
			.limit(1)
			.all();
		if (session === undefined) {
			throw new PolicyConversationNotFoundError(conversationId);
		}
		const deactivated = tx
			.update(policies)
			.set({ isActive: 0, updatedAt: now })
			.where(
				and(
					eq(policies.scope, "conversation"),
					eq(policies.conversationId, conversationId),
					eq(policies.isActive, 1),
				),
			)
			.returning({ id: policies.id })
			.all();
		return { hadOverride: deactivated.length > 0 };
	});
}
