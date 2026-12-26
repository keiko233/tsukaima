import type {
	MotorPointerAction,
	MotorTimelineChunk,
	PlaneCapabilities,
	RelativeMouseDelta,
	SocdPolicy,
} from "@tsukaima/contracts";
import { ActionAgeGate } from "./action-age-gate.ts";
import { InputLeaseWatchdog } from "./input-lease-watchdog.ts";

export interface DispatchedMotorSlice {
	readonly chunkId: string;
	readonly keysDown: readonly string[];
	readonly keysReleased: readonly string[];
	readonly mouseButtons: number;
	readonly mouseButtonsReleased: number;
	readonly mouseRel?: RelativeMouseDelta | undefined;
	readonly pointers: readonly MotorPointerAction[];
	readonly pointersAutoCancelled: readonly number[];
	readonly scheduledMonoMs: number;
	readonly seq: number;
}

export type MotorChunkAcceptResult =
	| {
			readonly accepted: true;
			readonly cutPreviousSeq: number | null;
			readonly queuedSlices: number;
	  }
	| {
			readonly accepted: false;
			readonly code:
				| "CAPABILITY_UNAVAILABLE"
				| "PLANE_ID_MISMATCH"
				| "STALE_ACTION_AGE"
				| "FUTURE_CLOCK_SKEW"
				| "NON_MONOTONIC_SEQ";
			readonly detail: string;
	  };

const SOCD_PAIRS: readonly (readonly [string, string])[] = [
	["a", "d"],
	["w", "s"],
	["arrowleft", "arrowright"],
	["arrowup", "arrowdown"],
];

export function applySocdResolution(
	keysDown: readonly string[],
	policy: SocdPolicy,
	previousKeys: ReadonlySet<string>,
): string[] {
	const normalized = [...new Set(keysDown.map((k) => k.toLowerCase()))];
	const active = new Set(normalized);

	for (const [neg, pos] of SOCD_PAIRS) {
		if (!active.has(neg) || !active.has(pos)) {
			continue;
		}
		if (policy === "neutral") {
			active.delete(neg);
			active.delete(pos);
		} else if (policy === "last_input_wins") {
			const negWasHeld = previousKeys.has(neg);
			const posWasHeld = previousKeys.has(pos);
			if (negWasHeld && !posWasHeld) {
				active.delete(neg);
			} else if (posWasHeld && !negWasHeld) {
				active.delete(pos);
			} else {
				const lastIdx = Math.max(normalized.lastIndexOf(neg), normalized.lastIndexOf(pos));
				const winner = normalized[lastIdx];
				active.delete(winner === neg ? pos : neg);
			}
		} else if (policy === "first_input_wins") {
			const negWasHeld = previousKeys.has(neg);
			const posWasHeld = previousKeys.has(pos);
			if (negWasHeld && !posWasHeld) {
				active.delete(pos);
			} else if (posWasHeld && !negWasHeld) {
				active.delete(neg);
			} else {
				const firstIdx = Math.min(normalized.indexOf(neg), normalized.indexOf(pos));
				const winner = normalized[firstIdx];
				active.delete(winner === neg ? pos : neg);
			}
		}
	}

	return [...active];
}

interface QueuedSlice {
	readonly chunkId: string;
	readonly keysDown: readonly string[];
	readonly mouseButtons: number;
	readonly mouseRel?: RelativeMouseDelta | undefined;
	readonly pointers: readonly MotorPointerAction[];
	readonly scheduledMonoMs: number;
	readonly seq: number;
	readonly socdPolicy: SocdPolicy;
	readonly surfaceEpoch: string;
}

interface ActivePointerCoords {
	readonly xNorm: number;
	readonly yNorm: number;
}

/**
 * Pure-memory receding-horizon motor timeline player implementing RTC/VLASH
 * `cut_at_seq` handoff (with automatic cut-pointer cancellation), SOCD resolution,
 * omitted-key auto-release, and fail-closed PlaneCapabilities checks.
 */
export class MotorTimelinePlayer {
	private readonly ageGate: ActionAgeGate;
	private readonly watchdog: InputLeaseWatchdog;
	private capabilities: PlaneCapabilities;
	private queue: QueuedSlice[] = [];
	private lastAcceptedSeq = 0;
	private heldKeys = new Set<string>();
	private heldMouseButtons = 0;
	private readonly activePointers = new Map<number, ActivePointerCoords>();
	private readonly pendingCutPointers = new Map<number, ActivePointerCoords>();

	constructor(options: {
		readonly ageGate?: ActionAgeGate | undefined;
		readonly capabilities: PlaneCapabilities;
		readonly watchdog?: InputLeaseWatchdog | undefined;
	}) {
		this.ageGate = options.ageGate ?? new ActionAgeGate();
		this.watchdog = options.watchdog ?? new InputLeaseWatchdog();
		this.capabilities = options.capabilities;
	}

	setCapabilities(capabilities: PlaneCapabilities): void {
		this.capabilities = capabilities;
	}

