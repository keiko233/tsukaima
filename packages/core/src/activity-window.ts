import type { ConversationPacingPolicy } from "@tsukaima/contracts";

export type ActivityWindowLikePolicy = {
	readonly maxMessages?: number;
	readonly windowMs?: number;
	readonly burstSettleMs?: number;
	readonly burstMaxWaitMs?: number;
};

/**
 * Decide whether an activity window should submit. Legacy `windowMs` maps to the idle settle
 * window, while `burstMaxWaitMs` bounds the total time since the first message so a continuous
 * stream cannot postpone the model forever. `latestMessageAtMs` defaults to the first message,
 * preserving the legacy two-argument behavior where `windowMs` counted from the window opening.
 */
export function shouldCloseActivityWindow(
	firstMessageAtMs: number,
	candidateAtMs: number,
	policy: ActivityWindowLikePolicy = {
		maxMessages: 20,
		windowMs: 8_000,
	},
	latestMessageAtMs: number = firstMessageAtMs,
): boolean {
	const settleMs = policy.burstSettleMs ?? policy.windowMs ?? 8_000;
	const maxWaitMs = policy.burstMaxWaitMs ?? settleMs;
	const settledForMs = candidateAtMs - latestMessageAtMs;
	const elapsedMs = candidateAtMs - firstMessageAtMs;
	return settledForMs >= settleMs || elapsedMs >= maxWaitMs;
}

/** Convert a pacing policy into the fields consumed by {@link shouldCloseActivityWindow}. */
export function activityWindowPacing(
	pacing: ConversationPacingPolicy,
): Required<Pick<ConversationPacingPolicy, "burstMaxWaitMs" | "burstSettleMs">> {
	return {
		burstMaxWaitMs: pacing.burstMaxWaitMs,
		burstSettleMs: pacing.burstSettleMs,
	};
}
