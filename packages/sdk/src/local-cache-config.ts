import type { PluginCacheApi, PluginCacheSetOptions, PluginConfig } from "./types.ts";

/**
 * In-memory plugin cache used by unit tests and embedders. The production host substitutes a
 * KV-backed bridge with the same shape, so plugin code does not change when it runs for real.
 */
export class LocalCacheBridge implements PluginCacheApi {
	readonly #entries = new Map<string, { expiresAt?: number; value: unknown }>();
	readonly #listeners = new Map<string, Set<(payload: unknown) => void>>();

	async get<T = unknown>(key: string): Promise<T | undefined> {
		const entry = this.#entries.get(key);
		if (entry === undefined) return undefined;
		if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
			this.#entries.delete(key);
			return undefined;
		}
		return entry.value as T;
	}

	async set(key: string, value: unknown, options: PluginCacheSetOptions = {}): Promise<void> {
		this.#entries.set(
			key,
			options.ttlMs === undefined || options.ttlMs <= 0
				? { value }
				: { expiresAt: Date.now() + options.ttlMs, value },
		);
	}

	async delete(key: string): Promise<boolean> {
		return this.#entries.delete(key);
	}

	async has(key: string): Promise<boolean> {
		return (await this.get(key)) !== undefined;
	}

	async getOrSet<T = unknown>(
		key: string,
		factory: () => Promise<T> | T,
		options?: PluginCacheSetOptions,
	): Promise<T> {
		const existing = await this.get<T>(key);
		if (existing !== undefined) return existing;
		const value = await factory();
		await this.set(key, value, options);
		return value;
	}

	async publish(channel: string, payload: unknown): Promise<void> {
		for (const handler of this.#listeners.get(channel) ?? []) handler(payload);
	}

	subscribe(channel: string, handler: (payload: unknown) => void): () => void {
		const handlers = this.#listeners.get(channel) ?? new Set();
		handlers.add(handler);
		this.#listeners.set(channel, handlers);
		return () => {
			handlers.delete(handler);
			if (handlers.size === 0) this.#listeners.delete(channel);
		};
	}
}

export class LocalConfigBridge implements PluginConfig {
	readonly #values: Map<string, unknown>;

	constructor(values: Record<string, unknown>) {
		this.#values = new Map(Object.entries(values));
	}

	async get<T>(key: string): Promise<T | undefined> {
		return this.#values.get(key) as T | undefined;
	}

	has(key: string): boolean {
		return this.#values.has(key);
	}
}
