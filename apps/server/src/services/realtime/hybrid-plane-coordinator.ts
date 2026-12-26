import type {
	CrossPlaneGateInput,
	LxcFreezerState,
	PlaneBindingContract,
} from "@tsukaima/contracts";
import { evaluateCrossPlaneGate } from "./cross-plane-gate.ts";

export interface PreemptionFenceToken {
	readonly epoch: number;
	readonly leaseEpoch?: number | undefined;
	readonly preempted: boolean;
}

export interface GuestDispatchGuardResult {
	readonly allowed: boolean;
	readonly code:
		| "ALLOWED"
		| "LEASE_NOT_HELD_BY_GUEST"
		| "PREEMPTED_OR_EPOCH_MISMATCH"
		| "CANCEL_SWEEP_REQUIRED"
		| "ERR_MULTI_WINDOWS_FORBIDDEN"
		| "ERR_HOST_FOCUS_MISMATCH"
		| "ERR_HOST_MODAL_OCCLUDED"
		| "ERR_LXC_CONTAINER_FROZEN"
		| "ERR_GUEST_FOCUS_DENIED"
		| "ERR_STALE_GEOMETRY";
	readonly requiresCancelSweep: boolean;
}

export interface ClipboardBridgePort {
	writeGuestClipboard(text: string): Promise<void>;
	writeHostClipboard(text: string): Promise<void>;
}

/**
 * Dual-target Linux + Waydroid hybrid plane coordinator.
 *
 * Security & correctness invariants:
 * - Single shared monotonic `preemptionEpoch` + `leaseEpoch` fence across host + bound guest.
 *   Host human input immediately invalidates guest tokens in 1 tick, revokes guest lease
 *   ownership back to host, and triggers guest ACTION_CANCEL sweep.
 * - `admitGuestDispatch` requires `activeLeasePlaneId === guestPlaneId` and refuses
 *   `handoffLease(guestPlaneId)` while preempted, frozen, or awaiting cancel sweep.
 * - Detects LXC `THAWED -> FROZEN/FREEZING` transitions, drops queued guest inputs,
 *   increments `leaseEpoch`, and forces a post-thaw `ACTION_CANCEL` sweep before
 *   any new input is admitted.
 * - Explicit clipboard bridge between host Wayland and guest ADB.
 */
export class HybridPlaneCoordinator {
	readonly contract: PlaneBindingContract;
	private preemptionEpoch = 0;
	private preempted = false;
	private leaseEpoch = 0;
	private freezerState: LxcFreezerState = "THAWED";
	private needsCancelSweep = false;
	private activeLeasePlaneId: string;
	private queuedGuestActions = 0;
	private readonly onGuestCancelSweep: ((reason: string) => void) | undefined;

	constructor(options: {
		readonly contract: PlaneBindingContract;
		readonly onGuestCancelSweep?: ((reason: string) => void) | undefined;
	}) {
		this.contract = options.contract;
		this.activeLeasePlaneId = options.contract.hostPlaneId;
		this.onGuestCancelSweep = options.onGuestCancelSweep;
	}

	issueFenceToken(): PreemptionFenceToken {
		return {
			epoch: this.preemptionEpoch,
			leaseEpoch: this.leaseEpoch,
			preempted: this.preempted,
		};
	}

	getLeaseEpoch(): number {
		return this.leaseEpoch;
	}

	getActiveLeasePlaneId(): string {
		return this.activeLeasePlaneId;
	}

	getQueuedGuestActionCount(): number {
		return this.queuedGuestActions;
	}

	recordGuestQueuedActions(count: number): void {
		if (this.preempted || this.freezerState !== "THAWED" || !Number.isFinite(count)) {
			this.queuedGuestActions = 0;
			return;
		}
		this.queuedGuestActions = Math.max(0, Math.floor(count));
	}

	/**
	 * Invoked immediately when human input is observed on the host plane.
	 * Atomically bumps the shared monotonic preemptionEpoch, revokes lease to host,
	 * drops guest queue, and invokes guest ACTION_CANCEL sweep.
	 */
	triggerHostHumanPreempt(): PreemptionFenceToken {
		this.preempted = true;
		this.preemptionEpoch += 1;
		this.leaseEpoch += 1;
		this.activeLeasePlaneId = this.contract.hostPlaneId;
		this.queuedGuestActions = 0;
		this.needsCancelSweep = true;
		this.onGuestCancelSweep?.("host_human_preempt");
		return this.issueFenceToken();
	}

