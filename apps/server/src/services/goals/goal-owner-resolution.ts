import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { identities, messages, users, type TsukaimaDatabase } from "@tsukaima/db";

const WEBUI_ADMIN_SENDER_ID = "webui-admin";

export interface GoalOwnerResolutionInput {
	readonly chatKind?: string | undefined;
	readonly channelId?: string | undefined;
	readonly platformId?: string | undefined;
	readonly sessionId?: string | undefined;
}

/**
 * Resolves the canonical user behind a Goal caller. Identity first, then the private
 * conversation's most recent inbound sender whose canonical user still exists.
 */
export async function resolveCanonicalGoalOwnerUserId(
	database: () => TsukaimaDatabase | undefined,
	input: GoalOwnerResolutionInput,
): Promise<string | undefined> {
	const platformId = input.platformId?.trim();
	// The WebUI admin is a synthetic surface principal, never a canonical users row.
	if (platformId === WEBUI_ADMIN_SENDER_ID) return undefined;

	try {
		const db = database();
		if (db === undefined) return undefined;

		if (platformId !== undefined && platformId.length > 0) {
			const channelId = input.channelId?.trim();
			const identity = db
				.select({ userId: users.id })
				.from(identities)
				.innerJoin(users, eq(users.id, identities.canonicalUserId))
				.where(
					and(
						eq(identities.externalId, platformId),
						eq(identities.kind, "user"),
						isNotNull(identities.canonicalUserId),
						channelId === undefined || channelId.length === 0
							? undefined
							: eq(identities.platformAccountId, channelId),
					),
				)
				.orderBy(desc(identities.updatedAt), desc(sql`${identities}.rowid`))
				.limit(1)
				.get();
			const identityUserId = identity?.userId;
			if (identityUserId !== undefined && identityUserId !== WEBUI_ADMIN_SENDER_ID) {
				return identityUserId;
			}
		}

		// Only a private chat has a single counterpart. In a group the latest inbound sender can be
		// someone other than the caller, and this id feeds Goal ownership checks.
		if (input.chatKind !== "private") return undefined;
		const sessionId = input.sessionId?.trim();
		if (sessionId === undefined || sessionId.length === 0) return undefined;

		const recentInbound = db
			.select({ userId: users.id })
			.from(messages)
			.innerJoin(users, eq(users.id, messages.senderUserId))
			.where(
				and(
					eq(messages.conversationId, sessionId),
					eq(messages.direction, "inbound"),
					isNotNull(messages.senderUserId),
				),
			)
			.orderBy(desc(messages.occurredAt), desc(messages.ingestedAt), desc(sql`${messages}.rowid`))
			.limit(1)
			.get();
		const messageUserId = recentInbound?.userId;
		return messageUserId === WEBUI_ADMIN_SENDER_ID ? undefined : messageUserId;
	} catch {
		return undefined;
	}
}
