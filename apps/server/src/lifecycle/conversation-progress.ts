import type { RunProgress } from "@tsukaima/core";
import type { Logger } from "../logging.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

export function progressNarration(input: {
	readonly conversationId: string;
	readonly progress: RunProgress;
	readonly submissionRequestId: string;
	readonly toolNames: readonly string[];
}) {
	const progressId =
		input.progress.kind === "delegated"
			? `delegated:${input.progress.sessionId}`
			: `working:${input.submissionRequestId}`;
	return {
		conversationId: input.conversationId,
		kind: "progress" as const,
		narrationId: `progress:${progressId}`,
		progressKind: input.progress.kind,
		text:
			input.progress.kind === "delegated"
				? "已经交给独立工作区处理了，完成后我会告诉你。"
				: "我还在处理，有结果就告诉你。",
		toolNames: input.toolNames,
	};
}

export async function deliverConversationProgress(input: {
	readonly conversationId: string;
	readonly policy: ConversationPolicyService;
	readonly progress: RunProgress;
	readonly readConversationKind: TurnAuthTracker["readConversationKind"];
	readonly replyDispatcher: ReplyDispatcher;
	readonly runtimeLog: Logger;
	readonly submissionRequestId: string;
	readonly toolNames: readonly string[];
}): Promise<boolean> {
	const kind = await input.readConversationKind(input.conversationId);
	if (kind !== "private" && kind !== "group") return false;
	if (input.replyDispatcher.hasVisibleOutputThisTurn(input.conversationId)) return false;
	if (input.progress.kind === "working") {
		if (input.replyDispatcher.hasWorkingProgressThisTurn(input.conversationId)) return false;
		const sessionId = await input.replyDispatcher.sessionIdFor(input.conversationId);
		if (sessionId === undefined) return false;
		const policy = await input.policy.effectivePolicy(sessionId);
		if (!policy.pacing.narrationEnabled) return false;
	}
	try {
		const outcome = await input.replyDispatcher.handleNarration(
			progressNarration({
				conversationId: input.conversationId,
				progress: input.progress,
				submissionRequestId: input.submissionRequestId,
				toolNames: input.toolNames,
			}),
		);
		return outcome?.deliveryStatus === "sent";
	} catch (error) {
		input.runtimeLog.warn("progress delivery failed", {
			conversationId: input.conversationId,
			error: error instanceof Error ? error.message : String(error),
			progressKind: input.progress.kind,
		});
		return false;
	}
}
