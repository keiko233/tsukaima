import { describe, expect, test } from "bun:test";
import { CHUNK_POINTER_ID_MIN } from "@tsukaima/contracts";
import { AndroidAdbDriver } from "./android-adb.ts";
import type { TouchTransportChannel } from "./android-touch-router.ts";
import { ANDROID_MOTION_ACTION, decodeScrcpyTouchEvent } from "./scrcpy-control-codec.ts";
import type { CommandRunner } from "./types.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function createRecordingAdbRunner(serial = "emu-5554") {
	const calls: string[][] = [];
	const runner: CommandRunner = {
		async run(cmd) {
			calls.push([...cmd]);
			const joined = cmd.join(" ");
			if (joined.includes("devices -l")) {
				return {
					exitCode: 0,
					stderr: "",
					stdout: enc.encode(`List of devices attached\n${serial}\tdevice model:TestPhone\n`),
				};
			}
			if (joined.includes("wm size")) {
				return { exitCode: 0, stderr: "", stdout: enc.encode("Physical size: 1000x2000\n") };
			}
			return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
		},
	};
	return { calls, runner };
}

describe("AndroidAdbDriver touch fastpath & split-phase primitives", () => {
	test("scrcpy attached transport dispatches tap, drag, path, and split-phase down/move/up with 0 ADB calls", async () => {
		const { calls, runner } = createRecordingAdbRunner("dev-scrcpy");
		const packets: Uint8Array[] = [];
		const transport: TouchTransportChannel = {
			isConnected: () => true,
			protocol: "scrcpy",
			write: async (payload) => {
				packets.push(payload);
			},
		};
		const driver = new AndroidAdbDriver({
			runner,
			touchTransports: { "dev-scrcpy": { transport } },
		});

		const targets = await driver.listTargets();
		expect(targets).toHaveLength(1);
		expect(targets[0]?.inputBackend).toBe("scrcpy-touch+a11y");
		calls.length = 0;

		await driver.executePrimitive("android:dev-scrcpy", {
			action: "tap",
			kind: "touch",
			x: 500,
			y: 250,
		});
		expect(calls).toHaveLength(0);
		expect(packets).toHaveLength(2);
		expect(decodeScrcpyTouchEvent(packets[0]!).action).toBe(ANDROID_MOTION_ACTION.DOWN);
		expect(decodeScrcpyTouchEvent(packets[0]!).pointerId).toBe(BigInt(CHUNK_POINTER_ID_MIN));
		expect(decodeScrcpyTouchEvent(packets[1]!).action).toBe(ANDROID_MOTION_ACTION.UP);

		packets.length = 0;
		await driver.executePrimitive("android:dev-scrcpy", {
			action: "drag",
			durationMs: 20,
			kind: "pointer",
			toX: 800,
			toY: 600,
			x: 200,
			y: 300,
		});
		expect(calls).toHaveLength(0);
		expect(packets.length).toBeGreaterThanOrEqual(3);
		expect(decodeScrcpyTouchEvent(packets[0]!).action).toBe(ANDROID_MOTION_ACTION.DOWN);
		expect(decodeScrcpyTouchEvent(packets[1]!).action).toBe(ANDROID_MOTION_ACTION.MOVE);
		expect(decodeScrcpyTouchEvent(packets.at(-1)!).action).toBe(ANDROID_MOTION_ACTION.UP);

		packets.length = 0;
		await driver.executePrimitive("android:dev-scrcpy", {
			action: "path",
			durationMs: 20,
			kind: "touch",
			waypoints: [
				{ x: 100, y: 200 },
				{ x: 500, y: 400 },
				{ x: 900, y: 800 },
			],
		});
		expect(calls).toHaveLength(0);
		expect(packets).toHaveLength(4);
		expect(decodeScrcpyTouchEvent(packets[0]!).action).toBe(ANDROID_MOTION_ACTION.DOWN);
		expect(decodeScrcpyTouchEvent(packets[1]!).action).toBe(ANDROID_MOTION_ACTION.MOVE);
		expect(decodeScrcpyTouchEvent(packets[2]!).action).toBe(ANDROID_MOTION_ACTION.MOVE);
		expect(decodeScrcpyTouchEvent(packets[3]!).action).toBe(ANDROID_MOTION_ACTION.UP);

		packets.length = 0;
		await driver.executePrimitive("android:dev-scrcpy", {
			action: "down",
			kind: "touch",
			x: 100,
			y: 100,
		});
		await driver.executePrimitive("android:dev-scrcpy", {
			action: "move",
			kind: "touch",
			x: 400,
			y: 300,
		});
		await driver.executePrimitive("android:dev-scrcpy", {
			action: "up",
			kind: "touch",
			x: 400,
			y: 300,
		});
		expect(calls).toHaveLength(0);
		expect(packets.map((p) => decodeScrcpyTouchEvent(p).action)).toEqual([
			ANDROID_MOTION_ACTION.DOWN,
			ANDROID_MOTION_ACTION.MOVE,
			ANDROID_MOTION_ACTION.UP,
		]);
		expect(
			packets.every((p) => decodeScrcpyTouchEvent(p).pointerId === BigInt(CHUNK_POINTER_ID_MIN)),
		).toBe(true);
	});

	test("scrcpy interpolated split-phase move emits multiple slices while held and ignores unheld move", async () => {
		const { calls, runner } = createRecordingAdbRunner("dev-interp");
		const packets: Uint8Array[] = [];
		const driver = new AndroidAdbDriver({ runner });
		driver.attachTouchTransport("dev-interp", {
			isConnected: () => true,
			protocol: "scrcpy",
			write: async (buf) => {
				packets.push(buf);
			},
		});

		await driver.executePrimitive("android:dev-interp", {
			action: "move",
			kind: "touch",
			x: 200,
			y: 200,
		});
		expect(packets).toHaveLength(0);

		await driver.executePrimitive("android:dev-interp", {
			action: "down",
			kind: "touch",
			x: 100,
			y: 100,
		});
		await driver.executePrimitive("android:dev-interp", {
			action: "move",
			durationMs: 48,
			kind: "touch",
			x: 500,
			y: 500,
		});
		await driver.executePrimitive("android:dev-interp", {
			action: "up",
			kind: "touch",
			x: 500,
			y: 500,
		});
		expect(calls.filter((cmd) => cmd.includes("input"))).toHaveLength(0);
		const actions = packets.map((p) => decodeScrcpyTouchEvent(p).action);
		expect(actions[0]).toBe(ANDROID_MOTION_ACTION.DOWN);
		expect(actions.at(-1)).toBe(ANDROID_MOTION_ACTION.UP);
		expect(actions.filter((a) => a === ANDROID_MOTION_ACTION.MOVE).length).toBeGreaterThanOrEqual(
			2,
		);
	});

	test("maatouch attached transport reports maatouch-touch+a11y and emits d/m/u batches with 0 ADB calls", async () => {
		const { calls, runner } = createRecordingAdbRunner("dev-maa");
		const batches: string[] = [];
		const driver = new AndroidAdbDriver({ runner });
		driver.attachTouchTransport("dev-maa", {
			isConnected: () => true,
			protocol: "maatouch",
			write: async (buf) => {
				batches.push(dec.decode(buf));
			},
		});

		const targets = await driver.listTargets();
		expect(targets[0]?.inputBackend).toBe("maatouch-touch+a11y");
		calls.length = 0;

		await driver.executePrimitive("android:dev-maa", {
			action: "down",
			kind: "touch",
			x: 200,
			y: 500,
		});
		await driver.executePrimitive("android:dev-maa", {
			action: "move",
			kind: "touch",
			x: 600,
			y: 500,
		});
		await driver.executePrimitive("android:dev-maa", {
			action: "up",
			kind: "touch",
			x: 600,
			y: 500,
		});

		expect(calls).toHaveLength(0);
		expect(batches).toHaveLength(3);
		expect(batches[0]).toContain("d 0 ");
		expect(batches[1]).toContain("m 0 ");
		expect(batches[2]).toContain("u 0");
	});

	test("disconnected attached transport fails closed without ADB fallback until detached", async () => {
		const { calls, runner } = createRecordingAdbRunner("dev-fail");
		let connected = false;
		const driver = new AndroidAdbDriver({ runner });
		driver.attachTouchTransport("dev-fail", {
			isConnected: () => connected,
			protocol: "scrcpy",
			write: async () => {},
		});

		await driver.listTargets();
		calls.length = 0;

		await expect(
			driver.executePrimitive("android:dev-fail", {
				action: "tap",
				kind: "touch",
				x: 500,
				y: 500,
			}),
		).rejects.toThrow("android_touch_transport_failed:CAPABILITY_UNAVAILABLE:");
		expect(calls).toHaveLength(0);

		driver.detachTouchTransport("dev-fail");
		await driver.executePrimitive("android:dev-fail", {
			action: "tap",
			kind: "touch",
			x: 500,
			y: 500,
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual([
			"adb",
			"-s",
			"dev-fail",
			"shell",
			"input",
			"touchscreen",
			"tap",
			"500",
			"1000",
		]);
		connected = true;
		expect(connected).toBe(true);
	});

	test("plain ADB CLI mode supports stateful split-phase down, move, and up via motionevent", async () => {
		const { calls, runner } = createRecordingAdbRunner("dev-adb");
		const driver = new AndroidAdbDriver({ runner });

		await driver.executePrimitive("android:dev-adb", {
			action: "down",
			kind: "touch",
			x: 200,
			y: 250,
		});
		await driver.executePrimitive("android:dev-adb", {
			action: "move",
			kind: "touch",
			x: 500,
			y: 750,
		});
		await driver.executePrimitive("android:dev-adb", {
			action: "up",
			kind: "touch",
			x: 500,
			y: 750,
		});

		const inputCalls = calls.filter((cmd) => cmd.includes("motionevent"));
		expect(inputCalls).toEqual([
			[
				"adb",
				"-s",
				"dev-adb",
				"shell",
				"input",
				"touchscreen",
				"motionevent",
				"DOWN",
				"200",
				"500",
			],
			[
				"adb",
				"-s",
				"dev-adb",
				"shell",
				"input",
				"touchscreen",
				"motionevent",
				"MOVE",
				"500",
				"1500",
			],
			["adb", "-s", "dev-adb", "shell", "input", "touchscreen", "motionevent", "UP", "500", "1500"],
		]);
	});
});
