import {
	normalizedToPixel,
	type DeviceActionStep,
	type DeviceActiveApp,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceResolution,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import { AdbCliController, parseAdbDevicesDetailed } from "./android-adb-client.ts";
import {
	AndroidFastCaptureBridge,
	buildAndroidMotionDragShellScript,
	buildAndroidMotionPathShellScript,
	buildAndroidPinchShellScript,
	executeAndroidAccessibilityStep,
	isLikelyFullscreenGamePackage,
} from "./android-fast-bridge.ts";
import { parseAndroidUiautomatorXml } from "./android-xml.ts";
import {
	decodeUtf8,
	type AccessibilityActionStep,
	type CommandRunner,
	type DeviceDriver,
} from "./types.ts";

const ANDROID_KEYCODES: Readonly<Record<string, number>> = {
	app_switch: 187,
	back: 4,
	backspace: 67,
	delete: 112,
	down: 20,
	enter: 66,
	escape: 111,
	home: 3,
	keycode_wakeup: 224,
	left: 21,
	menu: 82,
	page_down: 93,
	page_up: 92,
	power: 26,
	recents: 187,
	return: 66,
	right: 22,
	space: 62,
	tab: 61,
	up: 19,
	volume_down: 25,
	volume_up: 24,
	wakeup: 224,
};

const ACTIVE_APP_CACHE_TTL_MS = 1_500;

function parseWmSize(output: string): DeviceResolution {
	const override = /Override size:\s*(\d+)x(\d+)/iu.exec(output);
	if (override !== null) {
		return { height: Number(override[2]), width: Number(override[1]) };
	}
	const physical = /Physical size:\s*(\d+)x(\d+)/iu.exec(output);
	if (physical !== null) {
		return { height: Number(physical[2]), width: Number(physical[1]) };
	}
	return { height: 1080, width: 1920 };
}

function parseResumedActivity(output: string): DeviceActiveApp | undefined {
	const match =
		/(?:mResumedActivity|topResumedActivity|ResumedActivity|mCurrentFocus)[^/\n]*?\s([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/u.exec(
			output,
		);
	if (match?.[1] === undefined) return undefined;
	return {
		packageName: match[1],
		title: `${match[1]}/${match[2] ?? ""}`,
	};
}

export interface AndroidAdbDriverOptions {
	readonly adbBin?: string;
	readonly adbHomeDir?: string;
	readonly cli?: AdbCliController;
	readonly labelPrefix?: string;
	readonly preferRawGzip?: boolean;
	readonly runner?: CommandRunner;
	readonly serialFilter?: readonly string[];
	readonly skipGameUiTreeOnFastCapture?: boolean;
	readonly targetIdPrefix?: string;
	readonly uiTreeTimeoutMs?: number;
}

export class AndroidAdbDriver implements DeviceDriver {
	private readonly activeApps = new Map<
		string,
		{ readonly app: DeviceActiveApp | undefined; readonly atMs: number }
	>();
	private readonly captureBridge: AndroidFastCaptureBridge;
	public readonly cli: AdbCliController;
	private readonly gameUiTreeTimedOutSerials = new Set<string>();
	public readonly id = "android-adb";
	private readonly labelPrefix: string;
	private readonly resolutions = new Map<string, DeviceResolution>();
	private readonly serialFilter: ReadonlySet<string> | undefined;
	private readonly skipGameUiTreeOnFastCapture: boolean;
	private readonly targetIdPrefix: string;
	private readonly uiTreeTimeoutMs: number;

	public constructor(options: AndroidAdbDriverOptions = {}) {
		this.cli =
			options.cli ??
			new AdbCliController({
				...(options.adbBin === undefined ? {} : { adbBin: options.adbBin }),
				...(options.adbHomeDir === undefined ? {} : { adbHomeDir: options.adbHomeDir }),
				...(options.runner === undefined ? {} : { runner: options.runner }),
			});
		this.captureBridge = new AndroidFastCaptureBridge(
			this.cli,
			options.preferRawGzip === undefined ? {} : { preferRawGzip: options.preferRawGzip },
		);
		this.serialFilter =
			options.serialFilter === undefined || options.serialFilter.length === 0
				? undefined
				: new Set(options.serialFilter);
		this.targetIdPrefix = options.targetIdPrefix ?? "android:";
		this.labelPrefix = options.labelPrefix ?? "Android";
		this.skipGameUiTreeOnFastCapture = options.skipGameUiTreeOnFastCapture !== false;
		this.uiTreeTimeoutMs = options.uiTreeTimeoutMs ?? 3_500;
	}

	public async listTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		const res = await this.cli.run(["devices", "-l"], { timeoutMs: 4_000 });
		if (res.exitCode !== 0) return [];
		const devices = parseAdbDevicesDetailed(decodeUtf8(res.stdout)).filter(
			(item) => item.state === "device",
		);
		const targets: DeviceTargetDescriptor[] = [];
		for (const dev of devices) {
			if (this.serialFilter !== undefined && !this.serialFilter.has(dev.serial)) continue;
			const targetId = `${this.targetIdPrefix}${dev.serial}`;
			const [sizeRes, activeApp] = await Promise.all([
				this.adb(dev.serial, ["shell", "wm", "size"], 3_000),
				this.queryActiveApp(dev.serial, true),
			]);
			const resolution =
				sizeRes.exitCode === 0
					? parseWmSize(decodeUtf8(sizeRes.stdout))
					: { height: 1080, width: 1920 };
			this.resolutions.set(dev.serial, resolution);
			targets.push({
				...(activeApp === undefined ? {} : { activeApp }),
				capabilities: [
					"frame.capture",
					"ui.tree",
					"a11y",
					"touch",
					"pointer",
					"keyboard",
					"system",
					"autopilot",
				],
				captureBackend: this.captureBridge.backendFor(dev.serial),
				inputBackend: "adb-input+a11y",
				label: dev.model
					? `${this.labelPrefix} ${dev.model} (${dev.serial})`
					: `${this.labelPrefix} (${dev.serial})`,
				platform: "android",
				resolution,
				targetId,
			});
		}
		return targets;
	}

	public async observe(options: DeviceObserveOptions): Promise<DeviceObservationResult> {
		const serial = this.serialFromTarget(options.targetId);
		const resolution = await this.ensureResolution(serial);
		const activeApp = await this.queryActiveApp(serial, options.fastCapture !== true);
		const isFullscreenGame = isLikelyFullscreenGamePackage(activeApp?.packageName);
		if (!isFullscreenGame) {
			this.gameUiTreeTimedOutSerials.delete(serial);
		}

		// Only skip UI tree when we ALSO requested a frame (e.g. high-FPS live console stream) AND
		// uiautomator previously timed out on this active fullscreen game. Pure tree queries
		// (like text_match/ui_selector watchers with includeFrame: false) always probe uiautomator.
		const skipTreeForRealtimeGame =
			options.includeUiTree &&
			options.includeFrame &&
			options.fastCapture === true &&
			this.skipGameUiTreeOnFastCapture &&
			isFullscreenGame &&
			this.gameUiTreeTimedOutSerials.has(serial);

		const treeTimeoutMs =
			options.fastCapture === true && isFullscreenGame
				? Math.min(1_500, this.uiTreeTimeoutMs)
				: this.uiTreeTimeoutMs;

		const [capturedFrame, xmlOutcome] = await Promise.all([
			options.includeFrame
				? this.captureBridge.captureFrame(serial, resolution, options.fastCapture === true)
				: Promise.resolve(undefined),
			options.includeUiTree && !skipTreeForRealtimeGame
				? this.dumpUiXml(serial, treeTimeoutMs)
				: Promise.resolve(undefined),
		]);

		if (xmlOutcome?.timedOut === true && isFullscreenGame) {
			this.gameUiTreeTimedOutSerials.add(serial);
		} else if (xmlOutcome?.xml !== undefined) {
			this.gameUiTreeTimedOutSerials.delete(serial);
		}

		const effectiveRes =
			capturedFrame !== undefined
				? { height: capturedFrame.height, width: capturedFrame.width }
				: resolution;
		if (
			capturedFrame !== undefined &&
			(capturedFrame.width !== resolution.width || capturedFrame.height !== resolution.height)
		) {
			this.resolutions.set(serial, effectiveRes);
		}

		const xmlRes = xmlOutcome?.xml;
		const uiNodes =
			xmlRes !== undefined && xmlRes.length > 0
				? parseAndroidUiautomatorXml(xmlRes, effectiveRes, options.maxUiNodes)
				: undefined;
		const frame =
			capturedFrame !== undefined
				? {
						base64Data: Buffer.from(capturedFrame.bytes).toString("base64"),
						height: capturedFrame.height,
						mimeType: capturedFrame.mimeType,
						somAnnotated: false,
						width: capturedFrame.width,
					}
				: undefined;

		return {
			...(activeApp === undefined ? {} : { activeApp }),
			...(capturedFrame === undefined ? {} : { captureBackend: capturedFrame.backend }),
			capturedAtMs: Date.now(),
			...(frame === undefined ? {} : { frame }),
			inputBackend: "adb-input+a11y",
			resolution: effectiveRes,
			targetId: options.targetId,
			...(uiNodes === undefined ? {} : { uiNodes }),
			...(skipTreeForRealtimeGame || xmlOutcome?.timedOut === true
				? {
						uiTreeSkippedReason: `Skipped blocking uiautomator dump on active fullscreen game (${activeApp?.packageName ?? "game"}).`,
					}
				: {}),
		};
	}

	public async executeAccessibilityAction(
		targetId: string,
		step: AccessibilityActionStep,
		node: DeviceUiNode,
	): Promise<void> {
		const serial = this.serialFromTarget(targetId);
		const resolution = await this.ensureResolution(serial);
		await executeAndroidAccessibilityStep({
			adb: (s, args, timeoutMs) => this.adb(s, args, timeoutMs),
			injectText: (s, text) => this.injectText(s, text),
			node,
			requireAdb: (s, args) => this.requireAdb(s, args),
			resolution,
			serial,
			step,
		});
	}

	public async executePrimitive(targetId: string, step: DeviceActionStep): Promise<void> {
		const serial = this.serialFromTarget(targetId);
		const resolution = await this.ensureResolution(serial);

		switch (step.kind) {
			case "touch":
			case "pointer": {
				const pt = normalizedToPixel({ x: step.x ?? 500, y: step.y ?? 500 }, resolution);
				if (step.action === "tap" || step.action === "click") {
					await this.requireAdb(serial, [
						"shell",
						"input",
						"touchscreen",
						"tap",
						String(pt.x),
						String(pt.y),
					]);
				} else if (step.action === "double_click") {
					await this.requireAdb(serial, [
						"shell",
						"input",
						"touchscreen",
						"tap",
						String(pt.x),
						String(pt.y),
					]);
					await Bun.sleep(60);
					await this.requireAdb(serial, [
						"shell",
						"input",
						"touchscreen",
						"tap",
						String(pt.x),
						String(pt.y),
					]);
				} else if (step.action === "long_press" || step.action === "right_click") {
					const hold = step.durationMs ?? 650;
					await this.requireAdb(serial, [
						"shell",
						"input",
						"touchscreen",
						"swipe",
						String(pt.x),
						String(pt.y),
						String(pt.x),
						String(pt.y),
						String(hold),
					]);
				} else if (step.action === "swipe") {
					const end = normalizedToPixel(
						{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
						resolution,
					);
					if (step.holdStartMs !== undefined || step.holdEndMs !== undefined) {
						const swipeDurationMs = step.durationMs ?? 280;
						const swipeScript = buildAndroidMotionDragShellScript({
							durationMs: swipeDurationMs,
							endX: end.x,
							endY: end.y,
							holdEndMs: step.holdEndMs ?? 0,
							holdStartMs: step.holdStartMs ?? 0,
							startX: pt.x,
							startY: pt.y,
						});
						await this.requireAdb(
							serial,
							["shell", "sh", "-c", swipeScript],
							Math.max(5_000, swipeDurationMs + 3_000),
						);
					} else {
						await this.requireAdb(serial, [
							"shell",
							"input",
							"touchscreen",
							"swipe",
							String(pt.x),
							String(pt.y),
							String(end.x),
							String(end.y),
							String(step.durationMs ?? 280),
						]);
					}
				} else if (step.action === "drag") {
					const end = normalizedToPixel(
						{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
						resolution,
					);
					const dragDurationMs = step.durationMs ?? 360;
					const dragScript = buildAndroidMotionDragShellScript({
						durationMs: dragDurationMs,
						endX: end.x,
						endY: end.y,
						...(step.holdStartMs === undefined ? {} : { holdStartMs: step.holdStartMs }),
						...(step.holdEndMs === undefined ? {} : { holdEndMs: step.holdEndMs }),
						startX: pt.x,
						startY: pt.y,
					});
					await this.requireAdb(
						serial,
						["shell", "sh", "-c", dragScript],
						Math.max(5_000, dragDurationMs + 3_000),
					);
				} else if (step.action === "path") {
					const waypoints = step.waypoints;
					if (waypoints === undefined) {
						throw new Error("android_path_requires_waypoints");
					}
					const motionWaypoints = waypoints.map((waypoint) => {
						const point = normalizedToPixel({ x: waypoint.x, y: waypoint.y }, resolution);
						return {
							...(waypoint.holdMs === undefined ? {} : { holdMs: waypoint.holdMs }),
							x: point.x,
							y: point.y,
						};
					});
					const pathDurationMs = step.durationMs ?? 180;
					const pathScript = buildAndroidMotionPathShellScript({
						durationMs: pathDurationMs,
						waypoints: motionWaypoints,
					});
					const pathTimeoutMs = Math.max(
						5_000,
						Math.min(30_000, motionWaypoints.length * pathDurationMs + 5_000),
					);
					await this.requireAdb(serial, ["shell", "sh", "-c", pathScript], pathTimeoutMs);
				} else if (step.kind === "touch" && step.action === "pinch") {
					const pinchScript = buildAndroidPinchShellScript({
						centerX: pt.x,
						centerY: pt.y,
						durationMs: step.durationMs ?? 320,
						resolution,
						scale: step.scale ?? 0.6,
					});
					await this.requireAdb(serial, ["shell", "sh", "-c", pinchScript]);
				} else if (step.kind === "pointer" && step.action === "scroll") {
					const deltaPx = Math.round(((step.deltaY ?? 240) / 1_000) * resolution.height);
					const endY = Math.max(16, Math.min(resolution.height - 16, pt.y - deltaPx));
					await this.requireAdb(serial, [
						"shell",
						"input",
						"swipe",
						String(pt.x),
						String(pt.y),
						String(pt.x),
						String(endY),
						"220",
					]);
				}
				return;
			}
			case "keyboard": {
				if (step.action === "type_text" && step.text !== undefined) {
					await this.injectText(serial, step.text);
					return;
				}
				const keyName = (step.key ?? step.keys?.[0] ?? "").toLowerCase();
				const code = ANDROID_KEYCODES[keyName];
				if (code !== undefined) {
					await this.requireAdb(serial, ["shell", "input", "keyevent", String(code)]);
				} else if (/^keycode_[a-z0-9_]+$/iu.test(keyName)) {
					await this.requireAdb(serial, ["shell", "input", "keyevent", keyName.toUpperCase()]);
				} else if (keyName.length === 1) {
					await this.injectText(serial, keyName);
				}
				return;
			}
			case "system": {
				if (step.action === "back") {
					await this.requireAdb(serial, ["shell", "input", "keyevent", "4"]);
				} else if (step.action === "home") {
					await this.requireAdb(serial, ["shell", "input", "keyevent", "3"]);
				} else if (step.action === "recents") {
					await this.requireAdb(serial, ["shell", "input", "keyevent", "187"]);
				} else if (step.action === "notifications") {
					await this.requireAdb(serial, ["shell", "cmd", "statusbar", "expand-notifications"]);
				} else if (step.action === "quick_settings") {
					await this.requireAdb(serial, ["shell", "cmd", "statusbar", "expand-settings"]);
				} else if (step.action === "launch_app" && step.target !== undefined) {
					this.activeApps.delete(serial);
					this.gameUiTreeTimedOutSerials.delete(serial);
					if (step.target.includes("/")) {
						await this.requireAdb(serial, ["shell", "am", "start", "-n", step.target]);
					} else {
						await this.requireAdb(serial, [
							"shell",
							"monkey",
							"-p",
							step.target,
							"-c",
							"android.intent.category.LAUNCHER",
							"1",
						]);
					}
				} else if (step.action === "clipboard_set" && step.target !== undefined) {
					await this.adb(serial, ["shell", "cmd", "clipboard", "set-text", step.target]);
				}
				return;
			}
			case "a11y":
			case "gamepad":
			case "wait_ui":
			case "assert_text":
				return;
		}
	}

	private serialFromTarget(targetId: string): string {
		if (targetId.startsWith(this.targetIdPrefix)) {
			return targetId.slice(this.targetIdPrefix.length);
		}
		return targetId.startsWith("android:") ? targetId.slice("android:".length) : targetId;
	}

	private async queryActiveApp(
		serial: string,
		forceFresh: boolean,
	): Promise<DeviceActiveApp | undefined> {
		const now = Date.now();
		const cached = this.activeApps.get(serial);
		if (!forceFresh && cached !== undefined && now - cached.atMs <= ACTIVE_APP_CACHE_TTL_MS) {
			return cached.app;
		}
		const actRes = await this.adb(serial, ["shell", "dumpsys", "activity", "activities"], 2_500);
		const parsed =
			actRes.exitCode === 0 ? parseResumedActivity(decodeUtf8(actRes.stdout)) : cached?.app;
		this.activeApps.set(serial, { app: parsed, atMs: now });
		return parsed;
	}

	private async ensureResolution(serial: string): Promise<DeviceResolution> {
		const cached = this.resolutions.get(serial);
		if (cached !== undefined) return cached;
		const res = await this.adb(serial, ["shell", "wm", "size"], 3_000);
		const parsed =
			res.exitCode === 0 ? parseWmSize(decodeUtf8(res.stdout)) : { height: 1080, width: 1920 };
		this.resolutions.set(serial, parsed);
		return parsed;
	}

	private async dumpUiXml(
		serial: string,
		timeoutMs: number,
	): Promise<{ readonly timedOut: boolean; readonly xml?: string }> {
		const tty = await this.adb(
			serial,
			["exec-out", "uiautomator", "dump", "--compressed", "/dev/tty"],
			timeoutMs,
		);
		if (tty.exitCode === 124) {
			return { timedOut: true };
		}
		let text = decodeUtf8(tty.stdout);
		let xmlStart = text.indexOf("<hierarchy");
		if (xmlStart === -1) {
			const legacy = await this.adb(
				serial,
				["exec-out", "uiautomator", "dump", "/dev/tty"],
				timeoutMs,
			);
			if (legacy.exitCode === 124) {
				return { timedOut: true };
			}
			text = decodeUtf8(legacy.stdout);
			xmlStart = text.indexOf("<hierarchy");
		}
		if (xmlStart !== -1) {
			const xmlEnd = text.lastIndexOf("</hierarchy>");
			const xml =
				xmlEnd !== -1 ? text.slice(xmlStart, xmlEnd + "</hierarchy>".length) : text.slice(xmlStart);
			return { timedOut: false, xml };
		}
		return { timedOut: false };
	}

	private async injectText(serial: string, text: string): Promise<void> {
		if (/^[\x20-\x7e]+$/u.test(text)) {
			const escaped = text.replaceAll(" ", "%s").replace(/([&|;<>()`$"\\'*?[#~=%])/gu, "\\$1");
			await this.requireAdb(serial, ["shell", "input", "text", escaped]);
			return;
		}
		// Non-ASCII / CJK text: try ADBKeyboard broadcast first, then clipboard paste fallback.
		const b64 = Buffer.from(text, "utf8").toString("base64");
		const broadcast = await this.adb(serial, [
			"shell",
			"am",
			"broadcast",
			"-a",
			"ADB_INPUT_B64",
			"--es",
			"msg",
			b64,
		]);
		if (broadcast.exitCode === 0 && decodeUtf8(broadcast.stdout).includes("result=-1")) return;
		await this.adb(serial, ["shell", "cmd", "clipboard", "set-text", text]);
		await this.requireAdb(serial, ["shell", "input", "keyevent", "279"]); // KEYCODE_PASTE
	}

	private adb(serial: string, args: readonly string[], timeoutMs = 5_000) {
		return this.cli.run(["-s", serial, ...args], { timeoutMs });
	}

	private async requireAdb(
		serial: string,
		args: readonly string[],
		timeoutMs?: number,
	): Promise<void> {
		const res = await this.adb(serial, args, timeoutMs);
		if (res.exitCode !== 0) {
			throw new Error(`adb_command_failed (${args.join(" ")}): ${res.stderr.trim()}`);
		}
	}
}
