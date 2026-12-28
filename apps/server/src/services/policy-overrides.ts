import { and, eq, isNull } from "drizzle-orm";
import type { PolicyOverriddenConversation } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	personaBindings,
	policies,
	type TsukaimaDatabase,
} from "@tsukaima/db";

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

export interface UnbindPersonaScopeInput {
	readonly chatKind?: "private" | "group" | undefined;
	readonly chatObjectId?: string | undefined;
	readonly conversationId?: string | undefined;
	readonly scope: "global" | "chat-kind" | "chat-object" | "conversation";
}

export function deactivatePersonaBindings(
	database: TsukaimaDatabase,
	input: UnbindPersonaScopeInput,
): { deactivatedIds: string[] } {
	if (input.scope === "chat-kind" && input.chatKind === undefined) {
		throw new Error("chatKind is required for a chat-kind unbind");
	}
	if (input.scope === "chat-object" && input.chatObjectId === undefined) {
		throw new Error("chatObjectId is required for a chat-object unbind");
	}
	if (input.scope === "conversation" && input.conversationId === undefined) {
		throw new Error("conversationId is required for a conversation unbind");
	}
	const scopeCondition =
		input.scope === "global"
			? eq(personaBindings.isGlobal, 1)
			: input.scope === "chat-kind"
				? and(
						eq(personaBindings.isGlobal, 0),
						eq(personaBindings.chatKind, input.chatKind ?? "private"),
						isNull(personaBindings.chatObjectId),
						isNull(personaBindings.conversationId),
					)
				: input.scope === "chat-object"
					? and(
							eq(personaBindings.isGlobal, 0),
							eq(personaBindings.chatObjectId, input.chatObjectId ?? ""),
						)
					: and(
							eq(personaBindings.isGlobal, 0),
							eq(personaBindings.conversationId, input.conversationId ?? ""),
						);
	return database.transaction((tx) => {
		const deactivated = tx
			.update(personaBindings)
			.set({ isActive: 0 })
			.where(and(eq(personaBindings.isActive, 1), scopeCondition))
			.returning({ id: personaBindings.id })
			.all();
		return { deactivatedIds: deactivated.map((row) => row.id) };
	});
}
