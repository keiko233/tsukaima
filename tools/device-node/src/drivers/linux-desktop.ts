import {
	normalizedToPixel,
	pixelBoundsToNormalized,
	type DeviceActionStep,
	type DeviceActiveApp,
	type DeviceCapability,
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
	type ExecCommandOptions,
	type ExecCommandResult,
} from "./types.ts";

const HUMAN_POINTER_DRIFT_PX = 24;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function parsePngDimensions(bytes: Uint8Array): DeviceResolution | undefined {
	if (bytes.byteLength < 24) return undefined;
	for (let i = 0; i < PNG_MAGIC.length; i += 1) {
		if (bytes[i] !== PNG_MAGIC[i]) return undefined;
	}
	// IHDR chunk tag at bytes 12..15
	if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
		return undefined;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = view.getUint32(16, false);
	const height = view.getUint32(20, false);
	if (width < 1 || width > 32_768 || height < 1 || height > 32_768) return undefined;
	return { height, width };
}

const SESSION_DISCOVERY_SCRIPT = [
	'UID_NUM="$(id -u 2>/dev/null || printf 1000)"',
	'XDG_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"',
	'for cand in "$XDG_DIR"/wayland-*; do',
	'  case "$cand" in *.lock|*"*") continue ;; esac',
	'  if [ -S "$cand" ]; then',
	'    printf "wayland|%s|%s\\n" "$XDG_DIR" "$(basename "$cand")"',
	"    exit 0",
	"  fi",
	"done",
	"for xsock in /tmp/.X11-unix/X*; do",
	'  case "$xsock" in *"*") continue ;; esac',
	'  if [ -S "$xsock" ]; then',
	'    NUM="${xsock#/tmp/.X11-unix/X}"',
	'    printf "x11|%s|:%s\\n" "$XDG_DIR" "$NUM"',
	"    exit 0",
	"  fi",
	"done",
	'printf "headless|%s|\\n" "$XDG_DIR"',
].join("\n");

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

const WAYLAND_MODIFIERS = new Set([
	"ctrl",
	"control",
	"alt",
	"shift",
	"super",
	"logo",
	"win",
	"meta",
]);

function normalizeWaylandMod(mod: string): string {
	const lower = mod.toLowerCase();
	if (lower === "control") return "ctrl";
	if (lower === "super" || lower === "win" || lower === "meta") return "logo";
	return lower;
}

export interface DiscoveredLinuxSession {
	readonly display?: string;
	readonly env: Readonly<Record<string, string>>;
	readonly kind: "wayland" | "x11" | "headless";
}

export interface LinuxDesktopDriverOptions {
	readonly allowHeadlessTarget?: boolean;
	readonly display?: string;
	readonly enableAtSpi?: boolean;
	readonly hostLabel?: string;
	readonly includeShellCapability?: boolean;
	readonly remote?: boolean;
	readonly resolution?: DeviceResolution;
	readonly runner?: CommandRunner;
	readonly sessionType?: "x11" | "wayland";
	readonly targetId?: string;
}

export class LinuxDesktopDriver implements DeviceDriver {
	private readonly allowHeadlessTarget: boolean;
	private cachedSession: DiscoveredLinuxSession | undefined;
	private readonly enableAtSpi: boolean;
	private readonly explicitDisplay: string | undefined;
	private readonly explicitSessionType: "x11" | "wayland" | undefined;
	private readonly fallbackResolution: DeviceResolution;
	private readonly heldKeys = new Set<string>();
	private readonly hostLabel: string | undefined;
	public readonly id = "linux-desktop";
	private readonly includeShellCapability: boolean;
	private lastObservedResolution: DeviceResolution | undefined;
	private lastSyntheticPointer: { readonly x: number; readonly y: number } | undefined;
	private readonly remote: boolean;
	private readonly runner: CommandRunner;
	private readonly targetId: string;

	public constructor(options: LinuxDesktopDriverOptions = {}) {
		this.runner = options.runner ?? createBunCommandRunner();
		this.remote = options.remote === true;
		this.allowHeadlessTarget = options.allowHeadlessTarget === true;
		this.includeShellCapability = options.includeShellCapability === true;
		this.hostLabel = options.hostLabel;
		this.explicitDisplay = options.display;
		this.explicitSessionType = options.sessionType;
		this.fallbackResolution = options.resolution ?? { height: 1080, width: 1920 };
		this.enableAtSpi = options.enableAtSpi !== false;
		const defaultSession =
			options.sessionType ??
			(process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY !== undefined
				? "wayland"
				: "x11");
		this.targetId = options.targetId ?? `linux:${defaultSession}-0`;
	}

