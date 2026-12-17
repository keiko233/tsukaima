import type { GoalToolActivityEvent, GoalToolActivityListener } from "./goal-tool-activity.ts";

/** Subscribes to tool activity for a Goal's durable conversation; returns an unsubscribe. */
export type GoalToolActivitySubscriber = (
	durableConversationId: string,
	listener: GoalToolActivityListener,
) => () => void;

export interface GoalStepWatchdogOptions {
	/** Trips when no activity was observed for this long. */
	readonly idleMs: number;
	/** Absolute cap for one step, regardless of activity. Never lower than `idleMs`. */
	readonly maxMs: number;
	readonly onExpire: (reason: string) => void;
	/** Optional activity source; every signal counts as a tool call. Unsubscribed on dispose. */
	readonly subscribeActivity?:
		| ((listener: GoalToolActivityListener) => (() => void) | undefined)
		| undefined;
}

export interface GoalStepWatchdog {
	/** Rejects once with `step_timeout:*` when the idle window or the hard cap elapses. */
	readonly expired: Promise<never>;
	dispose(): void;
	/** Number of activity signals seen since the step began. */
	signals(): number;
	/** Re-arms the idle window without counting a tool signal (e.g. a model turn starting). */
	rearm(): void;
	/** Records activity (a tool call started or finished) and re-arms the idle window. */
	touch(): void;
}

/**
 * Bounds one Goal step. A step is a whole agentic model turn that may legitimately issue many
 * sequential tool calls, so a fixed wall-clock timeout kills productive turns. The idle window
 * only trips when the turn goes quiet; the hard cap still bounds a turn that never settles.
 */
export function createGoalStepWatchdog(options: GoalStepWatchdogOptions): GoalStepWatchdog {
	const maxMs = Math.max(options.idleMs, options.maxMs);
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let capTimer: ReturnType<typeof setTimeout> | undefined;
	let settled = false;
	let signalCount = 0;
	let rejectExpired!: (error: Error) => void;
	const expired = new Promise<never>((_resolve, reject) => {
		rejectExpired = reject;
	});
	expired.catch(() => {});

	let unsubscribe: (() => void) | undefined;
	const dispose = (): void => {
		settled = true;
		unsubscribe?.();
		unsubscribe = undefined;
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		if (capTimer !== undefined) clearTimeout(capTimer);
		idleTimer = undefined;
		capTimer = undefined;
	};
	const trip = (reason: string): void => {
		if (settled) return;
		dispose();
		const error = new Error(reason);
		options.onExpire(reason);
		rejectExpired(error);
	};
	const armIdle = (): void => {
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => trip(`step_timeout:${options.idleMs}ms`), options.idleMs);
		idleTimer.unref?.();
	};

	armIdle();
	capTimer = setTimeout(() => trip(`step_timeout:cap_${maxMs}ms`), maxMs);
	capTimer.unref?.();

	const touch = (_activity?: GoalToolActivityEvent): void => {
		if (settled) return;
		signalCount += 1;
		armIdle();
	};
	unsubscribe = options.subscribeActivity?.(touch);

	return {
		dispose,
		expired,
		rearm: () => {
			if (!settled) armIdle();
		},
		signals: () => signalCount,
		touch,
	};
}
