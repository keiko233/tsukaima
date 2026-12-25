import type { CacheStreamStore } from "./stream-store.ts";

export interface CacheStreamOptions {
	/** Retained events per stream. Old events leave from the front. Default 200. */
	readonly maxEvents?: number;
	/** Total serialized byte budget. Old events leave from the front. Default 256 KiB. */
	readonly maxBytes?: number;
	/** Time to live for the whole stream, refreshed by every append. Omit for no expiry. */
	readonly ttlMs?: number;
	/**
	 * Coalesce background Keyv/SQLite writes across up to N rapid appends (default 8) or
	 * `flushIntervalMs` (default 25 ms). In-process `read()`, `latest()`, and `length()` always
	 * observe every appended event immediately; `flush()` forces immediate persistence.
	 */
	readonly flushIntervalEvents?: number;
	readonly flushIntervalMs?: number;
}

export interface CacheStreamEvent<T = unknown> {
	/** Monotonic per-stream sequence number, starting at 1. */
	readonly seq: number;
	readonly atMs: number;
	readonly value: T;
}

interface StreamRecord {
	readonly events: CacheStreamEvent[];
	readonly nextSeq: number;
}

interface BufferedStreamState {
	dirtyCount: number;
	eventBytes: number[];
	events: CacheStreamEvent[];
	flushTimer: ReturnType<typeof setTimeout> | undefined;
	hydrated: boolean;
	nextSeq: number;
	payloadBytes: number;
}

const DEFAULT_MAX_EVENTS = 200;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_FLUSH_INTERVAL_EVENTS = 8;
const DEFAULT_FLUSH_INTERVAL_MS = 25;
const textEncoder = new TextEncoder();

function encodedEventBytes(event: CacheStreamEvent): number {
	return textEncoder.encode(JSON.stringify(event)).byteLength;
}

function arrayJsonByteLength(itemBytes: readonly number[]): number {
	if (itemBytes.length === 0) return 2; // "[]"
	let sum = 2 + (itemBytes.length - 1); // brackets + commas
	for (const len of itemBytes) sum += len;
	return sum;
}

/**
 * A bounded append-only log on top of Keyv, the "Redis Stream" shape a live run needs.
 *
 * Uses an in-process coherent ring state with O(1) incremental UTF-8 byte accounting and
 * coalesced Keyv/SQLite flushes to eliminate O(K^2) read-modify-write amplification on token bursts.
 */
