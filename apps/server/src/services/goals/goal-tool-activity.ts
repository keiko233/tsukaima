/**
 * Fan-out of "a model tool call started or settled" signals, keyed by durable conversation id.
 * Goal supervision subscribes per running step so a turn that keeps calling tools is not
 * mistaken for a hung one.
 */
export interface GoalToolActivityEvent {
	readonly conversationId: string;
	readonly durationMs?: number | undefined;
	readonly errorCode?: string | undefined;
	readonly ok?: boolean | undefined;
	readonly phase: "started" | "finished";
	readonly toolName: string;
}

export type GoalToolActivityListener = (activity?: GoalToolActivityEvent) => void;

export class GoalToolActivityBus {
	readonly #listeners = new Map<string, Set<GoalToolActivityListener>>();
	readonly #allListeners = new Set<GoalToolActivityListener>();

	subscribe(conversationId: string, listener: GoalToolActivityListener): () => void {
		const set = this.#listeners.get(conversationId) ?? new Set<GoalToolActivityListener>();
		set.add(listener);
		this.#listeners.set(conversationId, set);
		return () => {
			set.delete(listener);
			if (set.size === 0 && this.#listeners.get(conversationId) === set) {
				this.#listeners.delete(conversationId);
			}
		};
	}

	subscribeAll(listener: GoalToolActivityListener): () => void {
		this.#allListeners.add(listener);
		return () => {
			this.#allListeners.delete(listener);
		};
	}

	emit = (activity: GoalToolActivityEvent | string | undefined): void => {
		if (activity === undefined) return;
		const event: GoalToolActivityEvent =
			typeof activity === "string"
				? { conversationId: activity, phase: "started", toolName: "unknown" }
				: activity;
		for (const listener of [
			...(this.#listeners.get(event.conversationId) ?? []),
			...this.#allListeners,
		]) {
			try {
				listener(event);
			} catch {
				// Observers must never break tool routing.
			}
		}
	};
}
