import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceActionStep } from "@tsukaima/contracts";
import { executeLinuxPrimitiveStep } from "./drivers/linux-input.ts";
import { KdeEiInputBridge } from "./drivers/kde-ei-input-bridge.ts";
import type { DiscoveredLinuxSession } from "./drivers/linux-session.ts";

const temporaryDirs: string[] = [];
afterAll(async () => {
	await Promise.all(temporaryDirs.map((dir) => rm(dir, { force: true, recursive: true })));
});

async function fakeBridge(fail = false) {
	const dir = await mkdtemp(join(tmpdir(), "tsk-input-bridge-test-"));
	temporaryDirs.push(dir);
	const commandsPath = join(dir, "commands");
	const script = fail
		? 'import sys\nprint("READY",flush=True)\nfor line in sys.stdin:\n print("ERROR mock",flush=True)\n'
		: 'import sys\nprint("READY",flush=True)\nfor line in sys.stdin:\n open(sys.argv[1],"a").write(line)\n if line.strip() != "release": print("OK",flush=True)\n';
	const bridge = new KdeEiInputBridge((command) =>
		Bun.spawn([...command.slice(0, 2), script, commandsPath], {
			stderr: "pipe",
			stdin: "pipe",
			stdout: "pipe",
		}),
	);
	return {
		bridge,
		async commands() {
			return (await readFile(commandsPath, "utf8").catch(() => ""))
				.trim()
				.split("\n")
				.filter(Boolean);
		},
	};
}

const WAYLAND_SESSION: DiscoveredLinuxSession = {
	compositor: "kde",
	env: {},
	kind: "wayland",
	probedTools: new Set(["ydotool"]),
};

const X11_SESSION: DiscoveredLinuxSession = {
	compositor: "x11",
	env: {},
	kind: "x11",
	probedTools: new Set(["xdotool"]),
};

function context(
	kdeEi: KdeEiInputBridge | undefined,
	calls: string[][],
	session: DiscoveredLinuxSession = WAYLAND_SESSION,
) {
	return {
		exec: async (command: readonly string[]) => {
			calls.push([...command]);
			return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
		},
		heldKeys: new Set<string>(),
		...(kdeEi === undefined ? {} : { kdeEi }),
		onSyntheticPointer: () => undefined,
		resolution: { height: 1080, width: 1920 },
		session,
	};
}

function touchDownUp(action: "down" | "up"): DeviceActionStep {
	// The touch contract only types gestures, but the shared pointer/touch dispatcher
	// must also handle raw down/up steps when a caller sends them.
	return { action, kind: "touch", x: 500, y: 500 } as unknown as DeviceActionStep;
}

