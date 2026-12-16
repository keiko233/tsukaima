import type { CacheSetOptions } from "./keyv-cache.ts";

export interface CacheStreamStore {
	get<T>(key: string): Promise<T | undefined>;
	set<T>(key: string, value: T, options?: CacheSetOptions): Promise<void>;
	delete(key: string): Promise<boolean>;
	withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
	noteStreamAppend(): void;
}
