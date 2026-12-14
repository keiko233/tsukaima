import type { RunProgress } from "@tsukaima/core";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

/**
 * Deliver passive, non-verbal progress feedback (channel typing pulse) for an active private
 * chat turn before visible output appears. Never synthesizes or sends chat text on the agent's
 * behalf.
 */
export async function deliverConversationProgress(input: {
	readonly conversationId: string;
	readonly isStillPending?: () => boolean;
	readonly progress: RunProgress;
	readonly readConversationKind: TurnAuthTracker["readConversationKind"];
	readonly replyDispatcher: ReplyDispatcher;
}): Promise<boolean> {
	if (input.progress.kind !== "typing") return false;
	const kind = await input.readConversationKind(input.conversationId);
	if (kind !== "private") return false;
	if (input.replyDispatcher.hasVisibleOutputThisTurn(input.conversationId)) return false;
	if (input.isStillPending?.() === false) return false;
	return input.replyDispatcher.pulseTyping(input.conversationId);
}

export function createConversationProgressCoordinator(deps: {
	readonly readConversationKind: TurnAuthTracker["readConversationKind"];
	readonly replyDispatcher: ReplyDispatcher;
}) {
	return {
		deliver(event: {
			readonly conversationId: string;
			readonly isStillPending?: () => boolean;
			readonly progress: RunProgress;
		}): Promise<boolean> {
			return deliverConversationProgress({
				conversationId: event.conversationId,
				...(event.isStillPending === undefined ? {} : { isStillPending: event.isStillPending }),
				progress: event.progress,
				readConversationKind: deps.readConversationKind,
				replyDispatcher: deps.replyDispatcher,
			});
		},
	};
}
