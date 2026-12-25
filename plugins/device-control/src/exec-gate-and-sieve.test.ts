import { describe, expect, test } from "bun:test";
import { evaluateDeviceExecGate } from "./safety/exec-mode-gate.ts";
import { evaluateGuiBypassSieve } from "./safety/gui-bypass-sieve.ts";

describe("Computer Use 3.0 device_exec hard gate & GUI-bypass sieve", () => {
	test("hard-denies device_exec in realtime_canvas mode or on fullscreen game apps", () => {
		const byMode = evaluateDeviceExecGate({
			command: "ls -la",
			surfaceMode: "realtime_canvas",
		});
		expect(byMode.allowed).toBe(false);
		if (!byMode.allowed) expect(byMode.code).toBe("EXEC_GATED_IN_REALTIME_CANVAS");

		const byApp = evaluateDeviceExecGate({
			activeApp: { packageName: "com.hypergryph.arknights", title: "Arknights" },
			command: "echo hello",
		});
		expect(byApp.allowed).toBe(false);
		if (!byApp.allowed) expect(byApp.code).toBe("EXEC_GATED_IN_REALTIME_CANVAS");
	});

	test("blocks direct and obfuscated GUI/touch/screenshot bypass commands", () => {
		const vectors = [
			"xdotool mousemove 500 500 click 1",
			'adb shell "in""put" tap 100 100',
			"adb shell monkey -p com.example 1",
			"adb exec-out screencap -p > /tmp/a.png",
			'python3 -c "import evdev; open(\'/dev/uinput\', \'wb\')"',
			'echo "YWRiIHNoZWxsIGlucHV0IHRhcCAxMDAgMTAw" | base64 -d | sh',
			"gnome-screenshot -f /tmp/s.png",
		];
		for (const cmd of vectors) {
			const res = evaluateGuiBypassSieve(cmd);
			expect(res.blocked).toBe(true);
		}
	});

	test("allows legitimate cli_batch shell commands without false positives", () => {
		const benign = [
			'python3 -c "print(2 + 2)"',
			"git status -sb",
			"jq '.items[] | .id' data.json",
			"adb logcat -d -t 50",
			"bun test packages/contracts",
		];
		for (const cmd of benign) {
			const res = evaluateDeviceExecGate({
				command: cmd,
				surfaceMode: "cli_batch",
			});
			expect(res.allowed).toBe(true);
		}
	});
});
