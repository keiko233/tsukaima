import { messages, replyDispatchIntents, type TsukaimaDatabase } from "@tsukaima/db";
import { and, eq } from "drizzle-orm";
import type { ReplyExpectationStore } from "./reply-expectations.ts";

export function turnFailureEntryId(submissionRequestId: string): string {
	return `failure:${submissionRequestId}`;
}

/**
 * Reconcile any legacy `failure:<submissionRequestId>` outbound row persisted before synthetic
 * turn-failure messages were removed so crash recovery still settles cleanly.
 */
export async function recoverUnansweredExpectation(input: {
	readonly database: TsukaimaDatabase;
	readonly expectations: ReplyExpectationStore;
	readonly sessionId: string;
	readonly submissionRequestId: string;
}): Promise<"missing" | "pending" | "settled"> {
	const entryId = turnFailureEntryId(input.submissionRequestId);
	const [outbound] = await input.database
		.select({ deliveryStatus: messages.deliveryStatus })
		.from(replyDispatchIntents)
		.innerJoin(messages, eq(messages.id, replyDispatchIntents.messageId))
		.where(
			and(
				eq(replyDispatchIntents.conversationId, input.sessionId),
				eq(replyDispatchIntents.durableEntryId, entryId),
				eq(messages.direction, "outbound"),
			),
		)
		.limit(1);
	if (outbound === undefined) return "missing";
	if (outbound.deliveryStatus === "pending") return "pending";
	await input.expectations.settle({
		conversationId: input.sessionId,
		detail: `turn_failure_${outbound.deliveryStatus}`,
		durableEntryId: entryId,
		state: "settled",
		submissionRequestId: input.submissionRequestId,
	});
	return "settled";
}