describe("KDE absolute-pointer transactions", () => {
	test("combines absolute movement and left click without ydotool pointer commands", async () => {
		const { bridge, commands } = await fakeBridge();
		try {
			const calls: string[][] = [];
			await executeLinuxPrimitiveStep(context(bridge, calls), {
				action: "click",
				kind: "pointer",
				x: 500,
				y: 500,
			});
			await executeLinuxPrimitiveStep(context(bridge, calls), {
				action: "long_press",
				durationMs: 0,
				kind: "touch",
				x: 500,
				y: 500,
			});
			expect(await commands()).toEqual(["click 960 540", "drag 960 540 960 540 0"]);
			expect(calls).toEqual([]);
		} finally {
			bridge.close();
		}
		await Bun.sleep(50);
		expect(await commands()).toContain("release");
	});

	test("emits separate KDE EIS frames for pointer down and up without ydotool", async () => {
		const { bridge, commands } = await fakeBridge();
		try {
			const calls: string[][] = [];
			await executeLinuxPrimitiveStep(context(bridge, calls), {
				action: "down",
				kind: "pointer",
				x: 500,
				y: 500,
			});
			await executeLinuxPrimitiveStep(context(bridge, calls), {
				action: "up",
				kind: "pointer",
				x: 500,
				y: 500,
			});
			expect(await commands()).toEqual(["down 960 540", "up 960 540"]);
			expect(calls).toEqual([]);
		} finally {
			bridge.close();
		}
	});

	test("routes touch down and up through KDE EIS without ydotool", async () => {
		const { bridge, commands } = await fakeBridge();
		try {
			const calls: string[][] = [];
			await executeLinuxPrimitiveStep(context(bridge, calls), touchDownUp("down"));
			await executeLinuxPrimitiveStep(context(bridge, calls), touchDownUp("up"));
			expect(await commands()).toEqual(["down 960 540", "up 960 540"]);
			expect(calls).toEqual([]);
		} finally {
			bridge.close();
		}
	});

	test("falls back to ydotool button clicks on Wayland without KDE EIS", async () => {
		const calls: string[][] = [];
		const ctx = context(undefined, calls);
		await executeLinuxPrimitiveStep(ctx, {
			action: "down",
			kind: "pointer",
			x: 500,
			y: 500,
		});
		await executeLinuxPrimitiveStep(ctx, {
			action: "up",
			kind: "pointer",
			x: 500,
			y: 500,
		});
		expect(calls).toEqual([
			["ydotool", "mousemove", "--absolute", "-x", "960", "-y", "540"],
			["ydotool", "click", "0x40"],
			["ydotool", "mousemove", "--absolute", "-x", "960", "-y", "540"],
			["ydotool", "click", "0x80"],
		]);
	});

	test("uses xdotool mousedown and mouseup for pointer down and up on X11", async () => {
		const calls: string[][] = [];
		const ctx = context(undefined, calls, X11_SESSION);
		await executeLinuxPrimitiveStep(ctx, {
			action: "down",
			kind: "pointer",
			x: 500,
			y: 500,
		});
		await executeLinuxPrimitiveStep(ctx, {
			action: "up",
			kind: "pointer",
			x: 500,
			y: 500,
		});
		expect(calls).toEqual([
			["xdotool", "mousemove", "960", "540", "mousedown", "1"],
			["xdotool", "mousemove", "960", "540", "mouseup", "1"],
		]);
	});

	test("pauses pointer moves when durationMs is set", async () => {
		const calls: string[][] = [];
		const startedAt = performance.now();
		await executeLinuxPrimitiveStep(context(undefined, calls, X11_SESSION), {
			action: "move",
			durationMs: 30,
			kind: "pointer",
			x: 500,
			y: 500,
		});
		const elapsedMs = performance.now() - startedAt;
		expect(calls).toEqual([["xdotool", "mousemove", "960", "540"]]);
		expect(elapsedMs).toBeGreaterThanOrEqual(20);
	});

	test("keeps keyboard synthesis on ydotool", async () => {
		const { bridge, commands } = await fakeBridge();
		try {
			const calls: string[][] = [];
			await executeLinuxPrimitiveStep(context(bridge, calls), {
				action: "hotkey",
				keys: ["ctrl", "l"],
				kind: "keyboard",
			});
			expect(calls).toEqual([["ydotool", "key", "29:1", "38:1", "38:0", "29:0"]]);
			expect(await commands()).toEqual([]);
		} finally {
			bridge.close();
		}
	});

	test("fails closed after an EIS error and does not retry the transaction", async () => {
		const { bridge } = await fakeBridge(true);
		const calls: string[][] = [];
		await executeLinuxPrimitiveStep(context(bridge, calls), {
			action: "click",
			kind: "pointer",
			x: 500,
			y: 500,
		});
		expect(calls.map((call) => call[0])).toEqual(["ydotool", "ydotool"]);
		expect(calls.at(-1)).toEqual(["ydotool", "click", "0xC0"]);
		await expect(bridge.execute(["click", "960", "540"])).rejects.toThrow(
			"KDE EIS input is disabled",
		);
	});
});