	resumeAfterPreempt(): PreemptionFenceToken {
		this.preempted = false;
		this.preemptionEpoch += 1;
		return this.issueFenceToken();
	}

	/**
	 * Handles LXC freezer transitions. `THAWED -> FROZEN/FREEZING` drops queued guest
	 * actions, increments leaseEpoch, and marks `needsCancelSweep = true` so the
	 * very first packet after thawing must be `ACTION_CANCEL`.
	 */
	updateLxcFreezerState(nextState: LxcFreezerState): {
		readonly droppedQueue: boolean;
		readonly leaseEpoch: number;
		readonly needsCancelSweep: boolean;
	} {
		const wasThawed = this.freezerState === "THAWED";
		this.freezerState = nextState;
		if (nextState !== "THAWED") {
			this.queuedGuestActions = 0;
			if (wasThawed) {
				this.leaseEpoch += 1;
				this.needsCancelSweep = true;
				return {
					droppedQueue: true,
					leaseEpoch: this.leaseEpoch,
					needsCancelSweep: true,
				};
			}
		}
		return {
			droppedQueue: false,
			leaseEpoch: this.leaseEpoch,
			needsCancelSweep: this.needsCancelSweep,
		};
	}

	/**
	 * Marks that the post-thaw / post-preempt ACTION_CANCEL sweep has been
	 * flushed to the guest touch router.
	 */
	acknowledgeCancelSweep(): void {
		this.needsCancelSweep = false;
	}

	handoffLease(targetPlaneId: string): number {
		if (
			targetPlaneId !== this.contract.hostPlaneId &&
			targetPlaneId !== this.contract.guestPlaneId
		) {
			throw new Error(`Unknown planeId for binding ${this.contract.bindingId}: ${targetPlaneId}`);
		}
		if (targetPlaneId === this.contract.guestPlaneId) {
			if (this.preempted) {
				throw new Error(
					"Cannot handoff input lease to guest while host human preemption is active",
				);
			}
			if (this.freezerState !== "THAWED") {
				throw new Error(`Cannot handoff input lease to guest while LXC is ${this.freezerState}`);
			}
			if (this.needsCancelSweep) {
				throw new Error(
					"Cannot handoff input lease to guest before pending ACTION_CANCEL sweep is acknowledged",
				);
			}
		}
		if (targetPlaneId !== this.activeLeasePlaneId) {
			if (this.activeLeasePlaneId === this.contract.guestPlaneId) {
				this.queuedGuestActions = 0;
				this.onGuestCancelSweep?.("lease_handoff_to_host");
			}
			this.activeLeasePlaneId = targetPlaneId;
			this.leaseEpoch += 1;
		}
		return this.leaseEpoch;
	}

	admitGuestDispatch(
		token: PreemptionFenceToken,
		gateInput: CrossPlaneGateInput,
	): GuestDispatchGuardResult {
		if (
			this.preempted ||
			token.preempted ||
			token.epoch !== this.preemptionEpoch ||
			(token.leaseEpoch !== undefined && token.leaseEpoch !== this.leaseEpoch)
		) {
			this.queuedGuestActions = 0;
			this.onGuestCancelSweep?.("fence_epoch_mismatch");
			return {
				allowed: false,
				code: "PREEMPTED_OR_EPOCH_MISMATCH",
				requiresCancelSweep: true,
			};
		}

		const gate = evaluateCrossPlaneGate({
			...gateInput,
			freezerState: this.freezerState,
		});
		if (!gate.allowed) {
			return {
				allowed: false,
				code: gate.code,
				requiresCancelSweep: this.needsCancelSweep,
			};
		}

		if (this.needsCancelSweep) {
			return {
				allowed: false,
				code: "CANCEL_SWEEP_REQUIRED",
				requiresCancelSweep: true,
			};
		}

		if (this.activeLeasePlaneId !== this.contract.guestPlaneId) {
			return {
				allowed: false,
				code: "LEASE_NOT_HELD_BY_GUEST",
				requiresCancelSweep: false,
			};
		}

		return {
			allowed: true,
			code: "ALLOWED",
			requiresCancelSweep: false,
		};
	}

	async bridgeClipboard(
		direction: "host_to_guest" | "guest_to_host",
		text: string,
		port: ClipboardBridgePort,
	): Promise<void> {
		if (direction === "host_to_guest") {
			await port.writeGuestClipboard(text);
		} else {
			await port.writeHostClipboard(text);
		}
	}
}
