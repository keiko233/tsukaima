import type { ConversationAnswer } from "@tsukaima/core";
import { messages, replyDispatchIntents, type TsukaimaDatabase } from "@tsukaima/db";
import { and, eq } from "drizzle-orm";
import type { ReplyExpectationStore } from "./reply-expectations.ts";

export const TURN_FAILURE_TEXT = "这次处理没有正常完成，你可以让我再试一次。";

export function turnFailureEntryId(submissionRequestId: string): string {
	return `failure:${submissionRequestId}`;
}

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

export function unansweredAnswer(input: {
	readonly conversationId: string;
	readonly submissionRequestId: string;
}): ConversationAnswer {
	return {
		conversationId: input.conversationId,
		entryId: turnFailureEntryId(input.submissionRequestId),
		submissionRequestId: input.submissionRequestId,
		text: TURN_FAILURE_TEXT,
	};
}
