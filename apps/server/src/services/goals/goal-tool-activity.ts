/**
 * Fan-out of "a model tool call started or settled" signals, keyed by durable conversation id.
 * Goal supervision subscribes per running step so a turn that keeps calling tools is not
 * mistaken for a hung one.
 */
export class GoalToolActivityBus {
	readonly #listeners = new Map<string, Set<() => void>>();

	subscribe(conversationId: string, listener: () => void): () => void {
		const set = this.#listeners.get(conversationId) ?? new Set<() => void>();
		set.add(listener);
		this.#listeners.set(conversationId, set);
		return () => {
			set.delete(listener);
			if (set.size === 0 && this.#listeners.get(conversationId) === set) {
				this.#listeners.delete(conversationId);
			}
		};
	}

	emit = (conversationId: string | undefined): void => {
		if (conversationId === undefined) return;
		for (const listener of this.#listeners.get(conversationId) ?? []) {
			try {
				listener();
			} catch {
				// Observers must never break tool routing.
			}
		}
	};
}
