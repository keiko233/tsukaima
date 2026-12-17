import type { CandidateElement, DualFenceToken, OutputCoordinateFrame } from "@tsukaima/contracts";

export const FRAME_FENCE_RING_CAPACITY = 16;
export const FRAME_FENCE_MAX_AGE_MS = 5_000;

export interface FrameFenceEntry {
	readonly activeAppId: string;
	readonly capturedAtMs: number;
	readonly dualFence: DualFenceToken;
	readonly focusWindowHash: string;
	readonly frameSeq: number;
	readonly outputFrame: OutputCoordinateFrame;
	readonly privacyBlockedReason?: string | undefined;
	readonly resolvedCandidates: readonly CandidateElement[];
}

export interface FrameFenceRingOptions {
	readonly capacity?: number | undefined;
	readonly maxAgeMs?: number | undefined;
	readonly now?: (() => number) | undefined;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
	if (value === null || typeof value !== "object" || seen.has(value)) return value;
	seen.add(value);
	for (const nested of Object.values(value)) deepFreeze(nested, seen);
	return Object.freeze(value);
}

function frozenCopy<T>(value: T): T {
	return deepFreeze(structuredClone(value));
}

/**
 * Bounded per-session cache of server-observed frames keyed by `frameSeq`.
 *
 * Expired frames are intentionally retained until capacity eviction: a Signal 4 approval hold
 * may last 15 seconds while frames continue arriving at 1 FPS, and `snapshot()` must still be
 * able to freeze the referenced frame after the 5-second live-lookup cutoff. Ordinary `get`
 * lookups always enforce the age cutoff.
 */
export class FrameFenceRing {
	readonly capacity: number;
	readonly maxAgeMs: number;
	readonly #frames = new Map<number, FrameFenceEntry>();
	readonly #now: () => number;

	constructor(options: FrameFenceRingOptions = {}) {
		this.#now = options.now ?? Date.now;
		const capacity = Math.trunc(options.capacity ?? FRAME_FENCE_RING_CAPACITY);
		const maxAgeMs = Math.trunc(options.maxAgeMs ?? FRAME_FENCE_MAX_AGE_MS);
		this.capacity = Number.isFinite(capacity) ? Math.max(1, capacity) : FRAME_FENCE_RING_CAPACITY;
		this.maxAgeMs = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : FRAME_FENCE_MAX_AGE_MS;
	}

	store(entry: FrameFenceEntry): FrameFenceEntry {
		const stored = frozenCopy(entry);
		this.#frames.delete(entry.frameSeq);
		this.#frames.set(entry.frameSeq, stored);
		while (this.#frames.size > this.capacity) {
			const oldestFrameSeq = this.#frames.keys().next().value;
			if (oldestFrameSeq === undefined) break;
			this.#frames.delete(oldestFrameSeq);
		}
		return stored;
	}

	get(referenceFrameSeq: number): FrameFenceEntry | undefined {
		const entry = this.#frames.get(referenceFrameSeq);
		if (entry === undefined || entry.privacyBlockedReason !== undefined) return undefined;
		const ageMs = this.#now() - entry.capturedAtMs;
		if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > this.maxAgeMs) return undefined;
		return entry;
	}

	lookup(referenceFrameSeq: number): FrameFenceEntry | undefined {
		return this.get(referenceFrameSeq);
	}

	/** Returns a frozen copy for a pending approval, bypassing only the live age cutoff. */
	snapshot(referenceFrameSeq: number): FrameFenceEntry | undefined {
		const entry = this.#frames.get(referenceFrameSeq);
		if (entry === undefined || entry.privacyBlockedReason !== undefined) return undefined;
		return frozenCopy(entry);
	}

	clear(): void {
		this.#frames.clear();
	}

	get size(): number {
		return this.#frames.size;
	}
}
