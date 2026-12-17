import { describe, expect, test } from "bun:test";
import {
	APPROVAL_PENDING_MUTEX,
	TARGET_ACTUATION_LEASE_MS,
	TARGET_APPROVAL_HOLD_LEASE_MS,
	TARGET_MAX_IN_FLIGHT_TOOL_CALLS,
	TargetExecutionLeaseManager,
} from "../src/services/realtime/target-execution-lease.ts";

const START_MS = 10_000_000;

function fixture() {
	const clock = { current: START_MS };
	const manager = new TargetExecutionLeaseManager({ now: () => clock.current });
	return { clock, manager };
}

describe("TargetExecutionLeaseManager", () => {
	test("acquires a 4.5s actuation lease and expires it lazily against the injected clock", () => {
		const { clock, manager } = fixture();
		expect(manager.maxInFlightToolCalls).toBe(TARGET_MAX_IN_FLIGHT_TOOL_CALLS);

		const acquired = manager.acquire({
			kind: "actuation",
			ownerId: "rtc_session_a",
			targetId: "linux:demo:target",
		});
		expect(acquired.ok).toBe(true);
		if (!acquired.ok) throw new Error("expected lease");
		expect(acquired.lease).toMatchObject({
			acquiredAtMs: START_MS,
			expiresAtMs: START_MS + TARGET_ACTUATION_LEASE_MS,
			kind: "actuation",
			ownerId: "rtc_session_a",
			targetId: "linux:demo:target",
		});
		expect(manager.isLockedByRealtime("linux:demo:target")).toBe(true);

		clock.current += TARGET_ACTUATION_LEASE_MS - 1;
		expect(manager.isLockedByRealtime("linux:demo:target")).toBe(true);
		clock.current += 1;
		expect(manager.isLockedByRealtime("linux:demo:target")).toBe(false);
		expect(manager.leaseFor("linux:demo:target")).toBeUndefined();
	});

	test("enforces one in-flight tool call across targets without blocking same-target reporting", () => {
		const { manager } = fixture();
		expect(manager.acquire({ targetId: "linux:demo:a" }).ok).toBe(true);

		expect(manager.acquire({ targetId: "linux:demo:a" })).toEqual({
			code: "TARGET_LEASE_BUSY",
			ok: false,
			reason: "target linux:demo:a already has a realtime lease",
		});
		expect(manager.acquire({ targetId: "linux:demo:b" })).toEqual({
			code: "MAX_IN_FLIGHT_TOOL_CALLS",
			ok: false,
			reason: "max in-flight tool calls (1) reached",
		});
	});

	test("upgrades to a 16s approval hold that blocks every other mutating acquire until expiry", () => {
		const { clock, manager } = fixture();
		const acquired = manager.acquire({ targetId: "linux:demo:a" });
		if (!acquired.ok) throw new Error("expected lease");

		clock.current += 1_000;
		const upgraded = manager.upgrade({
			kind: "approval_hold",
			leaseId: acquired.lease.id,
			targetId: "linux:demo:a",
		});
		expect(upgraded.ok).toBe(true);
		if (!upgraded.ok) throw new Error("expected upgraded lease");
		expect(upgraded.lease).toMatchObject({
			acquiredAtMs: START_MS,
			expiresAtMs: START_MS + 1_000 + TARGET_APPROVAL_HOLD_LEASE_MS,
			kind: "approval_hold",
		});
		expect(manager.isApprovalMutexHeld()).toBe(true);

		expect(manager.acquire({ targetId: "linux:demo:a" })).toEqual({
			code: APPROVAL_PENDING_MUTEX,
			ok: false,
			reason: "approval pending for target linux:demo:a",
		});
		expect(manager.acquire({ targetId: "linux:demo:b" })).toEqual({
			code: APPROVAL_PENDING_MUTEX,
			ok: false,
			reason: "approval pending for target linux:demo:a",
		});

		clock.current += TARGET_APPROVAL_HOLD_LEASE_MS;
		expect(manager.isApprovalMutexHeld()).toBe(false);
		expect(manager.isLockedByRealtime("linux:demo:b")).toBe(false);
		expect(manager.acquire({ targetId: "linux:demo:b" }).ok).toBe(true);
	});

	test("upgrade rejects a stale or unknown lease id and preserves the active lease", () => {
		const { manager } = fixture();
		const acquired = manager.acquire({ targetId: "linux:demo:a" });
		if (!acquired.ok) throw new Error("expected lease");

		expect(
			manager.upgrade({
				kind: "approval_hold",
				leaseId: "target_lease_stale",
				targetId: "linux:demo:a",
			}),
		).toEqual({
			code: "TARGET_LEASE_NOT_FOUND",
			ok: false,
			reason: "no active lease target_lease_stale for target linux:demo:a",
		});
		expect(manager.leaseFor("linux:demo:a")?.id).toBe(acquired.lease.id);
		expect(manager.leaseFor("linux:demo:a")?.kind).toBe("actuation");
	});

	test("release is idempotent and a stale lease id cannot release a newer lease", () => {
		const { clock, manager } = fixture();
		const first = manager.acquire({ targetId: "linux:demo:a" });
		if (!first.ok) throw new Error("expected lease");

		expect(manager.release("linux:demo:a", first.lease.id)).toBe(true);
		expect(manager.release("linux:demo:a", first.lease.id)).toBe(false);
		expect(manager.release(first.lease)).toBe(false);
		expect(manager.isLockedByRealtime("linux:demo:a")).toBe(false);

		const second = manager.acquire({ targetId: "linux:demo:a" });
		if (!second.ok) throw new Error("expected second lease");
		expect(manager.release("linux:demo:a", first.lease.id)).toBe(false);
		expect(manager.isLockedByRealtime("linux:demo:a")).toBe(true);

		clock.current += TARGET_ACTUATION_LEASE_MS;
		expect(manager.release(second.lease)).toBe(false);
		expect(manager.isLockedByRealtime("linux:demo:a")).toBe(false);
	});

	test("releases leases by owner and releases all leases during teardown", () => {
		const { manager } = fixture();
		const multi = new TargetExecutionLeaseManager({
			maxInFlightToolCalls: 2,
			now: () => START_MS,
		});
		expect(multi.acquire({ ownerId: "rtc_owner_a", targetId: "linux:demo:a" }).ok).toBe(true);
		expect(multi.acquire({ ownerId: "rtc_owner_b", targetId: "linux:demo:b" }).ok).toBe(true);

		expect(multi.releaseByOwner("rtc_owner_a")).toBe(1);
		expect(multi.releaseByOwner("rtc_owner_a")).toBe(0);
		expect(multi.isLockedByRealtime("linux:demo:a")).toBe(false);
		expect(multi.isLockedByRealtime("linux:demo:b")).toBe(true);

		expect(multi.releaseAll()).toBe(1);
		expect(multi.isLockedByRealtime("linux:demo:b")).toBe(false);
		expect(multi.releaseAll()).toBe(0);
		expect(manager.maxInFlightToolCalls).toBe(1);
	});
});
