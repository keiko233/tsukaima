export const TARGET_ACTUATION_LEASE_MS = 4_500;
export const TARGET_APPROVAL_HOLD_LEASE_MS = 16_000;
export const TARGET_MAX_IN_FLIGHT_TOOL_CALLS = 1;
export const APPROVAL_PENDING_MUTEX = "APPROVAL_PENDING_MUTEX" as const;

export type TargetExecutionLeaseKind = "actuation" | "approval_hold";

export type TargetLeaseFailureCode =
	| typeof APPROVAL_PENDING_MUTEX
	| "MAX_IN_FLIGHT_TOOL_CALLS"
	| "TARGET_LEASE_BUSY"
	| "TARGET_LEASE_NOT_FOUND";

export interface TargetExecutionLease {
	readonly acquiredAtMs: number;
	readonly expiresAtMs: number;
	readonly id: string;
	readonly kind: TargetExecutionLeaseKind;
	readonly ownerId?: string | undefined;
	readonly targetId: string;
}

export type TargetLeaseResult =
	| { readonly lease: TargetExecutionLease; readonly ok: true }
	| { readonly code: TargetLeaseFailureCode; readonly ok: false; readonly reason: string };

export interface TargetExecutionLeaseManagerOptions {
	readonly maxInFlightToolCalls?: number | undefined;
	readonly now?: (() => number) | undefined;
}

export interface TargetLeaseAcquireInput {
	readonly kind?: TargetExecutionLeaseKind | undefined;
	readonly ownerId?: string | undefined;
	readonly targetId: string;
}

export interface TargetLeaseUpgradeInput {
	readonly kind: TargetExecutionLeaseKind;
	readonly leaseId: string;
	readonly targetId: string;
}

function leaseDurationMs(kind: TargetExecutionLeaseKind): number {
	return kind === "approval_hold" ? TARGET_APPROVAL_HOLD_LEASE_MS : TARGET_ACTUATION_LEASE_MS;
}

function freezeLease(lease: TargetExecutionLease): TargetExecutionLease {
	return Object.freeze({
		acquiredAtMs: lease.acquiredAtMs,
		expiresAtMs: lease.expiresAtMs,
		id: lease.id,
		kind: lease.kind,
		...(lease.ownerId === undefined ? {} : { ownerId: lease.ownerId }),
		targetId: lease.targetId,
	});
}

/**
 * Coordinates per-target realtime execution with Goal workers.
 *
 * Expiry is lazy (evaluated against the injected clock on every operation), so tests never depend
 * on wall-clock timers. An `approval_hold` lease is also a manager-wide mutex: while it is open,
 * every further mutating call is rejected with `APPROVAL_PENDING_MUTEX`.
 */
export class TargetExecutionLeaseManager {
	readonly maxInFlightToolCalls: number;
	readonly #leases = new Map<string, TargetExecutionLease>();
	readonly #now: () => number;
	#nextLeaseId = 0;

	constructor(options: TargetExecutionLeaseManagerOptions = {}) {
		this.#now = options.now ?? Date.now;
		this.maxInFlightToolCalls = Math.max(
			1,
			Math.trunc(options.maxInFlightToolCalls ?? TARGET_MAX_IN_FLIGHT_TOOL_CALLS),
		);
	}

	acquire(input: TargetLeaseAcquireInput): TargetLeaseResult {
		this.#pruneExpired();
		const nowMs = this.#now();
		const kind = input.kind ?? "actuation";
		const approvalHold = this.#activeApprovalHold();
		if (approvalHold !== undefined) {
			return {
				code: APPROVAL_PENDING_MUTEX,
				ok: false,
				reason: `approval pending for target ${approvalHold.targetId}`,
			};
		}
		if (this.#leases.has(input.targetId)) {
			return {
				code: "TARGET_LEASE_BUSY",
				ok: false,
				reason: `target ${input.targetId} already has a realtime lease`,
			};
		}
		if (this.#leases.size >= this.maxInFlightToolCalls) {
			return {
				code: "MAX_IN_FLIGHT_TOOL_CALLS",
				ok: false,
				reason: `max in-flight tool calls (${this.maxInFlightToolCalls}) reached`,
			};
		}
		const lease = freezeLease({
			acquiredAtMs: nowMs,
			expiresAtMs: nowMs + leaseDurationMs(kind),
			id: `target_lease_${++this.#nextLeaseId}`,
			kind,
			...(input.ownerId === undefined ? {} : { ownerId: input.ownerId }),
			targetId: input.targetId,
		});
		this.#leases.set(input.targetId, lease);
		return { lease, ok: true };
	}

