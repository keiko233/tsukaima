import { and, desc, eq } from "drizzle-orm";
import {
	conversationRunSegments,
	conversationRuns,
	messages,
	type TsukaimaDatabase,
} from "@tsukaima/db";

/**
 * Resolve the platform message ID that an automatic quote reply should point at.
 * Prefers the trigger message of the outbound reply's run/segment so newer ambient
 * messages arriving mid-turn do not steal the quote; falls back to the latest inbound row.
 */
export async function resolveReplyQuoteTarget(
	database: TsukaimaDatabase,
	sessionId: string,
	outboundMessageId?: string,
): Promise<string | undefined> {
	if (outboundMessageId !== undefined) {
		const [outbound] = await database
			.select({ runId: messages.runId, segmentIndex: messages.segmentIndex })
			.from(messages)
			.where(eq(messages.id, outboundMessageId))
			.limit(1);
		if (outbound?.runId !== null && outbound?.runId !== undefined) {
			let triggerMessageId: string | null | undefined;
			if (outbound.segmentIndex !== null) {
				const [segment] = await database
					.select({ triggerMessageId: conversationRunSegments.triggerMessageId })
					.from(conversationRunSegments)
					.where(
						and(
							eq(conversationRunSegments.runId, outbound.runId),
							eq(conversationRunSegments.segmentIndex, outbound.segmentIndex),
						),
					)
					.limit(1);
				triggerMessageId = segment?.triggerMessageId;
			}
			if (triggerMessageId === null || triggerMessageId === undefined) {
				const [run] = await database
					.select({ triggerMessageId: conversationRuns.triggerMessageId })
					.from(conversationRuns)
					.where(eq(conversationRuns.id, outbound.runId))
					.limit(1);
				triggerMessageId = run?.triggerMessageId;
			}
			if (triggerMessageId !== null && triggerMessageId !== undefined) {
				const [trigger] = await database
					.select({ platformMessageId: messages.platformMessageId })
					.from(messages)
					.where(and(eq(messages.id, triggerMessageId), eq(messages.direction, "inbound")))
					.limit(1);
				if (trigger?.platformMessageId !== null && trigger?.platformMessageId !== undefined) {
					return trigger.platformMessageId;
				}
			}
		}
	}
	const [row] = await database
		.select({ platformMessageId: messages.platformMessageId })
		.from(messages)
		.where(and(eq(messages.conversationId, sessionId), eq(messages.direction, "inbound")))
		.orderBy(desc(messages.occurredAt), desc(messages.seq))
		.limit(1);
	return row?.platformMessageId ?? undefined;
}
