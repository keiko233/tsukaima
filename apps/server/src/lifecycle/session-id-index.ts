/**
 * Bidirectional in-memory hot index between `sessionId` (WebUI/DB conversation row ID)
 * and `durableConversationId` (core harness thread ID).
 *
 * Avoids hitting SQLite on every live-run event while keeping both directions consistent
 * whenever a session is bound, re-bound, or removed.
 */
export class SessionConversationIndex {
	readonly #durableToSession = new Map<string, string>();
	readonly #sessionToDurable = new Map<string, string>();

	bind(sessionId: string, durableConversationId: string): void {
		if (sessionId.length === 0 || durableConversationId.length === 0) return;
		const prevDurable = this.#sessionToDurable.get(sessionId);
		if (prevDurable !== undefined && prevDurable !== durableConversationId) {
			this.#durableToSession.delete(prevDurable);
		}
		const prevSession = this.#durableToSession.get(durableConversationId);
		if (prevSession !== undefined && prevSession !== sessionId) {
			this.#sessionToDurable.delete(prevSession);
		}
		this.#durableToSession.set(durableConversationId, sessionId);
		this.#sessionToDurable.set(sessionId, durableConversationId);
	}

	sessionIdFor(durableConversationId: string): string | undefined {
		return this.#durableToSession.get(durableConversationId);
	}

	durableIdFor(sessionId: string): string | undefined {
		return this.#sessionToDurable.get(sessionId);
	}

	deleteBySessionId(sessionId: string): void {
		const durable = this.#sessionToDurable.get(sessionId);
		this.#sessionToDurable.delete(sessionId);
		if (durable !== undefined) this.#durableToSession.delete(durable);
	}

	clear(): void {
		this.#durableToSession.clear();
		this.#sessionToDurable.clear();
	}
}