export class CacheStream {
	readonly #cache: CacheStreamStore;
	readonly #key: string;
	readonly #maxEvents: number;
	readonly #maxBytes: number;
	readonly #ttlMs: number | undefined;
	readonly #flushIntervalEvents: number;
	readonly #flushIntervalMs: number;
	readonly #state: BufferedStreamState = {
		dirtyCount: 0,
		eventBytes: [],
		events: [],
		flushTimer: undefined,
		hydrated: false,
		nextSeq: 1,
		payloadBytes: 2,
	};

	constructor(cache: CacheStreamStore, name: string, options: CacheStreamOptions = {}) {
		this.#cache = cache;
		this.#key = `stream:${name}`;
		this.#maxEvents = Math.max(1, Math.floor(options.maxEvents ?? DEFAULT_MAX_EVENTS));
		this.#maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
		this.#ttlMs = options.ttlMs;
		this.#flushIntervalEvents = Math.max(
			1,
			Math.floor(options.flushIntervalEvents ?? DEFAULT_FLUSH_INTERVAL_EVENTS),
		);
		this.#flushIntervalMs = Math.max(
			0,
			Math.floor(options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS),
		);
	}

	async #hydrateLocked(): Promise<void> {
		if (this.#state.hydrated) return;
		const record = await this.#cache.get<StreamRecord>(this.#key);
		if (record !== undefined) {
			const trimmed = record.events.slice(-this.#maxEvents);
			const bytes = trimmed.map((ev) => encodedEventBytes(ev));
			this.#state.events = trimmed;
			this.#state.eventBytes = bytes;
			this.#state.payloadBytes = arrayJsonByteLength(bytes);
			this.#state.nextSeq = record.nextSeq;
		}
		this.#state.hydrated = true;
	}

	async #persistLocked(): Promise<void> {
		if (this.#state.flushTimer !== undefined) {
			clearTimeout(this.#state.flushTimer);
			this.#state.flushTimer = undefined;
		}
		if (this.#state.dirtyCount === 0) return;
		this.#state.dirtyCount = 0;
		await this.#cache.set(
			this.#key,
			{
				events: [...this.#state.events],
				nextSeq: this.#state.nextSeq,
			} satisfies StreamRecord,
			this.#ttlMs === undefined ? {} : { ttlMs: this.#ttlMs },
		);
	}

	#scheduleFlush(): void {
		if (this.#state.flushTimer !== undefined) return;
		this.#state.flushTimer = setTimeout(() => {
			this.#state.flushTimer = undefined;
			void this.flush().catch(() => undefined);
		}, this.#flushIntervalMs);
		this.#state.flushTimer.unref?.();
	}

	async append<T>(value: T): Promise<CacheStreamEvent<T>> {
		return await this.#cache.withKeyLock(this.#key, async () => {
			await this.#hydrateLocked();
			const event: CacheStreamEvent<T> = {
				atMs: Date.now(),
				seq: this.#state.nextSeq,
				value,
			};
			this.#state.nextSeq = event.seq + 1;
			const evBytes = encodedEventBytes(event as CacheStreamEvent);

			this.#state.events.push(event as CacheStreamEvent);
			this.#state.eventBytes.push(evBytes);
			this.#state.payloadBytes += this.#state.events.length === 1 ? evBytes : 1 + evBytes;

			while (
				this.#state.events.length > this.#maxEvents ||
				(this.#state.events.length > 0 && this.#state.payloadBytes > this.#maxBytes)
			) {
				this.#state.events.shift();
				const dropped = this.#state.eventBytes.shift() ?? 0;
				this.#state.payloadBytes -= this.#state.events.length === 0 ? dropped : 1 + dropped;
			}

			this.#state.dirtyCount += 1;
			this.#cache.noteStreamAppend();
			if (this.#state.dirtyCount >= this.#flushIntervalEvents || this.#flushIntervalMs === 0) {
				await this.#persistLocked();
			} else {
				this.#scheduleFlush();
			}
			return event;
		});
	}

	async flush(): Promise<void> {
		await this.#cache.withKeyLock(this.#key, async () => {
			await this.#persistLocked();
		});
	}

	async read<T = unknown>(afterSeq = 0, limit = 100): Promise<readonly CacheStreamEvent<T>[]> {
		return await this.#cache.withKeyLock(this.#key, async () => {
			await this.#hydrateLocked();
			return this.#state.events
				.filter((event) => event.seq > afterSeq)
				.slice(0, Math.max(1, Math.floor(limit))) as readonly CacheStreamEvent<T>[];
		});
	}

	async latest<T = unknown>(): Promise<CacheStreamEvent<T> | undefined> {
		return await this.#cache.withKeyLock(this.#key, async () => {
			await this.#hydrateLocked();
			return this.#state.events.at(-1) as CacheStreamEvent<T> | undefined;
		});
	}

	async length(): Promise<number> {
		return await this.#cache.withKeyLock(this.#key, async () => {
			await this.#hydrateLocked();
			return this.#state.events.length;
		});
	}

	async clear(): Promise<void> {
		await this.#cache.withKeyLock(this.#key, async () => {
			if (this.#state.flushTimer !== undefined) {
				clearTimeout(this.#state.flushTimer);
				this.#state.flushTimer = undefined;
			}
			this.#state.events = [];
			this.#state.eventBytes = [];
			this.#state.payloadBytes = 2;
			this.#state.dirtyCount = 0;
			this.#state.nextSeq = 1;
			this.#state.hydrated = true;
			await this.#cache.delete(this.#key);
		});
	}
}
