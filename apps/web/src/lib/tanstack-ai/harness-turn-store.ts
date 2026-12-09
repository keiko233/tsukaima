import type { HarnessLiveTurn } from "../use-harness-session";

/**
 * In-flight Harness turns, keyed by domain session id.
 *
 * The harness view already owns the authoritative turn state. This tiny module-scoped mirror
 * exists because the `useChat` connection is created outside React: it needs a synchronous
 * `get`/`subscribe` surface for the same turn the page projects from `useHarnessSession`.
 *
 * It is deliberately not TanStack Query state. A turn updates on every streamed token, and a
 * stale entry would render a phantom live row.
 */
type Listener = () => void;

const turns = new Map<string, HarnessLiveTurn>();
const listeners = new Set<Listener>();

function sameTurn(left: HarnessLiveTurn, right: HarnessLiveTurn): boolean {
	return left === right;
}

/** Publish the newest projection of a session's active turn, or clear it with `undefined`. */
export function setHarnessLiveTurn(sessionId: string, turn: HarnessLiveTurn | undefined): void {
	const previous = turns.get(sessionId);
	if (turn === undefined) {
		if (previous === undefined) return;
		turns.delete(sessionId);
	} else {
		if (previous !== undefined && sameTurn(previous, turn)) return;
		turns.set(sessionId, turn);
	}
	for (const listener of listeners) listener();
}

export function getHarnessLiveTurn(sessionId: string): HarnessLiveTurn | undefined {
	return turns.get(sessionId);
}

export function subscribeHarnessLiveTurns(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
