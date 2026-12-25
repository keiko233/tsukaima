import { describe, expect, test } from "bun:test";
import type { MotorDisplayEpoch, MotorTimelineChunk } from "@tsukaima/contracts";
import { ActionAgeGate } from "../src/services/realtime/action-age-gate.ts";
import { transformModelToDevice } from "../src/services/realtime/coord-transform-ledger.ts";
import {
	InputLeaseWatchdog,
	isDestructiveLiveChord,
	type ReleasedInputSnapshot,
} from "../src/services/realtime/input-lease-watchdog.ts";
import {
	MotorTimelinePlayer,
	type MotorSliceDispatchSink,
} from "../src/services/realtime/motor-timeline-player.ts";

const BASE_EPOCH: MotorDisplayEpoch = {
	contentRect: [0, 0, 1920, 1080],
	displayId: 0,
	logicalHeight: 1080,
	logicalWidth: 1920,
	rotation: 0,
	videoHeight: 1080,
	videoWidth: 1920,
};

function createRecordingSink() {
	const keysDown: string[][] = [];
	const keysUp: string[][] = [];
	const mouseRels: Array<{ dx: number; dy: number }> = [];
	const sink: MotorSliceDispatchSink = {
		emitKeysDown: (keys) => keysDown.push([...keys]),
		emitKeysUp: (keys) => keysUp.push([...keys]),
		emitMouseButtons: () => {},
		emitMouseRel: (rel) => mouseRels.push({ dx: rel.dx, dy: rel.dy }),
		emitTouchPointers: () => {},
	};
	return { keysDown, keysUp, mouseRels, sink };
}

