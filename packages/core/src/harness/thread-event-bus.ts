import type { SessionEvent } from "@tanstack/ai-harness";

export type ThreadEventListener = (event: SessionEvent) => void;

/**
 * Synchronous thread-level event dispatcher.
 *
 * Listeners register synchronously before `openSession(threadId)` resolves, eliminating
 * cold-start and LRU-eviction drop windows. Each opened session attaches a single bridge
 * that forwards live events into the thread's listener set; detaching an evicted session
 * preserves registered listeners so a re-opened session resumes delivery immediately.
 */
export class ThreadEventBus {
	private readonly listeners = new Map<string, Set<ThreadEventListener>>();
	private readonly sessionBridges = new Map<string, () => void>();

	subscribe(threadId: string, listener: ThreadEventListener): () => void {
		let set = this.listeners.get(threadId);
		if (set === undefined) {
			set = new Set();
			this.listeners.set(threadId, set);
		}
		set.add(listener);
		return () => {
			const current = this.listeners.get(threadId);
			if (current === undefined) return;
			current.delete(listener);
			if (current.size === 0) this.listeners.delete(threadId);
		};
	}

	attachSession(
		threadId: string,
		onEvent: (
			handler: (live: { readonly event: unknown; readonly operationId: string }) => void,
		) => () => void,
	): void {
		this.detachSession(threadId);
		const unsubscribe = onEvent((live) => {
			this.emit(threadId, {
				cursor: "live",
				event: live.event as SessionEvent["event"],
				operationId: live.operationId,
				threadId,
			});
		});
		this.sessionBridges.set(threadId, unsubscribe);
	}

	detachSession(threadId: string): void {
		const prev = this.sessionBridges.get(threadId);
		if (prev === undefined) return;
		this.sessionBridges.delete(threadId);
		prev();
	}

	emit(threadId: string, event: SessionEvent): void {
		const set = this.listeners.get(threadId);
		if (set === undefined || set.size === 0) return;
		for (const listener of set) {
			listener(event);
		}
	}

	hasListeners(threadId: string): boolean {
		return (this.listeners.get(threadId)?.size ?? 0) > 0;
	}

	clear(): void {
		for (const unsubscribe of this.sessionBridges.values()) unsubscribe();
		this.sessionBridges.clear();
		this.listeners.clear();
	}
}
