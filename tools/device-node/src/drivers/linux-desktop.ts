import {
	normalizedToPixel,
	pixelBoundsToNormalized,
	type DeviceActionStep,
	type DeviceActiveApp,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceResolution,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import {
	createBunCommandRunner,
	decodeUtf8,
	type CommandRunner,
	type DeviceDriver,
} from "./types.ts";

const HUMAN_POINTER_DRIFT_PX = 24;

const ATSPI_PROBE_SCRIPT = `
import json, sys
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
    desktop = Atspi.get_desktop(0)
    out = []
    def walk(node, depth=0):
        if not node or len(out) >= int(sys.argv[1]) or depth > 9:
            return
        try:
            state = node.get_state_set()
            if state.contains(Atspi.StateType.SHOWING):
                comp = node.get_component_iface()
                if comp:
                    ext = comp.get_extents(Atspi.CoordType.SCREEN)
                    role = node.get_role_name() or "widget"
                    name = (node.get_name() or "").strip()
                    interactive = role in ("push button", "toggle button", "check box", "radio button", "text", "entry", "combo box", "menu item", "page tab", "link")
                    if ext.width > 0 and ext.height > 0 and (interactive or name):
                        out.append({"role": role.replace(" ", "_"), "label": name, "interactive": interactive, "x": ext.x, "y": ext.y, "w": ext.width, "h": ext.height})
            for i in range(min(node.get_child_count(), 40)):
                walk(node.get_child_at_index(i), depth + 1)
        except Exception:
            pass
    for i in range(desktop.get_child_count()):
        walk(desktop.get_child_at_index(i), 0)
    print(json.dumps(out))
except Exception:
    print("[]")
`.trim();

export interface LinuxDesktopDriverOptions {
	readonly display?: string;
	readonly enableAtSpi?: boolean;
	readonly resolution?: DeviceResolution;
	readonly runner?: CommandRunner;
	readonly sessionType?: "x11" | "wayland";
	readonly targetId?: string;
}

export class LinuxDesktopDriver implements DeviceDriver {
	public readonly id = "linux-desktop";
	private readonly display: string | undefined;
	private readonly enableAtSpi: boolean;
	private readonly fallbackResolution: DeviceResolution;
	private readonly heldKeys = new Set<string>();
	private lastSyntheticPointer: { readonly x: number; readonly y: number } | undefined;
	private readonly runner: CommandRunner;
	private readonly sessionType: "x11" | "wayland";
	private readonly targetId: string;

	public constructor(options: LinuxDesktopDriverOptions = {}) {
		this.runner = options.runner ?? createBunCommandRunner();
		this.display = options.display ?? process.env.DISPLAY;
		this.sessionType =
			options.sessionType ??
			(process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY !== undefined
				? "wayland"
				: "x11");
		this.fallbackResolution = options.resolution ?? { height: 1080, width: 1920 };
		this.enableAtSpi = options.enableAtSpi !== false;
		this.targetId = options.targetId ?? `linux:${this.sessionType}-0`;
	}

	public async listTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		if (
			this.sessionType === "x11" &&
			this.display === undefined &&
			process.env.WAYLAND_DISPLAY === undefined
		) {
			return [];
		}
		const [resolution, activeApp] = await Promise.all([
			this.detectResolution(),
			this.detectActiveWindow(),
		]);
		return [
			{
				...(activeApp === undefined ? {} : { activeApp }),
				capabilities: ["frame.capture", "ui.tree", "pointer", "keyboard", "system", "autopilot"],
				label: `Linux Desktop (${this.sessionType.toUpperCase()}${this.display ? ` ${this.display}` : ""})`,
				platform: "linux",
				resolution,
				targetId: this.targetId,
			},
		];
	}

	public async detectHumanActivity(_targetId: string): Promise<string | undefined> {
		if (this.sessionType !== "x11" || this.lastSyntheticPointer === undefined) return undefined;
		const loc = await this.readPointerLocation();
		if (loc === undefined) return undefined;
		const dx = Math.abs(loc.x - this.lastSyntheticPointer.x);
		const dy = Math.abs(loc.y - this.lastSyntheticPointer.y);
		if (dx > HUMAN_POINTER_DRIFT_PX || dy > HUMAN_POINTER_DRIFT_PX) {
			this.lastSyntheticPointer = loc;
			return `physical_pointer_drift(${dx}px,${dy}px)`;
		}
		return undefined;
	}

	public async releaseAllInputs(_targetId?: string): Promise<void> {
		const keys = [...this.heldKeys];
		this.heldKeys.clear();
		for (const key of keys) {
			await this.runner.run(["xdotool", "keyup", key], { timeoutMs: 1_500 });
		}
	}

	public async observe(options: DeviceObserveOptions): Promise<DeviceObservationResult> {
		const [resolution, activeApp] = await Promise.all([
			this.detectResolution(),
			this.detectActiveWindow(),
		]);
		const [frameBytes, uiNodes] = await Promise.all([
			options.includeFrame ? this.captureScreenshotPng() : Promise.resolve(undefined),
			options.includeUiTree && this.enableAtSpi
				? this.probeAtSpiNodes(resolution, options.maxUiNodes)
				: Promise.resolve(undefined),
		]);
		return {
			...(activeApp === undefined ? {} : { activeApp }),
			capturedAtMs: Date.now(),
			...(frameBytes === undefined
				? {}
				: {
						frame: {
							base64Data: Buffer.from(frameBytes).toString("base64"),
							height: resolution.height,
							mimeType: "image/png",
							somAnnotated: false,
							width: resolution.width,
						},
					}),
			resolution,
			targetId: options.targetId,
			...(uiNodes === undefined ? {} : { uiNodes }),
		};
	}

	public async executePrimitive(_targetId: string, step: DeviceActionStep): Promise<void> {
		const resolution = await this.detectResolution();
		switch (step.kind) {
			case "pointer":
			case "touch": {
				const pt = normalizedToPixel({ x: step.x ?? 500, y: step.y ?? 500 }, resolution);
				if (step.action === "move") {
					await this.movePointer(pt.x, pt.y);
				} else if (step.action === "click" || step.action === "tap") {
					await this.movePointer(pt.x, pt.y);
					await this.clickButton("1");
				} else if (step.action === "right_click") {
					await this.movePointer(pt.x, pt.y);
					await this.clickButton("3");
				} else if (step.action === "double_click") {
					await this.movePointer(pt.x, pt.y);
					await this.runner.run(["xdotool", "click", "--repeat", "2", "--delay", "70", "1"]);
				} else if (step.action === "drag" || step.action === "swipe") {
					const end = normalizedToPixel(
						{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
						resolution,
					);
					await this.movePointer(pt.x, pt.y);
					await this.runner.run(["xdotool", "mousedown", "1"]);
					await Bun.sleep(Math.min(1_000, Math.max(40, step.durationMs ?? 180)));
					await this.movePointer(end.x, end.y);
					await this.runner.run(["xdotool", "mouseup", "1"]);
				} else if (step.kind === "pointer" && step.action === "scroll") {
					const button = (step.deltaY ?? 120) >= 0 ? "5" : "4";
					await this.clickButton(button);
				}
				return;
			}
			case "keyboard": {
				if (step.action === "type_text" && step.text !== undefined) {
					await this.typeUnicodeText(step.text);
					return;
				}
				if (step.action === "hotkey" && step.keys !== undefined && step.keys.length > 0) {
					await this.runner.run(["xdotool", "key", "--clearmodifiers", step.keys.join("+")]);
					return;
				}
				const key = step.key ?? step.keys?.[0];
				if (key === undefined) return;
				if (step.action === "down") {
					this.heldKeys.add(key);
					await this.runner.run(["xdotool", "keydown", key]);
				} else if (step.action === "up") {
					this.heldKeys.delete(key);
					await this.runner.run(["xdotool", "keyup", key]);
				} else if (step.holdMs !== undefined && step.holdMs > 0) {
					this.heldKeys.add(key);
					await this.runner.run(["xdotool", "keydown", key]);
					await Bun.sleep(step.holdMs);
					this.heldKeys.delete(key);
					await this.runner.run(["xdotool", "keyup", key]);
				} else {
					await this.runner.run(["xdotool", "key", "--clearmodifiers", key]);
				}
				return;
			}
			case "system": {
				if (step.action === "focus_window" && step.target !== undefined) {
					await this.runner.run(["wmctrl", "-a", step.target]);
				} else if (step.action === "launch_app" && step.target !== undefined) {
					await this.runner.run(["sh", "-c", `nohup ${step.target} >/dev/null 2>&1 &`]);
				} else if (step.action === "clipboard_set" && step.target !== undefined) {
					await this.setClipboard(step.target);
				}
				return;
			}
			case "gamepad":
			case "wait_ui":
			case "assert_text":
				return;
		}
	}

	private async movePointer(x: number, y: number): Promise<void> {
		this.lastSyntheticPointer = { x, y };
		if (this.sessionType === "wayland") {
			await this.runner.run([
				"ydotool",
				"mousemove",
				"--absolute",
				"-x",
				String(x),
				"-y",
				String(y),
			]);
			return;
		}
		await this.runner.run(["xdotool", "mousemove", String(x), String(y)]);
	}

	private async clickButton(button: string): Promise<void> {
		if (this.sessionType === "wayland") {
			await this.runner.run(["ydotool", "click", button === "3" ? "0xC1" : "0xC0"]);
			return;
		}
		await this.runner.run(["xdotool", "click", button]);
	}

	private async setClipboard(text: string): Promise<boolean> {
		if (this.sessionType === "wayland") {
			const wl = await this.runner.run(["wl-copy"], { stdin: text, timeoutMs: 2_000 });
			if (wl.exitCode === 0) return true;
		}
		const xclip = await this.runner.run(["xclip", "-selection", "clipboard"], {
			stdin: text,
			timeoutMs: 2_000,
		});
		return xclip.exitCode === 0;
	}

	private async typeUnicodeText(text: string): Promise<void> {
		if (!/^[\x20-\x7e]+$/u.test(text) && (await this.setClipboard(text))) {
			await this.runner.run(["xdotool", "key", "--clearmodifiers", "ctrl+v"]);
			return;
		}
		await this.runner.run(["xdotool", "type", "--clearmodifiers", "--delay", "12", "--", text]);
	}

	private async readPointerLocation(): Promise<
		{ readonly x: number; readonly y: number } | undefined
	> {
		const res = await this.runner.run(["xdotool", "getmouselocation", "--shell"], {
			timeoutMs: 1_500,
		});
		if (res.exitCode !== 0) return undefined;
		const out = decodeUtf8(res.stdout);
		const xMatch = /^X=(\d+)$/mu.exec(out);
		const yMatch = /^Y=(\d+)$/mu.exec(out);
		if (xMatch === null || yMatch === null) return undefined;
		return { x: Number(xMatch[1]), y: Number(yMatch[1]) };
	}

	private async detectResolution(): Promise<DeviceResolution> {
		const res = await this.runner.run(["xdpyinfo"], { timeoutMs: 2_000 });
		if (res.exitCode === 0) {
			const match = /dimensions:\s+(\d+)x(\d+)\s+pixels/iu.exec(decodeUtf8(res.stdout));
			if (match !== null) return { height: Number(match[2]), width: Number(match[1]) };
		}
		return this.fallbackResolution;
	}

	private async detectActiveWindow(): Promise<DeviceActiveApp | undefined> {
		const winRes = await this.runner.run(["xdotool", "getactivewindow"], { timeoutMs: 1_500 });
		if (winRes.exitCode !== 0) return undefined;
		const windowId = decodeUtf8(winRes.stdout).trim();
		if (windowId.length === 0) return undefined;
		const nameRes = await this.runner.run(["xdotool", "getwindowname", windowId], {
			timeoutMs: 1_500,
		});
		const title = nameRes.exitCode === 0 ? decodeUtf8(nameRes.stdout).trim() : undefined;
		return {
			...(title !== undefined && title.length > 0 ? { title } : {}),
			windowId,
		};
	}

	private async captureScreenshotPng(): Promise<Uint8Array | undefined> {
		const candidates: readonly (readonly string[])[] =
			this.sessionType === "wayland"
				? [["grim", "-t", "png", "-"]]
				: [
						["maim", "--format=png", "--hidecursor"],
						["import", "-window", "root", "png:-"],
					];
		for (const cmd of candidates) {
			const res = await this.runner.run(cmd, { timeoutMs: 6_000 });
			if (res.exitCode === 0 && res.stdout.byteLength > 0) return res.stdout;
		}
		return undefined;
	}

	private async probeAtSpiNodes(
		resolution: DeviceResolution,
		maxNodes: number,
	): Promise<DeviceUiNode[] | undefined> {
		const res = await this.runner.run(["python3", "-c", ATSPI_PROBE_SCRIPT, String(maxNodes)], {
			timeoutMs: 3_500,
		});
		if (res.exitCode !== 0) return undefined;
		try {
			const raw = JSON.parse(decodeUtf8(res.stdout)) as readonly {
				readonly h: number;
				readonly interactive: boolean;
				readonly label: string;
				readonly role: string;
				readonly w: number;
				readonly x: number;
				readonly y: number;
			}[];
			if (!Array.isArray(raw)) return undefined;
			return raw.slice(0, maxNodes).map((item, index) => ({
				bounds: pixelBoundsToNormalized(
					{ x1: item.x, x2: item.x + item.w, y1: item.y, y2: item.y + item.h },
					resolution,
				),
				enabled: true,
				interactive: item.interactive,
				...(item.label.length > 0 ? { label: item.label.slice(0, 512) } : {}),
				ref: `#${index + 1}`,
				role: item.role.slice(0, 128),
			}));
		} catch {
			return undefined;
		}
	}
}
