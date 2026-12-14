import {
	normalizedToPixel,
	type DeviceActionStep,
	type DeviceCapability,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceResolution,
	type DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import {
	captureLinuxScreenshot,
	detectLinuxActiveWindow,
	detectLinuxResolution,
	formatMissingFrameReason,
	parseJpegDimensions,
	parsePngDimensions,
	probeLinuxAtSpiNodes,
	SESSION_DISCOVERY_SCRIPT,
	type DiscoveredLinuxSession,
} from "./linux-capture.ts";
import {
	createBunCommandRunner,
	decodeUtf8,
	type CommandRunner,
	type DeviceDriver,
	type ExecCommandOptions,
	type ExecCommandResult,
} from "./types.ts";

export { parseJpegDimensions, parsePngDimensions, type DiscoveredLinuxSession };

const HUMAN_POINTER_DRIFT_PX = 24;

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

	private async detectResolution(session: DiscoveredLinuxSession): Promise<DeviceResolution> {
		const detected = await detectLinuxResolution(
			(cmd, opts) => this.exec(cmd, opts),
			session,
			this.lastObservedResolution,
			this.fallbackResolution,
		);
		if (detected.observed !== undefined) {
			this.lastObservedResolution = detected.observed;
		}
		return detected.resolution;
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
			detectLinuxActiveWindow((cmd, opts) => this.exec(cmd, opts), session),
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
		const shouldRefresh = this.remote && this.cachedSession?.kind === "headless";
		const session = await this.resolveSession(shouldRefresh);
		if (session.kind === "headless") {
			return {
				capturedAtMs: Date.now(),
				...(options.includeFrame
					? { frameUnavailableReason: formatMissingFrameReason(session) }
					: {}),
				resolution: this.lastObservedResolution ?? this.fallbackResolution,
				targetId: options.targetId,
			};
		}
		const execFn = (cmd: readonly string[], opts?: ExecCommandOptions) => this.exec(cmd, opts);
		const hintRes = this.lastObservedResolution ?? this.fallbackResolution;
		const [detectedRes, activeApp, capturedFrame] = await Promise.all([
			this.detectResolution(session),
			detectLinuxActiveWindow(execFn, session),
			options.includeFrame
				? captureLinuxScreenshot(execFn, session, hintRes)
				: Promise.resolve(undefined),
		]);
		const resolution = capturedFrame?.dimensions ?? detectedRes;
		if (capturedFrame?.dimensions !== undefined) {
			this.lastObservedResolution = capturedFrame.dimensions;
		}
		const uiNodes =
			options.includeUiTree && this.enableAtSpi
				? await probeLinuxAtSpiNodes(execFn, resolution, options.maxUiNodes)
				: undefined;

		return {
			...(activeApp === undefined ? {} : { activeApp }),
			capturedAtMs: Date.now(),
			...(capturedFrame === undefined
				? options.includeFrame
					? { frameUnavailableReason: formatMissingFrameReason(session) }
					: {}
				: {
						frame: {
							base64Data: Buffer.from(capturedFrame.bytes).toString("base64"),
							height: resolution.height,
							mimeType: capturedFrame.mimeType,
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
		const shouldRefresh = this.remote && this.cachedSession?.kind === "headless";
		const session = await this.resolveSession(shouldRefresh);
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
}
