import type { GoalRecord } from "@tsukaima/contracts";
import type { BackgroundTurnImage, TanStackConversationHost } from "@tsukaima/core";

export interface GoalHostTurnInput {
	readonly goal: GoalRecord;
	readonly images?: readonly BackgroundTurnImage[] | undefined;
	readonly prompt: string;
	readonly signal: AbortSignal;
}

type GoalHostTurnHost = Pick<
	TanStackConversationHost,
	"abortConversation" | "submitBackgroundTurn"
>;

/**
 * Runs one Goal model turn through the durable host while propagating cancellation to the
 * dedicated Goal conversation. The host result field is `text`; callers must not treat a
 * background submission as a chat reply object.
 */
export async function runGoalHostTurn(
	host: GoalHostTurnHost,
	input: GoalHostTurnInput,
): Promise<{ readonly text: string }> {
	if (input.signal.aborted) throw new Error("goal_turn_aborted");

	const goalConversationId = input.goal.durableConversationId;
	const abortHostTurn = (): void => {
		void host.abortConversation(goalConversationId).catch(() => undefined);
	};
	let rejectAborted!: (error: Error) => void;
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAborted = reject;
	});
	const onAbort = (): void => {
		abortHostTurn();
		rejectAborted(new Error("goal_turn_aborted"));
	};

	input.signal.addEventListener("abort", onAbort, { once: true });
	try {
		const result = await Promise.race([
			host.submitBackgroundTurn({
				conversationId: goalConversationId,
				...(input.images === undefined || input.images.length === 0
					? {}
					: { images: input.images }),
				kind: "proactive",
				prompt: input.prompt,
			}),
			aborted,
		]);
		return { text: result.text };
	} finally {
		input.signal.removeEventListener("abort", onAbort);
	}
}
