import type { HarnessSession } from "@tanstack/ai-harness";

export const DEFAULT_MAX_OPEN_SESSIONS = 16;

export interface ConversationSessionCacheOptions {
	readonly isActive: (threadId: string, session: HarnessSession) => boolean;
	readonly maxOpenSessions?: number | undefined;
	readonly onEvict?: ((threadId: string, session: HarnessSession) => void) | undefined;
}

/**
 * Bounded LRU cache and single-flight opener for live `HarnessSession` handles.
 *
 * Concurrent cold opens for the same `threadId` share one underlying `host.open()` promise.
 * Idle sessions beyond `maxOpenSessions` are evicted oldest-first without disturbing active
 * runs, queued turns, or open event subscribers.
 */
export class ConversationSessionCache {
	private readonly sessions = new Map<string, HarnessSession>();
	private readonly pendingOpens = new Map<string, Promise<HarnessSession>>();
	private readonly subscribers = new Map<string, number>();
	private readonly maxOpenSessions: number;
	private readonly isActive: (threadId: string, session: HarnessSession) => boolean;
	private readonly onEvict: ((threadId: string, session: HarnessSession) => void) | undefined;

	constructor(options: ConversationSessionCacheOptions) {
		this.maxOpenSessions = Math.max(1, options.maxOpenSessions ?? DEFAULT_MAX_OPEN_SESSIONS);
		this.isActive = options.isActive;
		this.onEvict = options.onEvict;
	}

	get size(): number {
		return this.sessions.size;
	}

	has(threadId: string): boolean {
		return this.sessions.has(threadId);
	}

	get(threadId: string): HarnessSession | undefined {
		const session = this.sessions.get(threadId);
		if (session === undefined) return undefined;
		this.touch(threadId, session);
		return session;
	}

	addSubscriber(threadId: string): () => void {
		this.subscribers.set(threadId, (this.subscribers.get(threadId) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = (this.subscribers.get(threadId) ?? 1) - 1;
			if (next <= 0) {
				this.subscribers.delete(threadId);
				this.evictIdle();
			} else {
				this.subscribers.set(threadId, next);
			}
		};
	}

	open(
		threadId: string,
		factory: () => Promise<HarnessSession>,
		isClosed: () => boolean,
	): Promise<HarnessSession> {
		const cached = this.get(threadId);
		if (cached !== undefined) return Promise.resolve(cached);
		const pending = this.pendingOpens.get(threadId);
		if (pending !== undefined) return pending;

		const opening = factory()
			.then((session) => {
				if (isClosed()) {
					void session.close().catch(() => undefined);
					return session;
				}
				this.touch(threadId, session);
				this.evictIdle(threadId);
				return session;
			})
			.finally(() => {
				if (this.pendingOpens.get(threadId) === opening) {
					this.pendingOpens.delete(threadId);
				}
			});
		this.pendingOpens.set(threadId, opening);
		return opening;
	}

	delete(threadId: string): HarnessSession | undefined {
		const session = this.sessions.get(threadId);
		if (session !== undefined) {
			this.sessions.delete(threadId);
		}
		return session;
	}

	clear(): void {
		this.sessions.clear();
		this.pendingOpens.clear();
		this.subscribers.clear();
	}

	evictIdle(keepThreadId?: string): void {
		while (this.sessions.size > this.maxOpenSessions) {
			let evicted = false;
			for (const [id, session] of this.sessions) {
				if (id === keepThreadId) continue;
				if (this.isPinned(id, session)) continue;
				this.sessions.delete(id);
				this.onEvict?.(id, session);
				void session.close().catch(() => undefined);
				evicted = true;
				break;
			}
			if (!evicted) break;
		}
	}

	private isPinned(threadId: string, session: HarnessSession): boolean {
		if ((this.subscribers.get(threadId) ?? 0) > 0) return true;
		if (this.isActive(threadId, session)) return true;
		try {
			const snap = session.snapshot();
			return snap.status === "running" || snap.queuedTurns > 0;
		} catch {
			return false;
		}
	}

	private touch(threadId: string, session: HarnessSession): void {
		this.sessions.delete(threadId);
		this.sessions.set(threadId, session);
	}
}
