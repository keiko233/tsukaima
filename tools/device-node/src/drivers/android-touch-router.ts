import {
	type DisplayRotation,
	type RoutablePointerAction,
	isRoutablePointerId,
	rotateNormalizedPoint,
} from "@tsukaima/contracts";
import { encodeMaaTouchBatch, type MaaTouchCommand } from "./maatouch-protocol.ts";
import { ANDROID_MOTION_ACTION, encodeScrcpyTouchEvent } from "./scrcpy-control-codec.ts";

export interface TouchTransportChannel {
	readonly protocol: "scrcpy" | "maatouch";
	isConnected(): boolean;
	write(payload: Uint8Array): Promise<void>;
}

export interface DisplayGeometry {
	readonly nativeHeight: number;
	readonly nativeWidth: number;
	readonly rotation: DisplayRotation;
}

export type TouchDispatchResult =
	| { readonly dispatchedCount: number; readonly ok: true }
	| {
			readonly code:
				| "CAPABILITY_UNAVAILABLE"
				| "INVALID_POINTER_ID"
				| "SLOT_EXHAUSTED"
				| "TRANSPORT_WRITE_FAILED";
			readonly detail: string;
			readonly ok: false;
	  };

interface ActivePointerEntry {
	readonly slot: number;
	xPx: number;
	yPx: number;
}

const TEXT_ENCODER = new TextEncoder();

/**
 * Persistent low-latency Android touch router (scrcpy control socket / MaaTouch).
 *
 * Invariants:
 * - Serializes all wire mutations via an internal async mutex to prevent re-entrancy races.
 * - Applies display rotation transforms via `@tsukaima/contracts` `rotateNormalizedPoint`.
 * - Maintains an authoritative `activePointers` ledger across both motor (100..115) and
 *   reflex (200..215) pointer pools, failing closed on MaaTouch 10-slot exhaustion.
 * - Broadcasts reverse-order ACTION_CANCEL on rotation change, preemption, or write error.
 * - Never silently falls back to legacy CLI shell injection when disconnected.
 */
export class AndroidTouchRouter {
	private transport: TouchTransportChannel | null;
	private geometry: DisplayGeometry;
	private readonly activePointers = new Map<number, ActivePointerEntry>();
	private readonly freeSlots: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
	private mutexTail: Promise<void> = Promise.resolve();

	constructor(transport: TouchTransportChannel | null, geometry: DisplayGeometry) {
		this.transport = transport;
		this.geometry = geometry;
	}

	setTransport(transport: TouchTransportChannel | null): void {
		if (this.transport !== transport) {
			this.clearLedgerLocal();
			this.transport = transport;
		}
	}

	getActivePointerIds(): number[] {
		return [...this.activePointers.keys()];
	}

	setDisplayGeometry(next: DisplayGeometry): Promise<void> {
		return this.runExclusive(async () => {
			const rotationChanged = next.rotation !== this.geometry.rotation;
			const sizeChanged =
				next.nativeWidth !== this.geometry.nativeWidth ||
				next.nativeHeight !== this.geometry.nativeHeight;
			if ((rotationChanged || sizeChanged) && this.activePointers.size > 0) {
				await this.cancelAllActivePointersLocked();
			}
			this.geometry = next;
		});
	}

	dispatchPointers(actions: readonly RoutablePointerAction[]): Promise<TouchDispatchResult> {
		return this.runExclusive(async () => {
			for (const action of actions) {
				if (!isRoutablePointerId(action.pointerId)) {
					return {
						code: "INVALID_POINTER_ID",
						detail: `Pointer ID ${action.pointerId} is outside permitted motor/reflex pools`,
						ok: false,
					};
				}
			}

			if (!this.transport || !this.transport.isConnected()) {
				this.clearLedgerLocal();
				return {
					code: "CAPABILITY_UNAVAILABLE",
					detail: "Persistent Android touch transport is disconnected; shell fallback is forbidden",
					ok: false,
				};
			}

			let dispatched = 0;
			let failed = false;
			let failureDetail = "";

			try {
				if (this.transport.protocol === "scrcpy") {
					for (const action of actions) {
						const { pkt, xPx, yPx } = this.buildScrcpyPacket(action);
						await this.transport.write(pkt);
						this.updateScrcpyLedger(action, xPx, yPx);
						dispatched += 1;
					}
				} else {
					const cmds: MaaTouchCommand[] = [];
					const stagedMutations: (() => void)[] = [];
					const tempFreeSlots = [...this.freeSlots];
					const tempActive = new Map<number, ActivePointerEntry>();
					for (const [pid, entry] of this.activePointers.entries()) {
						tempActive.set(pid, { ...entry });
					}

					for (const action of actions) {
						const { xPx, yPx } = this.toNativePixels(action);
						if (action.phase === "down" || action.phase === "move") {
							let entry = tempActive.get(action.pointerId);
							if (!entry) {
								const nextSlot = tempFreeSlots.shift();
								if (nextSlot === undefined) {
									return {
										code: "SLOT_EXHAUSTED",
										detail: `MaaTouch 10-slot capacity exhausted at pointerId ${action.pointerId}`,
										ok: false,
									};
								}
								entry = { slot: nextSlot, xPx, yPx };
								tempActive.set(action.pointerId, entry);
							} else {
								entry.xPx = xPx;
								entry.yPx = yPx;
							}
							const slot = entry.slot;
							cmds.push({
								kind: action.phase,
								pressure: action.pressure,
								slot,
								xPx,
								yPx,
							});
							stagedMutations.push(() => {
								this.commitMaaTouchPress(action.pointerId, slot, xPx, yPx);
							});
							dispatched += 1;
						} else {
							const existing = tempActive.get(action.pointerId);
							if (!existing) {
								continue;
							}
							const slot = existing.slot;
							tempActive.delete(action.pointerId);
							if (!tempFreeSlots.includes(slot)) {
								tempFreeSlots.push(slot);
								tempFreeSlots.sort((a, b) => a - b);
							}
							cmds.push({ kind: "up", slot });
							stagedMutations.push(() => {
								this.commitMaaTouchRelease(action.pointerId);
							});
							dispatched += 1;
						}
					}

					if (cmds.length > 0) {
						cmds.push({ kind: "commit" });
						await this.transport.write(TEXT_ENCODER.encode(encodeMaaTouchBatch(cmds)));
						for (const mutate of stagedMutations) {
							mutate();
						}
					}
				}
			} catch (err) {
				failed = true;
				failureDetail = err instanceof Error ? err.message : String(err);
			} finally {
				if (failed && this.activePointers.size > 0) {
					await this.cancelAllActivePointersLocked();
				}
			}

			if (failed) {
				return {
					code: "TRANSPORT_WRITE_FAILED",
					detail: failureDetail,
					ok: false,
				};
			}

			return { dispatchedCount: dispatched, ok: true };
		});
	}