	upgrade(input: TargetLeaseUpgradeInput): TargetLeaseResult {
		this.#pruneExpired();
		const current = this.#leases.get(input.targetId);
		if (current === undefined || current.id !== input.leaseId) {
			return {
				code: "TARGET_LEASE_NOT_FOUND",
				ok: false,
				reason: `no active lease ${input.leaseId} for target ${input.targetId}`,
			};
		}
		const otherApprovalHold = this.#activeApprovalHold(input.targetId);
		if (otherApprovalHold !== undefined) {
			return {
				code: APPROVAL_PENDING_MUTEX,
				ok: false,
				reason: `approval pending for target ${otherApprovalHold.targetId}`,
			};
		}
		const upgraded = freezeLease({
			acquiredAtMs: current.acquiredAtMs,
			expiresAtMs: this.#now() + leaseDurationMs(input.kind),
			id: current.id,
			kind: input.kind,
			...(current.ownerId === undefined ? {} : { ownerId: current.ownerId }),
			targetId: current.targetId,
		});
		this.#leases.set(input.targetId, upgraded);
		return { lease: upgraded, ok: true };
	}

	release(lease: Pick<TargetExecutionLease, "id" | "targetId">): boolean;
	release(targetId: string, leaseId: string): boolean;
	release(
		targetOrLease: string | Pick<TargetExecutionLease, "id" | "targetId">,
		leaseId?: string,
	): boolean {
		this.#pruneExpired();
		const targetId = typeof targetOrLease === "string" ? targetOrLease : targetOrLease.targetId;
		const expectedId = typeof targetOrLease === "string" ? leaseId : targetOrLease.id;
		const current = this.#leases.get(targetId);
		if (current === undefined || expectedId === undefined || current.id !== expectedId) {
			return false;
		}
		this.#leases.delete(targetId);
		return true;
	}

	/** Releases every lease owned by `ownerId`, returning the number of leases removed. */
	releaseByOwner(ownerId: string): number {
		this.#pruneExpired();
		let released = 0;
		for (const [targetId, lease] of this.#leases) {
			if (lease.ownerId !== ownerId) continue;
			this.#leases.delete(targetId);
			released += 1;
		}
		return released;
	}

	/** Releases every active lease, used during server shutdown teardown. */
	releaseAll(): number {
		this.#pruneExpired();
		const released = this.#leases.size;
		this.#leases.clear();
		return released;
	}

	leaseFor(targetId: string): TargetExecutionLease | undefined {
		this.#pruneExpired();
		return this.#leases.get(targetId);
	}

	isLockedByRealtime(targetId: string): boolean {
		this.#pruneExpired();
		return this.#leases.has(targetId);
	}

	isApprovalMutexHeld(): boolean {
		this.#pruneExpired();
		return this.#activeApprovalHold() !== undefined;
	}

	#activeApprovalHold(exceptTargetId?: string): TargetExecutionLease | undefined {
		for (const lease of this.#leases.values()) {
			if (lease.kind === "approval_hold" && lease.targetId !== exceptTargetId) {
				return lease;
			}
		}
		return undefined;
	}

	#pruneExpired(): void {
		const nowMs = this.#now();
		for (const [targetId, lease] of this.#leases) {
			if (nowMs >= lease.expiresAtMs) this.#leases.delete(targetId);
		}
	}
}