describe("Computer Use 3.0 realtime motor safety (adversarial suite)", () => {
	test("ActionAgeGate is immune to NTP skew and rejects forged future timestamps", () => {
		const gate = new ActionAgeGate();
		expect(gate.check({ deviceNowMonoMs: 1_400, maxAgeMs: 500, obsMonoMs: 1_000 }).ok).toBe(true);
		const stale = gate.check({ deviceNowMonoMs: 1_800, maxAgeMs: 500, obsMonoMs: 1_000 });
		expect(stale.ok).toBe(false);
		if (!stale.ok) expect(stale.reason).toBe("STALE_OBSERVATION");

		const forged = gate.check({ deviceNowMonoMs: 1_000, maxAgeMs: 500, obsMonoMs: 1_500 });
		expect(forged.ok).toBe(false);
		if (!forged.ok) expect(forged.reason).toBe("FORGED_FUTURE_TIMESTAMP");
	});

	test("InputLeaseWatchdog auto-releases held keys & Android pointers on heartbeat TTL expiry", () => {
		const releases: ReleasedInputSnapshot[] = [];
		const watchdog = new InputLeaseWatchdog({
			heartbeatTimeoutMs: 1_500,
			onReleaseAll: (snap) => releases.push(snap),
		});
		watchdog.applyKeyState(["w", "shift"], 1_000);
		watchdog.trackPointer(100, "down", 1_000);
		watchdog.trackPointer(101, "down", 1_000);

		expect(watchdog.tick(2_000)).toBeUndefined();
		const released = watchdog.tick(2_600);
		expect(released?.reason).toBe("heartbeat_ttl_expired");
		expect(released?.keys).toEqual(["w", "shift"]);
		expect(released?.pointerIds).toEqual([100, 101]);
		expect(watchdog.heldInputCount).toBe(0);
		expect(releases).toHaveLength(1);
	});

	test("Cross-chunk forbidden chord (RightAlt in Chunk 1 + F4 in Chunk 2) is blocked", () => {
		const watchdog = new InputLeaseWatchdog();
		expect(watchdog.applyKeyState(["rightalt"], 100).ok).toBe(true);
		const blocked = watchdog.applyKeyState(["f4"], 133);
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.reason).toBe("FORBIDDEN_CHORD");
		expect(isDestructiveLiveChord(["leftctrl", "leftalt", "f2"])).toBe(true);
		expect(isDestructiveLiveChord(["w", "shift", "space"])).toBe(false);
	});

	test("RTC cut_at_seq diffs held keys cleanly, resolves SOCD, and drops replayed seq", () => {
		const rec = createRecordingSink();
		const watchdog = new InputLeaseWatchdog();
		const player = new MotorTimelinePlayer({ sink: rec.sink, watchdog });

		const chunk1: MotorTimelineChunk = {
			chunkId: "c1",
			epoch: BASE_EPOCH,
			hardTtlMs: 1_500,
			maxAgeMs: 800,
			mergeMode: "cut_at_seq",
			obsMonoMs: 1_000,
			seq: 1,
			sliceMs: 33,
			slices: [
				{ dtOffsetMs: 0, keysDown: ["a"], mouseButtons: 0, mouseRel: { dx: 10, dy: 0 } },
				{ dtOffsetMs: 33, keysDown: ["a"], mouseButtons: 0, mouseRel: { dx: 10, dy: 0 } },
			],
			socdPolicy: "last_input_wins",
		};
		// Preempt chunk 1 right after slice 0 so slice 1's mouseRel is never double-counted
		const r1 = player.executeChunk(
			chunk1,
			(_, dt) => ({ activeEpoch: BASE_EPOCH, deviceNowMonoMs: 1_050 + dt }),
			() => rec.mouseRels.length >= 1,
		);
		expect(r1.ok).toBe(true);
		expect(rec.mouseRels).toEqual([{ dx: 10, dy: 0 }]);

		const chunk2: MotorTimelineChunk = {
			...chunk1,
			chunkId: "c2",
			seq: 2,
			slices: [
				{ dtOffsetMs: 0, keysDown: ["a", "d"], mouseButtons: 0, mouseRel: { dx: 5, dy: 0 } },
			],
		};
		const r2 = player.executeChunk(chunk2, () => ({
			activeEpoch: BASE_EPOCH,
			deviceNowMonoMs: 1_100,
		}));
		expect(r2.ok).toBe(true);
		// last_input_wins releases "a" and presses "d"
		expect(rec.keysUp.flat()).toContain("a");
		expect(watchdog.heldKeys.has("d")).toBe(true);
		expect(watchdog.heldKeys.has("a")).toBe(false);

		// Replaying seq=1 is rejected out-of-order
		const replay = player.executeChunk(chunk1, () => ({
			activeEpoch: BASE_EPOCH,
			deviceNowMonoMs: 1_120,
		}));
		expect(replay.ok).toBe(false);
		expect(replay.abortedReason).toBe("ABORTED_OUT_OF_ORDER_SEQ");
	});

	test("Mid-chunk focus steal immediately aborts and releases all held keys", () => {
		const rec = createRecordingSink();
		const watchdog = new InputLeaseWatchdog();
		const player = new MotorTimelinePlayer({ sink: rec.sink, watchdog });

		const chunk: MotorTimelineChunk = {
			chunkId: "c-focus",
			epoch: BASE_EPOCH,
			expectedWindowId: "game-01",
			hardTtlMs: 1_500,
			maxAgeMs: 800,
			mergeMode: "cut_at_seq",
			obsMonoMs: 1_000,
			seq: 1,
			sliceMs: 33,
			slices: [
				{ dtOffsetMs: 0, keysDown: ["w"], mouseButtons: 0 },
				{ dtOffsetMs: 33, keysDown: ["w", "enter"], mouseButtons: 0 },
			],
			socdPolicy: "last_input_wins",
		};
		const res = player.executeChunk(chunk, (idx, dt) => ({
			activeEpoch: BASE_EPOCH,
			activeWindowId: idx === 0 ? "game-01" : "os-confirm-dialog",
			deviceNowMonoMs: 1_050 + dt,
		}));
		expect(res.ok).toBe(false);
		expect(res.abortedReason).toBe("ABORTED_FOCUS_LOST");
		expect(res.appliedSlices).toBe(1);
		expect(res.releasedOnAbort?.keys).toEqual(["w"]);
		expect(rec.keysDown.flat()).not.toContain("enter");
	});

	test("4-space coordinate ledger handles letterbox/cutout/rotation and rejects OOB/NaN fail-closed", () => {
		const epoch = {
			contentRect: { height: 2_200, width: 960, x: 60, y: 96 },
			deviceScaleFactor: 1.5,
			displayEpoch: 1,
			displayId: 0,
			logicalOriginX: 0,
			logicalOriginY: 0,
			logicalViewportSize: { height: 1_600, width: 720 },
			physicalCaptureSize: { height: 2_400, width: 1_080 },
			rotation: 90 as const,
		};
		const origin = transformModelToDevice(epoch, 0, 0);
		expect(origin.ok).toBe(true);
		if (origin.ok) {
			expect(origin.audit.physicalX).toBeGreaterThanOrEqual(60);
			expect(origin.audit.physicalY).toBeGreaterThanOrEqual(96);
			expect(origin.audit.roundTripErrorPx).toBeLessThanOrEqual(1.0);
		}
		expect(transformModelToDevice(epoch, -1, 500).ok).toBe(false);
		expect(transformModelToDevice(epoch, 1_001, 500).ok).toBe(false);
		expect(transformModelToDevice(epoch, Number.NaN, 500).ok).toBe(false);
	});
});
