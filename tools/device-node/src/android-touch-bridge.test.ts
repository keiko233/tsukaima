import { describe, expect, test } from "bun:test";
import type { MotorDisplayEpoch } from "@tsukaima/contracts";
import {
	AndroidTouchRouter,
	type PersistentByteTransport,
} from "./drivers/android-touch-router.ts";
import { MaaTouchProtocolEncoder } from "./drivers/maatouch-protocol.ts";
import {
	SCRCPY_TOUCH_PACKET_BYTES,
	decodeScrcpyTouchPacket,
	encodeScrcpyTouchPacket,
} from "./drivers/scrcpy-control-codec.ts";

const PORTRAIT_EPOCH: MotorDisplayEpoch = {
	contentRect: [0, 0, 1080, 2400],
	displayId: 0,
	logicalHeight: 2400,
	logicalWidth: 1080,
	rotation: 0,
	videoHeight: 2400,
	videoWidth: 1080,
};

const LANDSCAPE_EPOCH: MotorDisplayEpoch = {
	contentRect: [0, 0, 2400, 1080],
	displayId: 0,
	logicalHeight: 1080,
	logicalWidth: 2400,
	rotation: 90,
	videoHeight: 1080,
	videoWidth: 2400,
};

function createMockTransport(kind: "scrcpy-control" | "maatouch") {
	const writes: Uint8Array[] = [];
	let open = true;
	const transport: PersistentByteTransport = {
		isOpen: () => open,
		kind,
		write: (payload) => {
			writes.push(new Uint8Array(payload));
		},
	};
	return { close: () => (open = false), transport, writes };
}

describe("Computer Use 3.0 persistent Android touch bridge", () => {
	test("scrcpy-control codec round-trips 32-byte InjectTouchEvent with 64-bit pointerId", () => {
		const bytes = encodeScrcpyTouchPacket({
			phase: "down",
			pointerId: 100n,
			pressure: 1,
			videoHeight: 1080,
			videoWidth: 1920,
			x: 960,
			y: 540,
		});
		expect(bytes.byteLength).toBe(SCRCPY_TOUCH_PACKET_BYTES);
		const decoded = decodeScrcpyTouchPacket(bytes);
		expect(decoded.phase).toBe("down");
		expect(decoded.pointerId).toBe(100n);
		expect(decoded.x).toBe(960);
		expect(decoded.y).toBe(540);
		expect(decoded.videoWidth).toBe(1920);
		expect(decoded.videoHeight).toBe(1080);
		expect(decoded.pressure).toBeCloseTo(1, 3);
	});

	test("MaaTouch encoder allocates independent multi-touch slots and emits panic reset", () => {
		const enc = new MaaTouchProtocolEncoder();
		expect(enc.encodeTouch({ phase: "down", pointerId: 100, x: 120, y: 800 })).toBe(
			"d 0 120 800 50\nc\n",
		);
		expect(enc.encodeTouch({ phase: "down", pointerId: 200, x: 900, y: 700 })).toBe(
			"d 1 900 700 50\nc\n",
		);
		expect(enc.activePointerIds).toEqual([100, 200]);
		expect(enc.encodeResetAll()).toBe("r\nc\n");
		expect(enc.activePointerIds).toEqual([]);
	});

	test("mid-drag Android rotation emits ACTION_CANCEL and drops stale-epoch move events", async () => {
		const mock = createMockTransport("scrcpy-control");
		const router = new AndroidTouchRouter(PORTRAIT_EPOCH, mock.transport);

		// Start operator drag on portrait epoch
		const start = await router.dispatchPointers(
			[{ phase: "down", pointerId: 100, pressure: 1, xNorm: 0.2, yNorm: 0.8 }],
			PORTRAIT_EPOCH,
		);
		expect(start.ok).toBe(true);
		expect(router.activePointerIds).toEqual([100]);

		// Device rotates to landscape mid-drag -> must emit ACTION_CANCEL for pointer 100
		const cancelled = await router.updateEpoch(LANDSCAPE_EPOCH);
		expect(cancelled).toEqual([100]);
		expect(router.activePointerIds).toEqual([]);
		const cancelPkt = decodeScrcpyTouchPacket(mock.writes[1]!);
		expect(cancelPkt.phase).toBe("cancel");
		expect(cancelPkt.pointerId).toBe(100n);

		// Stale portrait MOVE arriving after rotation is rejected
		const staleMove = await router.dispatchPointers(
			[{ phase: "move", pointerId: 100, pressure: 1, xNorm: 0.5, yNorm: 0.5 }],
			PORTRAIT_EPOCH,
		);
		expect(staleMove.ok).toBe(false);
		expect(staleMove.errorCode).toBe("EPOCH_MISMATCH_GESTURE_CANCELLED");
		expect(mock.writes).toHaveLength(2);
	});

	test("refuses silent ADB fallback when persistent touch transport is closed", async () => {
		const mock = createMockTransport("maatouch");
		mock.close();
		const router = new AndroidTouchRouter(PORTRAIT_EPOCH, mock.transport);
		const res = await router.dispatchPointers(
			[{ phase: "down", pointerId: 100, pressure: 1, xNorm: 0.5, yNorm: 0.5 }],
			PORTRAIT_EPOCH,
		);
		expect(res.ok).toBe(false);
		expect(res.activeTransport).toBe("degraded-none");
		expect(res.errorCode).toBe("REALTIME_TOUCH_TRANSPORT_UNAVAILABLE");
	});
});
