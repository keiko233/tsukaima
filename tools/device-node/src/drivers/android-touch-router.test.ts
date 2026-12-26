import { describe, expect, test } from "bun:test";
import {
	CHUNK_POINTER_ID_MIN,
	REFLEX_POINTER_ID_MIN,
	reflexTapToPointerActions,
} from "@tsukaima/contracts";
import { AndroidTouchRouter, type TouchTransportChannel } from "./android-touch-router.ts";
import { encodeMaaTouchBatch, encodeMaaTouchCommand } from "./maatouch-protocol.ts";
import {
	ANDROID_MOTION_ACTION,
	SCRCPY_TOUCH_PACKET_BYTES,
	decodeScrcpyTouchEvent,
	encodeScrcpyTouchEvent,
} from "./scrcpy-control-codec.ts";

describe("Computer Use 3.0 v2 Android low-latency touch transport", () => {
	test("scrcpy 32-byte codec roundtrips, scales >65535 dimensions, zeros UP pressure, and rejects NaN", () => {
		const pkt = encodeScrcpyTouchEvent({
			action: ANDROID_MOTION_ACTION.DOWN,
			actionButton: 1,
			buttons: 1,
			nativeHeight: 1080,
			nativeWidth: 1920,
			pointerId: 105n,
			pressure: 0.75,
			xPx: 960,
			yPx: 540,
		});
		expect(pkt.byteLength).toBe(SCRCPY_TOUCH_PACKET_BYTES);
		const decoded = decodeScrcpyTouchEvent(pkt);
		expect(decoded.action).toBe(ANDROID_MOTION_ACTION.DOWN);
		expect(decoded.pointerId).toBe(105n);
		expect(decoded.xPx).toBe(960);
		expect(decoded.yPx).toBe(540);
		expect(decoded.nativeWidth).toBe(1920);
		expect(decoded.nativeHeight).toBe(1080);
		expect(Math.abs(decoded.pressure - 0.75)).toBeLessThan(0.001);

		// Oversized >65535 dimension scales xPx < screenWidth
		const hiRes = decodeScrcpyTouchEvent(
			encodeScrcpyTouchEvent({
				action: ANDROID_MOTION_ACTION.MOVE,
				nativeHeight: 70_000,
				nativeWidth: 70_000,
				pointerId: 100n,
				pressure: 1,
				xPx: 69_999,
				yPx: 35_000,
			}),
		);
		expect(hiRes.nativeWidth).toBe(65_535);
		expect(hiRes.xPx).toBe(65_534);
		expect(hiRes.xPx).toBeLessThan(hiRes.nativeWidth);

		// UP forces pressure = 0 even if caller passed 0.9
		const upDecoded = decodeScrcpyTouchEvent(
			encodeScrcpyTouchEvent({
				action: ANDROID_MOTION_ACTION.UP,
				nativeHeight: 1080,
				nativeWidth: 1920,
				pointerId: 100n,
				pressure: 0.9,
				xPx: 100,
				yPx: 200,
			}),
		);
		expect(upDecoded.pressure).toBe(0);

		expect(() =>
			encodeScrcpyTouchEvent({
				action: ANDROID_MOTION_ACTION.DOWN,
				nativeHeight: 1080,
				nativeWidth: 1920,
				pointerId: 100n,
				pressure: 1,
				xPx: Number.NaN,
				yPx: 100,
			}),
		).toThrow();
	});

	test("MaaTouch encoder formats d/m/u/c/r commands without built-in wait pacing and rejects NaN", () => {
		const stream = encodeMaaTouchBatch([
			{ kind: "down", pressure: 1, slot: 0, xPx: 100, yPx: 200 },
			{ kind: "commit" },
			{ kind: "up", slot: 0 },
			{ kind: "commit" },
		]);
		expect(stream).toBe("d 0 100 200 50\nc\nu 0\nc\n");
		expect(stream).not.toContain("w ");
		expect(() =>
			encodeMaaTouchCommand({ kind: "down", pressure: 1, slot: 0, xPx: Number.NaN, yPx: 10 }),
		).toThrow();
	});

	test("AndroidTouchRouter rotates coordinates on 90/180/270, routes reflex 200..215 taps, and sweeps ACTION_CANCEL", async () => {
		const writes: Uint8Array[] = [];
		const channel: TouchTransportChannel = {
			isConnected: () => true,
			protocol: "scrcpy",
			write: async (buf) => {
				writes.push(buf);
			},
		};
		const router = new AndroidTouchRouter(channel, {
			nativeHeight: 2400,
			nativeWidth: 1080,
			rotation: 90,
		});

		// rotation=90: (x=0.2, y=0.1) -> rot=(1-0.1, 0.2)=(0.9, 0.2)
		const res = await router.dispatchPointers([
			{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN, pressure: 1, xNorm: 0.2, yNorm: 0.1 },
			{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN + 1, pressure: 1, xNorm: 0.8, yNorm: 0.7 },
		]);
		expect(res).toEqual({ dispatchedCount: 2, ok: true });
		const firstDecoded = decodeScrcpyTouchEvent(writes[0]!);
		expect(firstDecoded.xPx).toBe(Math.round(0.9 * 1079));
		expect(firstDecoded.yPx).toBe(Math.round(0.2 * 2399));
		expect(router.getActivePointerIds()).toEqual([100, 101]);

		await router.setDisplayGeometry({ nativeHeight: 1080, nativeWidth: 2400, rotation: 0 });
		expect(router.getActivePointerIds()).toEqual([]);
		expect(writes).toHaveLength(4);
		expect(decodeScrcpyTouchEvent(writes[2]!).action).toBe(ANDROID_MOTION_ACTION.CANCEL);
		expect(decodeScrcpyTouchEvent(writes[2]!).pointerId).toBe(101n);
		expect(decodeScrcpyTouchEvent(writes[3]!).pointerId).toBe(100n);

		// Reflex tap (pointerId 200..215) routes cleanly via reflexTapToPointerActions
		const reflexPair = reflexTapToPointerActions({
			op: "tap",
			pointerId: REFLEX_POINTER_ID_MIN,
			xNorm: 0.5,
			yNorm: 0.5,
		});
		const reflexRes = await router.dispatchPointers(reflexPair);
		expect(reflexRes).toEqual({ dispatchedCount: 2, ok: true });
		expect(router.getActivePointerIds()).toEqual([]);
	});

	test("AndroidTouchRouter fails closed on MaaTouch 11th pointer without corrupting slot 0 and ignores orphan up", async () => {
		const writes: string[] = [];
		const decoder = new TextDecoder();
		const channel: TouchTransportChannel = {
			isConnected: () => true,
			protocol: "maatouch",
			write: async (buf) => {
				writes.push(decoder.decode(buf));
			},
		};
		const router = new AndroidTouchRouter(channel, {
			nativeHeight: 1080,
			nativeWidth: 1920,
			rotation: 0,
		});

		// Orphan up on unknown pointer allocates no slot and writes nothing
		const orphanUp = await router.dispatchPointers([
			{ phase: "up", pointerId: 105, pressure: 0, xNorm: 0.5, yNorm: 0.5 },
		]);
		expect(orphanUp).toEqual({ dispatchedCount: 0, ok: true });
		expect(writes).toHaveLength(0);

		// Fill all 10 MaaTouch slots (100..109)
		const tenDowns = Array.from({ length: 10 }, (_, idx) => ({
			phase: "down" as const,
			pointerId: CHUNK_POINTER_ID_MIN + idx,
			pressure: 1,
			xNorm: 0.1,
			yNorm: 0.1,
		}));
		expect(await router.dispatchPointers(tenDowns)).toEqual({ dispatchedCount: 10, ok: true });
		expect(router.getActivePointerIds()).toHaveLength(10);

		// 11th pointer fails closed with SLOT_EXHAUSTED and does NOT hijack slot 0!
		const eleventh = await router.dispatchPointers([
			{ phase: "down", pointerId: 110, pressure: 1, xNorm: 0.9, yNorm: 0.9 },
		]);
		expect(eleventh).toMatchObject({ code: "SLOT_EXHAUSTED", ok: false });
		expect(router.getActivePointerIds()).not.toContain(110);
		expect(router.getActivePointerIds()).toContain(100);

		// Subsequent up for 110 is ignored and does NOT release slot 0!
		const upEleventh = await router.dispatchPointers([
			{ phase: "up", pointerId: 110, pressure: 0, xNorm: 0.9, yNorm: 0.9 },
		]);
		expect(upEleventh).toEqual({ dispatchedCount: 0, ok: true });
		expect(writes).toHaveLength(1);
		expect(router.getActivePointerIds()).toContain(100);
	});

	test("AndroidTouchRouter serializes concurrent dispatchPointers and setDisplayGeometry without ghost pointers", async () => {
		let releaseFirstWrite: (() => void) | undefined;
		const firstWriteGate = new Promise<void>((resolve) => {
			releaseFirstWrite = resolve;
		});
		const packets: Uint8Array[] = [];
		const channel: TouchTransportChannel = {
			isConnected: () => true,
			protocol: "scrcpy",
			write: async (buf) => {
				if (packets.length === 0) {
					await firstWriteGate;
				}
				packets.push(buf);
			},
		};
		const router = new AndroidTouchRouter(channel, {
			nativeHeight: 1080,
			nativeWidth: 1920,
			rotation: 0,
		});

		const pDispatch = router.dispatchPointers([
			{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN, pressure: 1, xNorm: 0.5, yNorm: 0.5 },
		]);
		const pRotate = router.setDisplayGeometry({
			nativeHeight: 1920,
			nativeWidth: 1080,
			rotation: 90,
		});

		releaseFirstWrite?.();
		await Promise.all([pDispatch, pRotate]);

		expect(router.getActivePointerIds()).toEqual([]);
		expect(packets).toHaveLength(2);
		expect(decodeScrcpyTouchEvent(packets[0]!).action).toBe(ANDROID_MOTION_ACTION.DOWN);
		expect(decodeScrcpyTouchEvent(packets[1]!).action).toBe(ANDROID_MOTION_ACTION.CANCEL);
	});

	test("AndroidTouchRouter returns CAPABILITY_UNAVAILABLE on disconnect and cancels in finally on write failure", async () => {
		const disconnected = new AndroidTouchRouter(
			{ isConnected: () => false, protocol: "scrcpy", write: async () => {} },
			{ nativeHeight: 1080, nativeWidth: 1920, rotation: 0 },
		);
		const disRes = await disconnected.dispatchPointers([
			{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN, pressure: 1, xNorm: 0.5, yNorm: 0.5 },
		]);
		expect(disRes).toMatchObject({ code: "CAPABILITY_UNAVAILABLE", ok: false });

		let callCount = 0;
		const packets: Uint8Array[] = [];
		const failingRouter = new AndroidTouchRouter(
			{
				isConnected: () => true,
				protocol: "scrcpy",
				write: async (buf) => {
					callCount += 1;
					if (callCount === 2) {
						throw new Error("socket write timeout");
					}
					packets.push(buf);
				},
			},
			{ nativeHeight: 1080, nativeWidth: 1920, rotation: 0 },
		);

		const res = await failingRouter.dispatchPointers([
			{ phase: "down", pointerId: CHUNK_POINTER_ID_MIN, pressure: 1, xNorm: 0.4, yNorm: 0.4 },
			{ phase: "move", pointerId: CHUNK_POINTER_ID_MIN, pressure: 1, xNorm: 0.5, yNorm: 0.5 },
		]);
		expect(res.ok).toBe(false);
		expect(failingRouter.getActivePointerIds()).toEqual([]);
		expect(packets).toHaveLength(2);
		expect(decodeScrcpyTouchEvent(packets[1]!).action).toBe(ANDROID_MOTION_ACTION.CANCEL);
	});
});
