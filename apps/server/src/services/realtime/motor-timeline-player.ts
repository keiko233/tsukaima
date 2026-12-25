import {
	MotorTimelineChunkSchema,
	type MotorDisplayEpoch,
	type MotorRelativeMouse,
	type MotorTimelineAbortReason,
	type MotorTimelineChunk,
	type MotorTouchPointer,
} from "@tsukaima/contracts";
import { ActionAgeGate } from "./action-age-gate.ts";
import { InputLeaseWatchdog, type ReleasedInputSnapshot } from "./input-lease-watchdog.ts";

/**
 * [LITERATURE-FIRST] 30 Hz MotorTimelinePlayer with RTC cut_at_seq Handoff (ADR 0018).
 *
 * Grounded in Lumine (arXiv:2511.08892), Real-Time Chunking (arXiv:2506.07339),
 * and AutoPILOT (arXiv:2611.28202v1):
 * - Enforces monotonic chunk seq and display/video epoch matching.
 * - On chunk handoff (`cut_at_seq`), diffs absolute held keys/buttons/pointers and
 *   NEVER sums overlapping relative mouse (dx, dy) deltas.
 * - Verifies monotonic ActionAgeGate and active window focus before every slice.
 */

export interface MotorSliceDispatchSink {
	emitKeysDown(keys: readonly string[]): void;
	emitKeysUp(keys: readonly string[]): void;
	emitMouseButtons(mask: number): void;
	emitMouseRel(rel: MotorRelativeMouse): void;
	emitTouchPointers(pointers: readonly MotorTouchPointer[]): void;
}

export interface MotorPlayerContext {
	readonly activeAppPackage?: string | undefined;
	readonly activeEpoch: MotorDisplayEpoch;
	readonly activeWindowId?: string | undefined;
	readonly deviceNowMonoMs: number;
	readonly humanPreempted?: boolean | undefined;
}

export interface MotorChunkExecutionReport {
	readonly abortedReason?: MotorTimelineAbortReason | undefined;
	readonly appliedSlices: number;
	readonly ok: boolean;
	readonly releasedOnAbort?: ReleasedInputSnapshot | undefined;
	readonly seq: number;
}

function epochsMatch(a: MotorDisplayEpoch, b: MotorDisplayEpoch): boolean {
	return (
		a.displayId === b.displayId &&
		a.logicalWidth === b.logicalWidth &&
		a.logicalHeight === b.logicalHeight &&
		a.videoWidth === b.videoWidth &&
		a.videoHeight === b.videoHeight &&
		a.rotation === b.rotation
	);
}

export class MotorTimelinePlayer {
	readonly #ageGate: ActionAgeGate;
	readonly #sink: MotorSliceDispatchSink;
	readonly #watchdog: InputLeaseWatchdog;
	#lastAcceptedSeq = 0;

	constructor(options: {
		readonly ageGate?: ActionAgeGate | undefined;
		readonly sink: MotorSliceDispatchSink;
		readonly watchdog: InputLeaseWatchdog;
	}) {
		this.#ageGate = options.ageGate ?? new ActionAgeGate();
		this.#sink = options.sink;
		this.#watchdog = options.watchdog;
	}

	get lastAcceptedSeq(): number {
		return this.#lastAcceptedSeq;
	}

	get watchdog(): InputLeaseWatchdog {
		return this.#watchdog;
	}

