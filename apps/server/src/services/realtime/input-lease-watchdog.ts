export interface InputReleaseEvent {
	readonly keysReleased: readonly string[];
	readonly mouseButtonsCleared: number;
	readonly pointersCancelled: readonly number[];
	readonly reason: "ttl_expired" | "focus_hijack" | "human_preempt" | "explicit_release";
	readonly surfaceEpoch: string;
}

export interface InputLeaseWatchdogConfig {
	readonly leaseTtlMs: number;
	readonly onRelease?: ((event: InputReleaseEvent) => void) | undefined;
}

const DEFAULT_LEASE_TTL_MS = 2_000;

/**
 * Tracks all currently held keyboard keys, mouse buttons, and touch pointers.
 * Guarantees deterministic dead-man's-switch release on TTL expiry, focus hijack,
 * or human preemption so no key or pointer can remain stuck.
 */
export class InputLeaseWatchdog {
	private readonly leaseTtlMs: number;
	private readonly onRelease: ((event: InputReleaseEvent) => void) | undefined;
	private readonly heldKeys = new Set<string>();
	private readonly activePointers = new Set<number>();
	private mouseButtonsMask = 0;
	private activeEpoch = "";
	private lastRenewMonoMs = 0;

	constructor(config: Partial<InputLeaseWatchdogConfig> = {}) {
		this.leaseTtlMs = config.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
		this.onRelease = config.onRelease;
	}

	updateHeldState(
		surfaceEpoch: string,
		nowMonoMs: number,
		next: {
			readonly keysDown?: readonly string[] | undefined;
			readonly mouseButtons?: number | undefined;
			readonly activePointers?: readonly number[] | undefined;
		},
	): InputReleaseEvent | null {
		let hijackEvent: InputReleaseEvent | null = null;
		if (this.activeEpoch !== "" && this.activeEpoch !== surfaceEpoch && this.heldCount() > 0) {
			hijackEvent = this.releaseAll("focus_hijack");
		}
		this.activeEpoch = surfaceEpoch;
		if (Number.isFinite(nowMonoMs) && nowMonoMs >= this.lastRenewMonoMs) {
			this.lastRenewMonoMs = nowMonoMs;
		}

		if (next.keysDown !== undefined) {
			this.heldKeys.clear();
			for (const key of next.keysDown) {
				this.heldKeys.add(key);
			}
		}
		if (next.mouseButtons !== undefined) {
			this.mouseButtonsMask = next.mouseButtons;
		}
		if (next.activePointers !== undefined) {
			this.activePointers.clear();
			for (const pointerId of next.activePointers) {
				this.activePointers.add(pointerId);
			}
		}
		return hijackEvent;
	}

	tick(nowMonoMs: number, currentSurfaceEpoch?: string): InputReleaseEvent | null {
		if (this.heldCount() === 0) {
			return null;
		}
		if (
			currentSurfaceEpoch !== undefined &&
			this.activeEpoch !== "" &&
			currentSurfaceEpoch !== this.activeEpoch
		) {
			return this.releaseAll("focus_hijack");
		}
		if (!Number.isFinite(nowMonoMs) || nowMonoMs - this.lastRenewMonoMs > this.leaseTtlMs) {
			return this.releaseAll("ttl_expired");
		}
		return null;
	}

	preempt(): InputReleaseEvent | null {
		return this.releaseAll("human_preempt");
	}

	releaseAll(reason: InputReleaseEvent["reason"] = "explicit_release"): InputReleaseEvent | null {
		if (this.heldCount() === 0) {
			return null;
		}
		const event: InputReleaseEvent = {
			keysReleased: [...this.heldKeys],
			mouseButtonsCleared: this.mouseButtonsMask,
			pointersCancelled: [...this.activePointers].toReversed(),
			reason,
			surfaceEpoch: this.activeEpoch,
		};
		this.heldKeys.clear();
		this.activePointers.clear();
		this.mouseButtonsMask = 0;
		this.onRelease?.(event);
		return event;
	}

	heldCount(): number {
		const buttonBits = countBits(this.mouseButtonsMask);
		return this.heldKeys.size + this.activePointers.size + buttonBits;
	}

	snapshot(): {
		readonly activePointers: readonly number[];
		readonly keysDown: readonly string[];
		readonly mouseButtons: number;
		readonly surfaceEpoch: string;
	} {
		return {
			activePointers: [...this.activePointers],
			keysDown: [...this.heldKeys],
			mouseButtons: this.mouseButtonsMask,
			surfaceEpoch: this.activeEpoch,
		};
	}
}

function countBits(mask: number): number {
	let n = mask >>> 0;
	let count = 0;
	while (n !== 0) {
		count += n & 1;
		n >>>= 1;
	}
	return count;
}