	public get currentSession(): DiscoveredLinuxSession | undefined {
		return this.cachedSession;
	}

	private async resolveSession(forceRefresh = false): Promise<DiscoveredLinuxSession> {
		if (!forceRefresh && this.cachedSession !== undefined) {
			return this.cachedSession;
		}
		if (this.explicitSessionType !== undefined || !this.remote) {
			const localWayland =
				this.explicitSessionType === "wayland" ||
				(this.explicitSessionType === undefined &&
					(process.env.XDG_SESSION_TYPE === "wayland" ||
						process.env.WAYLAND_DISPLAY !== undefined));
			const display =
				this.explicitDisplay ?? (localWayland ? process.env.WAYLAND_DISPLAY : process.env.DISPLAY);
			const kind: DiscoveredLinuxSession["kind"] = localWayland
				? "wayland"
				: display !== undefined
					? "x11"
					: "headless";
			const env: Record<string, string> = {};
			if (kind === "wayland" && display !== undefined) env.WAYLAND_DISPLAY = display;
			if (kind === "x11" && display !== undefined) env.DISPLAY = display;
			this.cachedSession = {
				...(display === undefined ? {} : { display }),
				env,
				kind,
			};
			return this.cachedSession;
		}

		const res = await this.runner.run(["sh", "-c", SESSION_DISCOVERY_SCRIPT], {
			timeoutMs: 4_000,
		});
		if (res.exitCode === 0) {
			const line = decodeUtf8(res.stdout).trim().split(/\r?\n/u)[0] ?? "";
			const [rawKind, xdgDir, sock] = line.split("|");
			const env: Record<string, string> = {};
			if (xdgDir !== undefined && xdgDir.length > 0) {
				env.XDG_RUNTIME_DIR = xdgDir;
			}
			if (rawKind === "wayland" && sock !== undefined && sock.length > 0) {
				env.WAYLAND_DISPLAY = sock;
				this.cachedSession = { display: sock, env, kind: "wayland" };
				return this.cachedSession;
			}
			if (rawKind === "x11" && sock !== undefined && sock.length > 0) {
				env.DISPLAY = sock;
				this.cachedSession = { display: sock, env, kind: "x11" };
				return this.cachedSession;
			}
			this.cachedSession = { env, kind: "headless" };
			return this.cachedSession;
		}
		this.cachedSession = { env: {}, kind: "headless" };
		return this.cachedSession;
	}

	private async exec(
		command: readonly string[],
		options?: ExecCommandOptions,
	): Promise<ExecCommandResult> {
		const session = await this.resolveSession(false);
		const mergedEnv =
			Object.keys(session.env).length === 0 && options?.env === undefined
				? undefined
				: { ...session.env, ...options?.env };
		return await this.runner.run(command, {
			...options,
			...(mergedEnv === undefined ? {} : { env: mergedEnv }),
		});
	}

	public async listTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		const session = await this.resolveSession(this.remote);
		if (session.kind === "headless") {
			if (!this.allowHeadlessTarget) return [];
			const capabilities: DeviceCapability[] = this.includeShellCapability
				? ["shell", "system"]
				: ["system"];
			const prefix = this.hostLabel ?? "Linux Host";
			return [
				{
					capabilities,
					label: `${prefix} (Headless SSH)`,
					platform: "linux",
					resolution: this.lastObservedResolution ?? this.fallbackResolution,
					targetId: this.targetId,
				},
			];
		}