	/**
	 * Executes a validated MotorTimelineChunk synchronously against a deterministic
	 * per-slice clock/context provider (allowing exact RTC cut_at_seq and focus-steal tests).
	 */
	executeChunk(
		rawChunk: MotorTimelineChunk,
		resolveContext: (sliceIndex: number, dtOffsetMs: number) => MotorPlayerContext,
		isPreemptedByNewerSeq?: (currentSeq: number) => boolean,
	): MotorChunkExecutionReport {
		const chunk = MotorTimelineChunkSchema.parse(rawChunk);
		if (chunk.seq <= this.#lastAcceptedSeq) {
			return {
				abortedReason: "ABORTED_OUT_OF_ORDER_SEQ",
				appliedSlices: 0,
				ok: false,
				seq: chunk.seq,
			};
		}
		this.#lastAcceptedSeq = chunk.seq;

		let appliedSlices = 0;
		for (let i = 0; i < chunk.slices.length; i += 1) {
			const slice = chunk.slices[i];
			if (slice === undefined) break;

			// RTC cut_at_seq: discard remaining relative-mouse slices immediately when a newer chunk supersedes.
			if (isPreemptedByNewerSeq?.(chunk.seq) === true) {
				break;
			}

			const ctx = resolveContext(i, slice.dtOffsetMs);

			if (ctx.humanPreempted === true) {
				const released = this.#watchdog.releaseAll("human_preempt");
				return {
					abortedReason: "ABORTED_HUMAN_PREEMPT",
					appliedSlices,
					ok: false,
					releasedOnAbort: released,
					seq: chunk.seq,
				};
			}

			if (!epochsMatch(chunk.epoch, ctx.activeEpoch)) {
				const released = this.#watchdog.releaseAll("epoch_mismatch");
				return {
					abortedReason: "ABORTED_EPOCH_MISMATCH",
					appliedSlices,
					ok: false,
					releasedOnAbort: released,
					seq: chunk.seq,
				};
			}

			if (
				(chunk.expectedWindowId !== undefined && ctx.activeWindowId !== chunk.expectedWindowId) ||
				(chunk.expectedAppPackage !== undefined &&
					ctx.activeAppPackage !== chunk.expectedAppPackage)
			) {
				const released = this.#watchdog.releaseAll("focus_lost");
				return {
					abortedReason: "ABORTED_FOCUS_LOST",
					appliedSlices,
					ok: false,
					releasedOnAbort: released,
					seq: chunk.seq,
				};
			}

			const ageCheck = this.#ageGate.check({
				deviceNowMonoMs: ctx.deviceNowMonoMs,
				maxAgeMs: chunk.maxAgeMs,
				obsMonoMs: chunk.obsMonoMs,
				sliceOffsetMs: slice.dtOffsetMs,
			});
			if (!ageCheck.ok) {
				const released = this.#watchdog.releaseAll("stale_observation");
				return {
					abortedReason: "ABORTED_STALE_OBSERVATION",
					appliedSlices,
					ok: false,
					releasedOnAbort: released,
					seq: chunk.seq,
				};
			}

			const keyOutcome = this.#watchdog.applyKeyState(
				slice.keysDown,
				ctx.deviceNowMonoMs,
				chunk.socdPolicy,
			);
			if (!keyOutcome.ok) {
				const released = this.#watchdog.releaseAll(keyOutcome.reason.toLowerCase());
				return {
					abortedReason:
						keyOutcome.reason === "FORBIDDEN_CHORD"
							? "ABORTED_FORBIDDEN_CHORD"
							: "ABORTED_OPPOSING_CHORD",
					appliedSlices,
					ok: false,
					releasedOnAbort: released,
					seq: chunk.seq,
				};
			}
			if (keyOutcome.keysUp.length > 0) this.#sink.emitKeysUp(keyOutcome.keysUp);
			if (keyOutcome.keysDown.length > 0) this.#sink.emitKeysDown(keyOutcome.keysDown);

			if (slice.mouseButtons !== this.#watchdog.heldMouseButtons) {
				this.#watchdog.applyMouseButtons(slice.mouseButtons, ctx.deviceNowMonoMs);
				this.#sink.emitMouseButtons(slice.mouseButtons);
			}

			if (slice.mouseRel !== undefined) {
				this.#sink.emitMouseRel(slice.mouseRel);
			}

			if (slice.pointers !== undefined && slice.pointers.length > 0) {
				for (const ptr of slice.pointers) {
					this.#watchdog.trackPointer(ptr.pointerId, ptr.phase, ctx.deviceNowMonoMs);
				}
				this.#sink.emitTouchPointers(slice.pointers);
			}

			appliedSlices += 1;
		}

		return { appliedSlices, ok: true, seq: chunk.seq };
	}
}