	cancelAllActivePointers(): Promise<number> {
		return this.runExclusive(() => this.cancelAllActivePointersLocked());
	}

	private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.mutexTail.then(fn, fn);
		this.mutexTail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private async cancelAllActivePointersLocked(): Promise<number> {
		const entries = [...this.activePointers.entries()].toReversed();
		if (entries.length === 0) {
			return 0;
		}
		try {
			if (this.transport && this.transport.isConnected()) {
				if (this.transport.protocol === "scrcpy") {
					for (const [pointerId, entry] of entries) {
						const pkt = encodeScrcpyTouchEvent({
							action: ANDROID_MOTION_ACTION.CANCEL,
							nativeHeight: this.geometry.nativeHeight,
							nativeWidth: this.geometry.nativeWidth,
							pointerId: BigInt(pointerId),
							pressure: 0,
							xPx: entry.xPx,
							yPx: entry.yPx,
						});
						await this.transport.write(pkt);
					}
				} else {
					const cmds: MaaTouchCommand[] = entries.map(([, entry]) => ({
						kind: "up",
						slot: entry.slot,
					}));
					cmds.push({ kind: "reset" }, { kind: "commit" });
					await this.transport.write(TEXT_ENCODER.encode(encodeMaaTouchBatch(cmds)));
				}
			}
		} catch {
			// Best-effort wire cancellation; local ledger is always cleared in finally.
		} finally {
			this.clearLedgerLocal();
		}
		return entries.length;
	}

	private toNativePixels(action: RoutablePointerAction): {
		readonly xPx: number;
		readonly yPx: number;
	} {
		const rot = rotateNormalizedPoint(action.xNorm, action.yNorm, this.geometry.rotation);
		return {
			xPx: Math.round(rot.x * Math.max(0, this.geometry.nativeWidth - 1)),
			yPx: Math.round(rot.y * Math.max(0, this.geometry.nativeHeight - 1)),
		};
	}

	private buildScrcpyPacket(action: RoutablePointerAction): {
		readonly pkt: Uint8Array;
		readonly xPx: number;
		readonly yPx: number;
	} {
		const { xPx, yPx } = this.toNativePixels(action);
		const motionAction =
			action.phase === "down"
				? ANDROID_MOTION_ACTION.DOWN
				: action.phase === "move"
					? ANDROID_MOTION_ACTION.MOVE
					: action.phase === "up"
						? ANDROID_MOTION_ACTION.UP
						: ANDROID_MOTION_ACTION.CANCEL;
		const pkt = encodeScrcpyTouchEvent({
			action: motionAction,
			nativeHeight: this.geometry.nativeHeight,
			nativeWidth: this.geometry.nativeWidth,
			pointerId: BigInt(action.pointerId),
			pressure: action.phase === "up" || action.phase === "cancel" ? 0 : action.pressure,
			xPx,
			yPx,
		});
		return { pkt, xPx, yPx };
	}

	private updateScrcpyLedger(action: RoutablePointerAction, xPx: number, yPx: number): void {
		if (action.phase === "down" || action.phase === "move") {
			const existing = this.activePointers.get(action.pointerId);
			if (existing) {
				existing.xPx = xPx;
				existing.yPx = yPx;
			} else {
				const slot = this.freeSlots.shift() ?? -1;
				this.activePointers.set(action.pointerId, { slot, xPx, yPx });
			}
		} else {
			this.commitMaaTouchRelease(action.pointerId);
		}
	}

	private commitMaaTouchPress(pointerId: number, slot: number, xPx: number, yPx: number): void {
		const idx = this.freeSlots.indexOf(slot);
		if (idx !== -1) {
			this.freeSlots.splice(idx, 1);
		}
		this.activePointers.set(pointerId, { slot, xPx, yPx });
	}

	private commitMaaTouchRelease(pointerId: number): void {
		const removed = this.activePointers.get(pointerId);
		if (removed) {
			this.activePointers.delete(pointerId);
			if (removed.slot >= 0 && !this.freeSlots.includes(removed.slot)) {
				this.freeSlots.push(removed.slot);
				this.freeSlots.sort((a, b) => a - b);
			}
		}
	}

	private clearLedgerLocal(): void {
		this.activePointers.clear();
		this.freeSlots.length = 0;
		this.freeSlots.push(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);
	}
}