	enqueueChunk(chunk: MotorTimelineChunk, nowMonoMs: number): MotorChunkAcceptResult {
		if (chunk.planeId !== this.capabilities.planeId) {
			return {
				accepted: false,
				code: "PLANE_ID_MISMATCH",
				detail: `Chunk planeId (${chunk.planeId}) does not match player planeId (${this.capabilities.planeId})`,
			};
		}

		const needsTouch = chunk.slices.some((s) => s.pointers.length > 0);
		if (needsTouch && !this.capabilities.hasRealtimeTouchTransport) {
			return {
				accepted: false,
				code: "CAPABILITY_UNAVAILABLE",
				detail:
					"Realtime touch transport capability is unavailable; transport fallback is forbidden",
			};
		}

		const needsRelMouse = chunk.slices.some((s) => s.mouseRel !== undefined);
		if (needsRelMouse && !this.capabilities.hasRelativePointerTransport) {
			return {
				accepted: false,
				code: "CAPABILITY_UNAVAILABLE",
				detail: "Relative pointer transport capability is unavailable",
			};
		}

		if (chunk.seq <= this.lastAcceptedSeq) {
			return {
				accepted: false,
				code: "NON_MONOTONIC_SEQ",
				detail: `Chunk seq ${chunk.seq} is not greater than last accepted seq ${this.lastAcceptedSeq}`,
			};
		}

		const ageDecision = this.ageGate.evaluate(chunk.obsMonoMs, nowMonoMs);
		if (!ageDecision.allowed) {
			return {
				accepted: false,
				code: ageDecision.reason === "future_clock_skew" ? "FUTURE_CLOCK_SKEW" : "STALE_ACTION_AGE",
				detail: `Action age rejected (${ageDecision.ageMs}ms)`,
			};
		}

		// RTC/VLASH cut_at_seq: discard unexecuted future slices from earlier seqs
		// and mark currently held touch pointers for auto-cancel unless explicitly continued.
		const cutPreviousSeq = this.queue.length > 0 ? this.lastAcceptedSeq : null;
		for (const [pointerId, coords] of this.activePointers.entries()) {
			this.pendingCutPointers.set(pointerId, coords);
		}
		this.queue = chunk.slices.map((slice) => ({
			chunkId: chunk.chunkId,
			keysDown: slice.keysDown,
			mouseButtons: slice.mouseButtons,
			mouseRel: slice.mouseRel,
			pointers: slice.pointers,
			scheduledMonoMs: nowMonoMs + slice.dtOffsetMs,
			seq: chunk.seq,
			socdPolicy: chunk.socdPolicy,
			surfaceEpoch: chunk.surfaceEpoch,
		}));
		this.lastAcceptedSeq = chunk.seq;

		return {
			accepted: true,
			cutPreviousSeq,
			queuedSlices: this.queue.length,
		};
	}

	advance(nowMonoMs: number, currentSurfaceEpoch?: string): DispatchedMotorSlice[] {
		const expired = this.watchdog.tick(nowMonoMs, currentSurfaceEpoch);
		if (expired) {
			this.heldKeys.clear();
			this.heldMouseButtons = 0;
			this.activePointers.clear();
			this.pendingCutPointers.clear();
			this.queue = [];
		}

		const due: DispatchedMotorSlice[] = [];
		while (this.queue.length > 0 && this.queue[0]!.scheduledMonoMs <= nowMonoMs) {
			const slice = this.queue.shift()!;
			if (currentSurfaceEpoch !== undefined && slice.surfaceEpoch !== currentSurfaceEpoch) {
				this.abort("focus_hijack");
				break;
			}

			const resolvedKeys = applySocdResolution(slice.keysDown, slice.socdPolicy, this.heldKeys);
			const nextSet = new Set(resolvedKeys);
			const keysReleased: string[] = [];
			for (const prevKey of this.heldKeys) {
				if (!nextSet.has(prevKey)) {
					keysReleased.push(prevKey);
				}
			}
			this.heldKeys = nextSet;

			const mouseButtonsReleased = this.heldMouseButtons & ~slice.mouseButtons;
			this.heldMouseButtons = slice.mouseButtons;

			const pointersAutoCancelled: number[] = [];
			const synthesizedCancels: MotorPointerAction[] = [];
			if (this.pendingCutPointers.size > 0) {
				const explicitlyMentioned = new Set(slice.pointers.map((p) => p.pointerId));
				const pendingEntries = [...this.pendingCutPointers.entries()].toReversed();
				this.pendingCutPointers.clear();
				for (const [pointerId, coords] of pendingEntries) {
					if (!explicitlyMentioned.has(pointerId) && this.activePointers.has(pointerId)) {
						this.activePointers.delete(pointerId);
						pointersAutoCancelled.push(pointerId);
						synthesizedCancels.push({
							phase: "cancel",
							pointerId,
							pressure: 0,
							xNorm: coords.xNorm,
							yNorm: coords.yNorm,
						});
					}
				}
			}

			for (const ptr of slice.pointers) {
				if (ptr.phase === "down" || ptr.phase === "move") {
					this.activePointers.set(ptr.pointerId, { xNorm: ptr.xNorm, yNorm: ptr.yNorm });
				} else {
					this.activePointers.delete(ptr.pointerId);
				}
			}

			const effectivePointers =
				synthesizedCancels.length > 0 ? [...synthesizedCancels, ...slice.pointers] : slice.pointers;

			this.watchdog.updateHeldState(slice.surfaceEpoch, nowMonoMs, {
				activePointers: [...this.activePointers.keys()],
				keysDown: resolvedKeys,
				mouseButtons: slice.mouseButtons,
			});

			due.push({
				chunkId: slice.chunkId,
				keysDown: resolvedKeys,
				keysReleased,
				mouseButtons: slice.mouseButtons,
				mouseButtonsReleased,
				mouseRel: slice.mouseRel,
				pointers: effectivePointers,
				pointersAutoCancelled,
				scheduledMonoMs: slice.scheduledMonoMs,
				seq: slice.seq,
			});
		}

		return due;
	}

	abort(reason: "human_preempt" | "focus_hijack" | "explicit_release" = "explicit_release"): void {
		this.queue = [];
		this.heldKeys.clear();
		this.heldMouseButtons = 0;
		this.activePointers.clear();
		this.pendingCutPointers.clear();
		this.watchdog.releaseAll(reason);
	}

	pendingSliceCount(): number {
		return this.queue.length;
	}
}
