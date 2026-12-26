import { describe, expect, test } from "bun:test";
import {
	CHUNK_POINTER_ID_MIN,
	CoordLedgerEpochSchema,
	MotorTimelineChunkSchema,
	PlaneCapabilitiesSchema,
} from "@tsukaima/contracts";
import { ActionAgeGate } from "./action-age-gate.ts";
import { CoordTransformLedger } from "./coord-transform-ledger.ts";
import { InputLeaseWatchdog, type InputReleaseEvent } from "./input-lease-watchdog.ts";
import { MotorTimelinePlayer, applySocdResolution } from "./motor-timeline-player.ts";

const BASE_EPOCH = CoordLedgerEpochSchema.parse({
	contentRect: [0, 0, 1920, 1080],
	logicalHeight: 1080,
	logicalWidth: 1920,
	rotation: 0,
	scaleFactor: 1,
	videoHeight: 1080,
	videoWidth: 1920,
});

const FULL_CAPS = PlaneCapabilitiesSchema.parse({
	hasRealtimeTouchTransport: true,
	hasRelativePointerTransport: true,
	planeId: "linux:host",
});

describe("Computer Use 3.0 v2 pure-memory motor runtime", () => {
	test("ActionAgeGate enforces monotonic live-clock age and rejects future clock skew or NaN", () => {
		const gate = new ActionAgeGate({ clockSkewToleranceMs: 20, maxActionAgeMs: 400 });
		expect(gate.evaluate(1_000, 1_250)).toEqual({ ageMs: 250, allowed: true });
		expect(gate.evaluate(1_000, 1_450)).toEqual({
			ageMs: 450,
			allowed: false,
			reason: "stale_action",
		});
		expect(gate.evaluate(1_100, 1_000)).toEqual({
			ageMs: -100,
			allowed: false,
			reason: "future_clock_skew",
		});
		expect(gate.evaluate(Number.NaN, 1_000).allowed).toBe(false);
		expect(gate.getStats()).toEqual({
			acceptedCount: 1,
			maxObservedAgeMs: 450,
			rejectedClockSkewCount: 2,
			rejectedStaleCount: 1,
		});
	});

	test("InputLeaseWatchdog releases held inputs on TTL expiry, focus hijack, and human preemption", () => {
		const releases: InputReleaseEvent[] = [];
		const watchdog = new InputLeaseWatchdog({
			leaseTtlMs: 500,
			onRelease: (ev) => releases.push(ev),
		});

		watchdog.updateHeldState("ep-1", 100, {
			activePointers: [100, 101],
			keysDown: ["w", "shift"],
			mouseButtons: 1,
		});
		expect(watchdog.heldCount()).toBe(5);

		const hijack = watchdog.tick(200, "ep-2");
		expect(hijack?.reason).toBe("focus_hijack");
		expect(hijack?.pointersCancelled).toEqual([101, 100]);
		expect(watchdog.heldCount()).toBe(0);

		watchdog.updateHeldState("ep-2", 300, { keysDown: ["space"] });
		expect(watchdog.tick(801, "ep-2")?.reason).toBe("ttl_expired");
		expect(releases).toHaveLength(2);
	});

	test("CoordTransformLedger preserves <= 1px roundtrip across scales, rotations, and letterboxed contentRect", () => {
		const scales = [1, 1.25, 1.5, 1.75, 2];
		const rotations = [0, 90, 180, 270] as const;

		for (const scaleFactor of scales) {
			for (const rotation of rotations) {
				const ledger = new CoordTransformLedger(
					CoordLedgerEpochSchema.parse({
						contentRect: [80, 40, 1120, 640],
						logicalHeight: 720,
						logicalWidth: 1280,
						rotation,
						scaleFactor,
						videoHeight: 720,
						videoWidth: 1280,
					}),
				);
				const mapped = ledger.normalizedToAllSpaces(0.37, 0.64);
				const backDev = ledger.deviceToNormalized(mapped.device.x, mapped.device.y);
				const backVid = ledger.videoToNormalized(mapped.video.x, mapped.video.y);
				const devW = Math.round(1280 * scaleFactor);
				const devH = Math.round(720 * scaleFactor);
				expect(Math.abs((backDev.x - 0.37) * devW)).toBeLessThanOrEqual(1);
				expect(Math.abs((backDev.y - 0.64) * devH)).toBeLessThanOrEqual(1);
				expect(Math.abs((backVid.x - 0.37) * 1120)).toBeLessThanOrEqual(1);
				expect(Math.abs((backVid.y - 0.64) * 640)).toBeLessThanOrEqual(1);
			}
		}
	});

	test("MotorTimelinePlayer enforces cut_at_seq handoff, chord/pointer/button auto-release, and SOCD", () => {
		const watchdog = new InputLeaseWatchdog({ leaseTtlMs: 500 });
		const player = new MotorTimelinePlayer({ capabilities: FULL_CAPS, watchdog });

		const chunk1 = MotorTimelineChunkSchema.parse({
			chunkId: "c1",
			epoch: BASE_EPOCH,
			obsMonoMs: 1_000,
			planeId: "linux:host",
			seq: 1,
			sliceMs: 33,
			slices: [
				{
					dtOffsetMs: 0,
					keysDown: ["w", "shift"],
					mouseButtons: 1,
					mouseRel: { dx: 10, dy: 0 },
					pointers: [
						{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN, pressure: 1, xNorm: 0.4, yNorm: 0.6 },
					],
				},
				{ dtOffsetMs: 33, keysDown: ["w", "shift"], mouseButtons: 1, mouseRel: { dx: 10, dy: 0 } },
				{
					dtOffsetMs: 66,
					keysDown: ["w"],
					mouseButtons: 0,
					pointers: [
						{ phase: "up", pointerId: CHUNK_POINTER_ID_MIN, pressure: 0, xNorm: 0.4, yNorm: 0.6 },
					],
				},
			],
			surfaceEpoch: "ep-1",
		});

		expect(player.enqueueChunk(chunk1, 1_050)).toEqual({
			accepted: true,
			cutPreviousSeq: null,
			queuedSlices: 3,
		});
		const first = player.advance(1_050, "ep-1");
		expect(first).toHaveLength(1);
		expect(first[0]?.keysDown).toEqual(["w", "shift"]);
		expect(watchdog.snapshot().activePointers).toEqual([100]);
		expect(player.pendingSliceCount()).toBe(2);

		// Chunk 2 cuts slices 1..2 of Chunk 1 and omits pointer 100 & mouseButtons 1:
		// player must auto-cancel pointer 100 and report mouseButtonsReleased = 1!
		const chunk2 = MotorTimelineChunkSchema.parse({
			chunkId: "c2",
			epoch: BASE_EPOCH,
			obsMonoMs: 1_060,
			planeId: "linux:host",
			seq: 2,
			sliceMs: 33,
			slices: [{ dtOffsetMs: 0, keysDown: ["w", "a", "d"], mouseRel: { dx: -5, dy: 2 } }],
			socdPolicy: "neutral",
			surfaceEpoch: "ep-1",
		});

		expect(player.enqueueChunk(chunk2, 1_070)).toEqual({
			accepted: true,
			cutPreviousSeq: 1,
			queuedSlices: 1,
		});
		const second = player.advance(1_070, "ep-1");
		expect(second).toHaveLength(1);
		expect(second[0]?.keysDown).toEqual(["w"]);
		expect(second[0]?.keysReleased).toEqual(["shift"]);
		expect(second[0]?.mouseButtonsReleased).toBe(1);
		expect(second[0]?.pointersAutoCancelled).toEqual([100]);
		expect(second[0]?.pointers[0]).toMatchObject({ phase: "cancel", pointerId: 100 });
		expect(watchdog.snapshot().activePointers).toEqual([]);
		expect(second[0]?.mouseRel).toEqual({ dx: -5, dy: 2, wheel: 0 });
	});

	test("MotorTimelinePlayer fails closed on planeId mismatch or missing touch capability", () => {
		const noTouchCaps = PlaneCapabilitiesSchema.parse({
			hasRealtimeTouchTransport: false,
			hasRelativePointerTransport: true,
			planeId: "android:waydroid",
		});
		const player = new MotorTimelinePlayer({ capabilities: noTouchCaps });

		const wrongPlaneChunk = MotorTimelineChunkSchema.parse({
			chunkId: "wrong-plane",
			epoch: BASE_EPOCH,
			obsMonoMs: 100,
			planeId: "linux:host",
			seq: 1,
			sliceMs: 33,
			slices: [{ dtOffsetMs: 0, keysDown: ["w"] }],
			surfaceEpoch: "ep-a",
		});
		const mismatch = player.enqueueChunk(wrongPlaneChunk, 120);
		expect(mismatch).toMatchObject({ accepted: false, code: "PLANE_ID_MISMATCH" });

		const touchChunk = MotorTimelineChunkSchema.parse({
			chunkId: "touch-1",
			epoch: BASE_EPOCH,
			obsMonoMs: 100,
			planeId: "android:waydroid",
			seq: 1,
			sliceMs: 33,
			slices: [
				{
					dtOffsetMs: 0,
					pointers: [{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN, xNorm: 0.5, yNorm: 0.5 }],
				},
			],
			surfaceEpoch: "ep-a",
		});

		const res = player.enqueueChunk(touchChunk, 120);
		expect(res.accepted).toBe(false);
		if (!res.accepted) {
			expect(res.code).toBe("CAPABILITY_UNAVAILABLE");
		}
	});

	test("applySocdResolution handles last_input_wins and first_input_wins", () => {
		expect(applySocdResolution(["a", "d"], "last_input_wins", new Set(["a"]))).toEqual(["d"]);
		expect(applySocdResolution(["a", "d"], "first_input_wins", new Set(["a"]))).toEqual(["a"]);
	});
});
