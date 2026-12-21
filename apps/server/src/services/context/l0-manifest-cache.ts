export interface L0ManifestCacheOptions {
	readonly maxEntries?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly ttlMs?: number | undefined;
}

interface CacheSlot<T> {
	readonly expiresAtMs: number;
	readonly revision: number;
	readonly value: T;
}

export const DEFAULT_L0_MANIFEST_TTL_MS = 60_000;
export const DEFAULT_L0_MANIFEST_MAX_ENTRIES = 256;

/**
 * Revision- and TTL-guarded in-process L0 hot manifest cache keyed by `(scope, ownerId)` or
 * session scope key. Synchronous invalidation bumps a monotonic revision counter so in-flight
 * stale reads can never overwrite a newer write or revocation.
 */
export class L0ManifestCache<T> {
	readonly #entries = new Map<string, CacheSlot<T>>();
	readonly #revisions = new Map<string, number>();
	readonly #maxEntries: number;
	readonly #now: () => number;
	readonly #ttlMs: number;

	constructor(options: L0ManifestCacheOptions = {}) {
		this.#maxEntries = Math.max(
			8,
			Math.trunc(options.maxEntries ?? DEFAULT_L0_MANIFEST_MAX_ENTRIES),
		);
		this.#now = options.now ?? Date.now;
		this.#ttlMs = Math.max(100, Math.trunc(options.ttlMs ?? DEFAULT_L0_MANIFEST_TTL_MS));
	}

	static key(scope: string, ownerId: string): string {
		return `${scope}::${ownerId}`;
	}

	get size(): number {
		return this.#entries.size;
	}

	currentRevision(scope: string, ownerId: string): number {
		return this.#revisions.get(L0ManifestCache.key(scope, ownerId)) ?? 0;
	}

	get(scope: string, ownerId: string): T | undefined {
		const k = L0ManifestCache.key(scope, ownerId);
		const slot = this.#entries.get(k);
		if (slot === undefined) return undefined;
		const expectedRev = this.#revisions.get(k) ?? 0;
		if (slot.revision !== expectedRev || this.#now() > slot.expiresAtMs) {
			this.#entries.delete(k);
			return undefined;
		}
		// Refresh LRU order
		this.#entries.delete(k);
		this.#entries.set(k, slot);
		return slot.value;
	}

	set(scope: string, ownerId: string, value: T, observedRevision?: number): void {
		const k = L0ManifestCache.key(scope, ownerId);
		const currentRev = this.#revisions.get(k) ?? 0;
		if (observedRevision !== undefined && observedRevision !== currentRev) {
			return;
		}
		if (this.#entries.has(k)) {
			this.#entries.delete(k);
		} else if (this.#entries.size >= this.#maxEntries) {
			const oldest = this.#entries.keys().next().value;
			if (oldest !== undefined) this.#entries.delete(oldest);
		}
		this.#entries.set(k, {
			expiresAtMs: this.#now() + this.#ttlMs,
			revision: currentRev,
			value,
		});
	}

	invalidate(scope: string, ownerId: string): number {
		const k = L0ManifestCache.key(scope, ownerId);
		const nextRev = (this.#revisions.get(k) ?? 0) + 1;
		this.#revisions.set(k, nextRev);
		this.#entries.delete(k);
		return nextRev;
	}

	invalidateScope(scope: string): void {
		const prefix = `${scope}::`;
		for (const key of [...this.#entries.keys(), ...this.#revisions.keys()]) {
			if (key.startsWith(prefix)) {
				this.#revisions.set(key, (this.#revisions.get(key) ?? 0) + 1);
				this.#entries.delete(key);
			}
		}
	}

	clear(): void {
		this.#entries.clear();
		for (const [k, rev] of this.#revisions) {
			this.#revisions.set(k, rev + 1);
		}
	}
}
