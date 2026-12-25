import type { MotorDisplayEpoch, MotorTouchPointer } from "@tsukaima/contracts";
import { MaaTouchProtocolEncoder } from "./maatouch-protocol.ts";
import { encodeScrcpyTouchPacket } from "./scrcpy-control-codec.ts";

/**
 * [LITERATURE-FIRST] Persistent Android Touch Router (ADR 0018).
 *
 * Priority: `scrcpy-control` (5–10ms binary socket) -> `maatouch` (persistent text socket)
 * -> explicit degraded-mode error in `realtime_canvas` (never silently compiles multi-touch
 * into 3–5s uninterruptible `adb shell input` spawns).
 *
 * Safety invariants:
 * - Enforces full `(displayId, logicalW/H, videoW/H, rotation)` epoch validation (scrcpy #2190).
 * - On mid-drag rotation/epoch change or transport drop, immediately emits `ACTION_CANCEL` /
 *   reset for all active pointerIds and drops stale-epoch moves.
 */

export type AndroidTouchTransportKind = "scrcpy-control" | "maatouch" | "degraded-none";

export interface PersistentByteTransport {
	readonly kind: Exclude<AndroidTouchTransportKind, "degraded-none">;
	isOpen(): boolean;
	write(payload: Uint8Array): Promise<void> | void;
}

export interface AndroidTouchDispatchResult {
	readonly activeTransport: AndroidTouchTransportKind;
	readonly cancelledPointers?: readonly number[] | undefined;
	readonly errorCode?:
		| "EPOCH_MISMATCH_GESTURE_CANCELLED"
		| "REALTIME_TOUCH_TRANSPORT_UNAVAILABLE"
		| "TRANSPORT_WRITE_FAILED"
		| undefined;
	readonly ok: boolean;
}

function sameTouchEpoch(a: MotorDisplayEpoch, b: MotorDisplayEpoch): boolean {
	return (
		a.displayId === b.displayId &&
		a.logicalWidth === b.logicalWidth &&
		a.logicalHeight === b.logicalHeight &&
		a.videoWidth === b.videoWidth &&
		a.videoHeight === b.videoHeight &&
		a.rotation === b.rotation
	);
}

const textEncoder = new TextEncoder();

export class AndroidTouchRouter {
	readonly #activePointers = new Map<number, { readonly x: number; readonly y: number }>();
	readonly #maaEncoder = new MaaTouchProtocolEncoder();
	#epoch: MotorDisplayEpoch;
	#transport: PersistentByteTransport | undefined;

	constructor(initialEpoch: MotorDisplayEpoch, transport?: PersistentByteTransport) {
		this.#epoch = initialEpoch;
		this.#transport = transport;
	}

	get activeTransportKind(): AndroidTouchTransportKind {
		if (this.#transport !== undefined && this.#transport.isOpen()) {
			return this.#transport.kind;
		}
		return "degraded-none";
	}

	get activePointerIds(): readonly number[] {
		return [...this.#activePointers.keys()];
	}

	attachTransport(transport: PersistentByteTransport | undefined): void {
		this.#transport = transport;
	}

	/**
	 * Handles display/orientation/video-size change: immediately cancels all in-flight
	 * touch pointers on the old epoch so no drag snaps onto rotated coordinates.
	 */
	async updateEpoch(nextEpoch: MotorDisplayEpoch): Promise<readonly number[]> {
		if (sameTouchEpoch(this.#epoch, nextEpoch)) return [];
		const cancelled = await this.cancelAllActivePointers();
		this.#epoch = nextEpoch;
		return cancelled;
	}

	async cancelAllActivePointers(): Promise<readonly number[]> {
		const cancelled = [...this.#activePointers.keys()];
		if (cancelled.length === 0) return [];
		const transport = this.#transport;
		if (transport !== undefined && transport.isOpen()) {
			try {
				if (transport.kind === "scrcpy-control") {
					for (const [pointerId, pos] of this.#activePointers) {
						const pkt = encodeScrcpyTouchPacket({
							phase: "cancel",
							pointerId: BigInt(pointerId),
							pressure: 0,
							videoHeight: this.#epoch.videoHeight,
							videoWidth: this.#epoch.videoWidth,
							x: pos.x,
							y: pos.y,
						});
						await transport.write(pkt);
					}
				} else {
					await transport.write(textEncoder.encode(this.#maaEncoder.encodeResetAll()));
				}
			} catch {}
		}
		this.#activePointers.clear();
		return cancelled;
	}

	async dispatchPointers(
		pointers: readonly MotorTouchPointer[],
		requestEpoch: MotorDisplayEpoch,
	): Promise<AndroidTouchDispatchResult> {
		const transport = this.#transport;
		if (transport === undefined || !transport.isOpen()) {
			this.#activePointers.clear();
			return {
				activeTransport: "degraded-none",
				errorCode: "REALTIME_TOUCH_TRANSPORT_UNAVAILABLE",
				ok: false,
			};
		}

		if (!sameTouchEpoch(this.#epoch, requestEpoch)) {
			const cancelled = await this.cancelAllActivePointers();
			return {
				activeTransport: transport.kind,
				cancelledPointers: cancelled,
				errorCode: "EPOCH_MISMATCH_GESTURE_CANCELLED",
				ok: false,
			};
		}

		const [cx, cy, cw, ch] = this.#epoch.contentRect;
		try {
			for (const ptr of pointers) {
				const x = Math.round(cx + ptr.xNorm * Math.max(1, cw - 1));
				const y = Math.round(cy + ptr.yNorm * Math.max(1, ch - 1));
				if (transport.kind === "scrcpy-control") {
					const pkt = encodeScrcpyTouchPacket({
						phase: ptr.phase,
						pointerId: BigInt(ptr.pointerId),
						pressure: ptr.phase === "up" || ptr.phase === "cancel" ? 0 : ptr.pressure,
						videoHeight: this.#epoch.videoHeight,
						videoWidth: this.#epoch.videoWidth,
						x,
						y,
					});
					await transport.write(pkt);
				} else {
					const line = this.#maaEncoder.encodeTouch({
						phase: ptr.phase,
						pointerId: ptr.pointerId,
						pressure: ptr.pressure,
						x,
						y,
					});
					if (line.length > 0) {
						await transport.write(textEncoder.encode(line));
					}
				}

				if (ptr.phase === "down" || ptr.phase === "move") {
					this.#activePointers.set(ptr.pointerId, { x, y });
				} else {
					this.#activePointers.delete(ptr.pointerId);
				}
			}
			return { activeTransport: transport.kind, ok: true };
		} catch {
			this.#activePointers.clear();
			return {
				activeTransport: transport.kind,
				errorCode: "TRANSPORT_WRITE_FAILED",
				ok: false,
			};
		}
	}
}
