import { describe, expect, test } from "bun:test";
import type { DeviceActionStep } from "@tsukaima/contracts";
import { AndroidAdbDriver } from "./drivers/android-adb.ts";
import { buildAndroidMotionPathShellScript } from "./drivers/android-fast-bridge.ts";
import { executeLinuxPrimitiveStep } from "./drivers/linux-input.ts";
import type { DiscoveredLinuxSession } from "./drivers/linux-session.ts";
import type { CommandRunner } from "./drivers/types.ts";

function utf8(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

const X11_SESSION: DiscoveredLinuxSession = {
	compositor: "x11",
	env: {},
	kind: "x11",
	probedTools: new Set(["xdotool"]),
};

describe("continuous path gesture execution", () => {
	test("builds Android motionevent path scripts with holds and a safe fallback", () => {
		const script = buildAndroidMotionPathShellScript({
			durationMs: 120,
			waypoints: [
				{ holdMs: 60, x: 240, y: 878 },
				{ holdMs: 90, x: 720, y: 473 },
				{ x: 960, y: 540 },
			],
		});
		const lines = script.split("\n").map((line) => line.trim());
		expect(lines[0]).toBe("if input touchscreen motionevent DOWN 240 878 2>/dev/null; then");
		expect(lines[1]).toBe("sleep 0.060");
		const moveLines = lines.filter((line) =>
			line.startsWith("input touchscreen motionevent MOVE "),
		);
		expect(moveLines.length).toBeGreaterThanOrEqual(32);
		expect(moveLines.at(-1)).toBe("input touchscreen motionevent MOVE 960 540");
		expect(lines).toContain("sleep 0.090");
		expect(lines.indexOf("input touchscreen motionevent UP 960 540")).toBeGreaterThan(
			lines.lastIndexOf("sleep 0.090"),
		);
		expect(script).not.toContain("CANCEL");
		expect(script).toContain("android_path_unsupported");
		expect(script).toContain("exit 1");

		const twoPoint = buildAndroidMotionPathShellScript({
			durationMs: 200,
			waypoints: [
				{ x: 200, y: 900 },
				{ x: 960, y: 540 },
			],
		});
		expect(twoPoint).toContain("input touchscreen draganddrop 200 900 960 540");
		expect(twoPoint).not.toContain("android_path_unsupported");

		expect(() => buildAndroidMotionPathShellScript({ waypoints: [{ x: 10, y: 10 }] })).toThrow(
			"android_path_requires_2_to_16_waypoints",
		);
		expect(() =>
			buildAndroidMotionPathShellScript({
				waypoints: Array.from({ length: 16 }, () => ({ holdMs: 2_000, x: 10, y: 10 })),
			}),
		).toThrow("android_path_duration_exceeded");
	});

	test("AndroidAdbDriver maps normalized path waypoints and runs one shell gesture", async () => {
		const calls: string[][] = [];
		const runner: CommandRunner = {
			async run(command) {
				calls.push([...command]);
				if (command.join(" ").includes("wm size")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("Physical size: 1920x1080\n"),
					};
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};
		const driver = new AndroidAdbDriver({ runner });
		await driver.executePrimitive("android:waydroid-1", {
			action: "path",
			durationMs: 120,
			kind: "touch",
			waypoints: [
				{ holdMs: 60, x: 125, y: 812.5 },
				{ holdMs: 90, x: 375, y: 437.5 },
				{ x: 500, y: 500 },
			],
		});
		const pathCommand = calls.find((command) => command.includes("sh") && command.includes("-c"));
		expect(pathCommand).toBeDefined();
		const script = pathCommand?.at(-1) ?? "";
		expect(script).toContain("input touchscreen motionevent DOWN 240 878");
		expect(script).toContain("sleep 0.060");
		expect(script).toContain("sleep 0.090");
		expect(script).toContain("input touchscreen motionevent UP 960 540");
		expect(script).not.toContain("CANCEL");
	});

	test("Linux X11 path presses once, interpolates all segments, and releases once", async () => {
		const calls: string[][] = [];
		const ctx = {
			exec: async (command: readonly string[]) => {
				calls.push([...command]);
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
			heldKeys: new Set<string>(),
			onSyntheticPointer: () => undefined,
			resolution: { height: 1080, width: 1920 },
			session: X11_SESSION,
		};
		const step: DeviceActionStep = {
			action: "path",
			durationMs: 20,
			kind: "pointer",
			waypoints: [
				{ x: 100, y: 900 },
				{ x: 500, y: 500 },
				{ x: 750, y: 500 },
			],
		};
		await executeLinuxPrimitiveStep(ctx, step);
		const moveCalls = calls.filter(
			(command) => command[0] === "xdotool" && command[1] === "mousemove",
		);
		expect(moveCalls).toHaveLength(1 + 16 + 16);
		expect(moveCalls[0]).toEqual(["xdotool", "mousemove", "192", "972"]);
		expect(moveCalls.at(-1)).toEqual(["xdotool", "mousemove", "1440", "540"]);
		expect(calls.filter((command) => command[1] === "mousedown")).toEqual([
			["xdotool", "mousedown", "1"],
		]);
		expect(calls.filter((command) => command[1] === "mouseup")).toEqual([
			["xdotool", "mouseup", "1"],
		]);
		expect(calls[0]).toEqual(["xdotool", "mousemove", "192", "972"]);
		expect(calls[1]).toEqual(["xdotool", "mousedown", "1"]);
		expect(calls.at(-1)).toEqual(["xdotool", "mouseup", "1"]);
	});
});