		const [resolution, activeApp] = await Promise.all([
			this.detectResolution(session),
			this.detectActiveWindow(session),
		]);
		const capabilities: DeviceCapability[] = [
			...(this.includeShellCapability ? (["shell"] as const) : []),
			"frame.capture",
			"ui.tree",
			"pointer",
			"keyboard",
			"system",
			"autopilot",
		];
		const prefix = this.hostLabel ?? "Linux Desktop";
		return [
			{
				...(activeApp === undefined ? {} : { activeApp }),
				capabilities,
				label: `${prefix} (${session.kind.toUpperCase()}${session.display ? ` ${session.display}` : ""})`,
				platform: "linux",
				resolution,
				targetId: this.targetId,
			},
		];
	}

	public async detectHumanActivity(_targetId: string): Promise<string | undefined> {
		const session = await this.resolveSession(false);
		if (session.kind !== "x11" || this.lastSyntheticPointer === undefined) return undefined;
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
		if (keys.length === 0) return;
		const session = await this.resolveSession(false);
		for (const key of keys) {
			if (session.kind === "wayland") {
				await this.exec(["wtype", "-m", normalizeWaylandMod(key)], { timeoutMs: 1_500 });
			} else if (session.kind === "x11") {
				await this.exec(["xdotool", "keyup", key], { timeoutMs: 1_500 });
			}
		}
	}

	public async observe(options: DeviceObserveOptions): Promise<DeviceObservationResult> {
		const session = await this.resolveSession(false);
		if (session.kind === "headless") {
			return {
				capturedAtMs: Date.now(),
				resolution: this.lastObservedResolution ?? this.fallbackResolution,
				targetId: options.targetId,
			};
		}
		const [detectedRes, activeApp, frameBytes] = await Promise.all([
			this.detectResolution(session),
			this.detectActiveWindow(session),
			options.includeFrame ? this.captureScreenshotPng(session) : Promise.resolve(undefined),
		]);
		const pngDims = frameBytes === undefined ? undefined : parsePngDimensions(frameBytes);
		const resolution = pngDims ?? detectedRes;
		if (pngDims !== undefined) {
			this.lastObservedResolution = pngDims;
		}
		const uiNodes =
			options.includeUiTree && this.enableAtSpi
				? await this.probeAtSpiNodes(resolution, options.maxUiNodes)
				: undefined;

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
		const session = await this.resolveSession(false);
		const resolution = await this.detectResolution(session);
		switch (step.kind) {
			case "pointer":
			case "touch": {
				const pt = normalizedToPixel({ x: step.x ?? 500, y: step.y ?? 500 }, resolution);
				if (step.action === "move") {
					await this.movePointer(session, pt.x, pt.y);
				} else if (step.action === "click" || step.action === "tap") {
					await this.movePointer(session, pt.x, pt.y);
					await this.clickButton(session, "1");
				} else if (step.action === "right_click") {
					await this.movePointer(session, pt.x, pt.y);
					await this.clickButton(session, "3");
				} else if (step.action === "double_click") {
					await this.movePointer(session, pt.x, pt.y);
					if (session.kind === "wayland") {
						await this.clickButton(session, "1");
						await Bun.sleep(70);
						await this.clickButton(session, "1");
					} else {
						await this.exec(["xdotool", "click", "--repeat", "2", "--delay", "70", "1"]);
					}
				} else if (step.action === "drag" || step.action === "swipe") {
					const end = normalizedToPixel(
						{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
						resolution,
					);
					await this.movePointer(session, pt.x, pt.y);
					if (session.kind === "wayland") {
						await this.exec(["ydotool", "click", "0x40"]);
						await Bun.sleep(Math.min(1_000, Math.max(40, step.durationMs ?? 180)));
						await this.movePointer(session, end.x, end.y);
						await this.exec(["ydotool", "click", "0x80"]);
					} else {
						await this.exec(["xdotool", "mousedown", "1"]);
						await Bun.sleep(Math.min(1_000, Math.max(40, step.durationMs ?? 180)));
						await this.movePointer(session, end.x, end.y);
						await this.exec(["xdotool", "mouseup", "1"]);
					}
				} else if (step.kind === "pointer" && step.action === "scroll") {
					const button = (step.deltaY ?? 120) >= 0 ? "5" : "4";
					await this.clickButton(session, button);
				}
				return;
			}
			case "keyboard": {
				if (step.action === "type_text" && step.text !== undefined) {
					await this.typeUnicodeText(session, step.text);
					return;
				}
				if (step.action === "hotkey" && step.keys !== undefined && step.keys.length > 0) {
					await this.sendHotkey(session, step.keys);
					return;
				}
				const key = step.key ?? step.keys?.[0];
				if (key === undefined) return;
				if (session.kind === "wayland") {
					await this.sendWaylandKey(key, step.action, step.holdMs);
					return;
				}
				if (step.action === "down") {
					this.heldKeys.add(key);
					await this.exec(["xdotool", "keydown", key]);
				} else if (step.action === "up") {
					this.heldKeys.delete(key);
					await this.exec(["xdotool", "keyup", key]);
				} else if (step.holdMs !== undefined && step.holdMs > 0) {
					this.heldKeys.add(key);
					await this.exec(["xdotool", "keydown", key]);
					await Bun.sleep(step.holdMs);
					this.heldKeys.delete(key);
					await this.exec(["xdotool", "keyup", key]);
				} else {
					await this.exec(["xdotool", "key", "--clearmodifiers", key]);
				}
				return;
			}
			case "system": {
				if (step.action === "focus_window" && step.target !== undefined) {
					await this.exec(["wmctrl", "-a", step.target]);
				} else if (step.action === "launch_app" && step.target !== undefined) {
					await this.exec(["sh", "-c", `nohup ${step.target} >/dev/null 2>&1 &`]);
				} else if (step.action === "clipboard_set" && step.target !== undefined) {
					await this.setClipboard(session, step.target);
				}
				return;
			}
			case "gamepad":
			case "wait_ui":
			case "assert_text":
				return;
		}
	}

	private async movePointer(session: DiscoveredLinuxSession, x: number, y: number): Promise<void> {
		this.lastSyntheticPointer = { x, y };
		if (session.kind === "wayland") {
			await this.exec(["ydotool", "mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
			return;
		}
		await this.exec(["xdotool", "mousemove", String(x), String(y)]);
	}

	private async clickButton(session: DiscoveredLinuxSession, button: string): Promise<void> {
		if (session.kind === "wayland") {
			const code = button === "3" ? "0xC1" : button === "4" || button === "5" ? "0xC2" : "0xC0";
			await this.exec(["ydotool", "click", code]);
			return;
		}
		await this.exec(["xdotool", "click", button]);
	}

	private async sendHotkey(
		session: DiscoveredLinuxSession,
		keys: readonly string[],
	): Promise<void> {
		if (session.kind === "wayland") {
			const args: string[] = ["wtype"];
			const heldMods: string[] = [];
			for (const rawKey of keys) {
				if (WAYLAND_MODIFIERS.has(rawKey.toLowerCase())) {
					const mod = normalizeWaylandMod(rawKey);
					heldMods.push(mod);
					args.push("-M", mod);
				} else {
					args.push("-k", rawKey);
				}
			}
			for (const mod of heldMods.toReversed()) {
				args.push("-m", mod);
			}
			const res = await this.exec(args);
			if (res.exitCode === 0) return;
		}
		await this.exec(["xdotool", "key", "--clearmodifiers", keys.join("+")]);
	}

	private async sendWaylandKey(
		key: string,
		action: "press" | "down" | "up" | "type_text" | "hotkey",
		holdMs?: number,
	): Promise<void> {
		const isMod = WAYLAND_MODIFIERS.has(key.toLowerCase());
		if (action === "down" && isMod) {
			this.heldKeys.add(key);
			await this.exec(["wtype", "-M", normalizeWaylandMod(key)]);
			return;
		}
		if (action === "up" && isMod) {
			this.heldKeys.delete(key);
			await this.exec(["wtype", "-m", normalizeWaylandMod(key)]);
			return;
		}
		if (holdMs !== undefined && holdMs > 0 && isMod) {
			const mod = normalizeWaylandMod(key);
			this.heldKeys.add(key);
			await this.exec(["wtype", "-M", mod]);
			await Bun.sleep(holdMs);
			this.heldKeys.delete(key);
			await this.exec(["wtype", "-m", mod]);
			return;
		}
		await this.exec(["wtype", "-k", key]);
	}

	private async setClipboard(session: DiscoveredLinuxSession, text: string): Promise<boolean> {
		if (session.kind === "wayland") {
			const wl = await this.exec(["wl-copy"], { stdin: text, timeoutMs: 2_000 });
			if (wl.exitCode === 0) return true;
		}
		const xclip = await this.exec(["xclip", "-selection", "clipboard"], {
			stdin: text,
			timeoutMs: 2_000,
		});
		return xclip.exitCode === 0;
	}

	private async typeUnicodeText(session: DiscoveredLinuxSession, text: string): Promise<void> {
		if (session.kind === "wayland") {
			const wtype = await this.exec(["wtype", "--", text]);
			if (wtype.exitCode === 0) return;
			if (await this.setClipboard(session, text)) {
				await this.sendHotkey(session, ["ctrl", "v"]);
				return;
			}
			await this.exec(["ydotool", "type", "--", text]);
			return;
		}
		if (!/^[\x20-\x7e]+$/u.test(text) && (await this.setClipboard(session, text))) {
			await this.exec(["xdotool", "key", "--clearmodifiers", "ctrl+v"]);
			return;
		}
		await this.exec(["xdotool", "type", "--clearmodifiers", "--delay", "12", "--", text]);
	}

	private async readPointerLocation(): Promise<
		{ readonly x: number; readonly y: number } | undefined
	> {
		const res = await this.exec(["xdotool", "getmouselocation", "--shell"], {
			timeoutMs: 1_500,
		});
		if (res.exitCode !== 0) return undefined;
		const out = decodeUtf8(res.stdout);
		const xMatch = /^X=(\d+)$/mu.exec(out);
		const yMatch = /^Y=(\d+)$/mu.exec(out);
		if (xMatch === null || yMatch === null) return undefined;
		return { x: Number(xMatch[1]), y: Number(yMatch[1]) };
	}

	private async detectResolution(session: DiscoveredLinuxSession): Promise<DeviceResolution> {
		if (session.kind === "wayland") {
			const wlr = await this.exec(["wlr-randr"], { timeoutMs: 2_000 });
			if (wlr.exitCode === 0) {
				const match = /(\d{3,5})x(\d{3,5})\s+px[^\r\n]*current/iu.exec(decodeUtf8(wlr.stdout));
				if (match !== null) {
					const parsed = { height: Number(match[2]), width: Number(match[1]) };
					this.lastObservedResolution = parsed;
					return parsed;
				}
			}
			if (this.lastObservedResolution !== undefined) {
				return this.lastObservedResolution;
			}
			return this.fallbackResolution;
		}
		const res = await this.exec(["xdpyinfo"], { timeoutMs: 2_000 });
		if (res.exitCode === 0) {
			const match = /dimensions:\s+(\d+)x(\d+)\s+pixels/iu.exec(decodeUtf8(res.stdout));
			if (match !== null) return { height: Number(match[2]), width: Number(match[1]) };
		}
		return this.lastObservedResolution ?? this.fallbackResolution;
	}

	private async detectActiveWindow(
		session: DiscoveredLinuxSession,
	): Promise<DeviceActiveApp | undefined> {
		if (session.kind === "wayland") {
			const hypr = await this.exec(["hyprctl", "activewindow", "-j"], { timeoutMs: 1_500 });
			if (hypr.exitCode === 0) {
				try {
					const parsed = JSON.parse(decodeUtf8(hypr.stdout)) as {
						readonly address?: string;
						readonly class?: string;
						readonly pid?: number;
						readonly title?: string;
					};
					if (parsed.class !== undefined || parsed.title !== undefined) {
						return {
							...(parsed.class ? { appId: parsed.class } : {}),
							...(typeof parsed.pid === "number" && parsed.pid >= 0 ? { pid: parsed.pid } : {}),
							...(parsed.title ? { title: parsed.title } : {}),
							...(parsed.address ? { windowId: parsed.address } : {}),
						};
					}
				} catch {}
			}
			return undefined;
		}
		const winRes = await this.exec(["xdotool", "getactivewindow"], { timeoutMs: 1_500 });
		if (winRes.exitCode !== 0) return undefined;
		const windowId = decodeUtf8(winRes.stdout).trim();
		if (windowId.length === 0) return undefined;
		const nameRes = await this.exec(["xdotool", "getwindowname", windowId], {
			timeoutMs: 1_500,
		});
		const title = nameRes.exitCode === 0 ? decodeUtf8(nameRes.stdout).trim() : undefined;
		return {
			...(title !== undefined && title.length > 0 ? { title } : {}),
			windowId,
		};
	}

	private async captureScreenshotPng(
		session: DiscoveredLinuxSession,
	): Promise<Uint8Array | undefined> {
		const candidates: readonly (readonly string[])[] =
			session.kind === "wayland"
				? [["grim", "-t", "png", "-"]]
				: [
						["maim", "--format=png", "--hidecursor"],
						["import", "-window", "root", "png:-"],
					];
		for (const cmd of candidates) {
			const res = await this.exec(cmd, { timeoutMs: 6_000 });
			if (res.exitCode === 0 && res.stdout.byteLength > 0) return res.stdout;
		}
		return undefined;
	}

	private async probeAtSpiNodes(
		resolution: DeviceResolution,
		maxNodes: number,
	): Promise<DeviceUiNode[] | undefined> {
		const res = await this.exec(["python3", "-c", ATSPI_PROBE_SCRIPT, String(maxNodes)], {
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
