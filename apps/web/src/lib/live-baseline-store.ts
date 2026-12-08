"use client";

import type { SessionBaseline } from "@tsukaima/contracts";
import { useSyncExternalStore } from "react";

/**
 * Cross-day handoff baseline updates, keyed by domain session id.
 *
 * Like live runs, this is deliberately outside TanStack Query: the `compacting` state is
 * ephemeral and a refetch would race the summarizer it is meant to show. The settled state also
 * invalidates the session queries, so a client that missed an event converges on the same value.
 */
type Listener = () => void;

const baselines = new Map<string, SessionBaseline>();
const listeners = new Set<Listener>();

export function setLiveBaseline(sessionId: string, baseline: SessionBaseline): void {
	const previous = baselines.get(sessionId);
	if (previous !== undefined && previous.updatedAt > baseline.updatedAt) return;
	if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(baseline)) return;
	baselines.set(sessionId, baseline);
	for (const listener of listeners) listener();
}

export function clearLiveBaseline(sessionId: string): void {
	if (!baselines.delete(sessionId)) return;
	for (const listener of listeners) listener();
}

export const subscribeLiveBaselines = (listener: Listener): (() => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

/** Non-React read of one session's live baseline, for tests and non-component readers. */
export function getLiveBaselineForTest(sessionId: string): SessionBaseline | undefined {
	return baselines.get(sessionId);
}

/**
 * The live baseline of one session, or `undefined` when the event stream has not reported one.
 * A component falls back to the query data in that case.
 */
export function useLiveBaseline(sessionId: string): SessionBaseline | undefined {
	return useSyncExternalStore(
		subscribeLiveBaselines,
		() => baselines.get(sessionId),
		// The server never renders this; a stable `undefined` keeps hydration quiet.
		() => undefined,
	);
}
