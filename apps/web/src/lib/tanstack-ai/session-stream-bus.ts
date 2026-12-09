/**
 * Lightweight per-session notification bus for transcript-level events.
 *
 * The existing EventSource hook already owns cache invalidation. This bus is a second, cheap
 * signal for readers that build a different view of the same transcript (the TanStack AI
 * connection), so they do not have to invalidate or duplicate the React Query cache.
 */
export type SessionStreamReason =
	| "message.received"
	| "after.reply"
	| "run.settled"
	| "segment.switched"
	| "session.baseline";

export interface SessionStreamEvent {
	readonly type: "transcript";
	readonly reason: SessionStreamReason;
}

type Listener = (event: SessionStreamEvent) => void;

const listenersBySession = new Map<string, Set<Listener>>();

export function publishSessionStreamEvent(sessionId: string, reason: SessionStreamReason): void {
	const listeners = listenersBySession.get(sessionId);
	if (listeners === undefined) return;
	const event: SessionStreamEvent = { reason, type: "transcript" };
	for (const listener of Array.from(listeners)) {
		try {
			listener(event);
		} catch {
			// A reader must never be able to break the shared event stream for every other reader.
		}
	}
}

export function subscribeSessionStream(sessionId: string, listener: Listener): () => void {
	let listeners = listenersBySession.get(sessionId);
	if (listeners === undefined) {
		listeners = new Set();
		listenersBySession.set(sessionId, listeners);
	}
	listeners.add(listener);
	return () => {
		const current = listenersBySession.get(sessionId);
		if (current === undefined) return;
		current.delete(listener);
		if (current.size === 0) listenersBySession.delete(sessionId);
	};
}
