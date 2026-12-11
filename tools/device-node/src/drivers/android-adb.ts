import {
	normalizedToPixel,
	type DeviceActionStep,
	type DeviceActiveApp,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceResolution,
	type DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import { parseAndroidUiautomatorXml } from "./android-xml.ts";
import {
	createBunCommandRunner,
	decodeUtf8,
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
	left: 21,
	menu: 82,
	recents: 187,
	return: 66,
	right: 22,
	space: 62,
	tab: 61,
	up: 19,
};

function parseAdbDevicesOutput(output: string): readonly {
	readonly model?: string;
	readonly serial: string;
}[] {
	const results: { readonly model?: string; readonly serial: string }[] = [];
	for (const rawLine of output.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("List of devices")) continue;
		const parts = line.split(/\s+/u);
		const serial = parts[0];
		const state = parts[1];
		if (serial === undefined || state !== "device") continue;
		const modelToken = parts.find((part) => part.startsWith("model:"));
		const model = modelToken?.slice("model:".length).replaceAll("_", " ");
		results.push({ ...(model === undefined ? {} : { model }), serial });
	}
	return results;
}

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
		/(?:mResumedActivity|topResumedActivity|ResumedActivity)[^/\n]*?\s([a-zA-Z0-9_.]+)\/([a-zA-Z0-9_.$]+)/u.exec(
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
	readonly runner?: CommandRunner;
	readonly serialFilter?: readonly string[];
}

export class AndroidAdbDriver implements DeviceDriver {
	public readonly id = "android-adb";
	private readonly adbBin: string;
	private readonly resolutions = new Map<string, DeviceResolution>();
	private readonly runner: CommandRunner;
	private readonly serialFilter: ReadonlySet<string> | undefined;

	public constructor(options: AndroidAdbDriverOptions = {}) {
		this.adbBin = options.adbBin ?? "adb";
		this.runner = options.runner ?? createBunCommandRunner();
		this.serialFilter =
			options.serialFilter === undefined || options.serialFilter.length === 0
				? undefined
				: new Set(options.serialFilter);
	}

	public async listTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		const res = await this.runner.run([this.adbBin, "devices", "-l"], { timeoutMs: 4_000 });
		if (res.exitCode !== 0) return [];
		const devices = parseAdbDevicesOutput(decodeUtf8(res.stdout));
		const targets: DeviceTargetDescriptor[] = [];
		for (const dev of devices) {
			if (this.serialFilter !== undefined && !this.serialFilter.has(dev.serial)) continue;
			const targetId = `android:${dev.serial}`;
			const [sizeRes, actRes] = await Promise.all([
				this.adb(dev.serial, ["shell", "wm", "size"], 3_000),
				this.adb(dev.serial, ["shell", "dumpsys", "activity", "activities"], 3_500),
			]);
			const resolution =
				sizeRes.exitCode === 0
					? parseWmSize(decodeUtf8(sizeRes.stdout))
					: { height: 1080, width: 1920 };
			this.resolutions.set(dev.serial, resolution);
			const activeApp =
				actRes.exitCode === 0 ? parseResumedActivity(decodeUtf8(actRes.stdout)) : undefined;
			targets.push({
				...(activeApp === undefined ? {} : { activeApp }),
				capabilities: [
					"frame.capture",
					"ui.tree",
					"touch",
					"pointer",
					"keyboard",
					"system",
					"autopilot",
				],
				label: dev.model ? `Android ${dev.model} (${dev.serial})` : `Android (${dev.serial})`,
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
		const [frameRes, xmlRes, actRes] = await Promise.all([
			options.includeFrame
				? this.adb(serial, ["exec-out", "screencap", "-p"], 8_000)
				: Promise.resolve(undefined),
			options.includeUiTree ? this.dumpUiXml(serial) : Promise.resolve(undefined),
			this.adb(serial, ["shell", "dumpsys", "activity", "activities"], 3_500),
		]);

		const activeApp =
			actRes.exitCode === 0 ? parseResumedActivity(decodeUtf8(actRes.stdout)) : undefined;
		const uiNodes =
			xmlRes !== undefined && xmlRes.length > 0
				? parseAndroidUiautomatorXml(xmlRes, resolution, options.maxUiNodes)
				: undefined;
		const frame =
			frameRes !== undefined && frameRes.exitCode === 0 && frameRes.stdout.byteLength > 0
				? {
						base64Data: Buffer.from(frameRes.stdout).toString("base64"),
						height: resolution.height,
						mimeType: "image/png" as const,
						somAnnotated: false,
						width: resolution.width,
					}
				: undefined;

		return {
			...(activeApp === undefined ? {} : { activeApp }),
			capturedAtMs: Date.now(),
			...(frame === undefined ? {} : { frame }),
			resolution,
			targetId: options.targetId,
			...(uiNodes === undefined ? {} : { uiNodes }),
		};
	}

	public async executePrimitive(targetId: string, step: DeviceActionStep): Promise<void> {
		const serial = this.serialFromTarget(targetId);
		const resolution = await this.ensureResolution(serial);

		switch (step.kind) {
			case "touch":
			case "pointer": {
				const pt = normalizedToPixel({ x: step.x ?? 500, y: step.y ?? 500 }, resolution);
				if (step.action === "tap" || step.action === "click") {
					await this.requireAdb(serial, ["shell", "input", "tap", String(pt.x), String(pt.y)]);
				} else if (step.action === "double_click") {
					await this.requireAdb(serial, ["shell", "input", "tap", String(pt.x), String(pt.y)]);
					await Bun.sleep(60);
					await this.requireAdb(serial, ["shell", "input", "tap", String(pt.x), String(pt.y)]);
				} else if (step.action === "long_press") {
					const hold = step.durationMs ?? 650;
					await this.requireAdb(serial, [
						"shell",
						"input",
						"swipe",
						String(pt.x),
						String(pt.y),
						String(pt.x),
						String(pt.y),
						String(hold),
					]);
				} else if (step.action === "swipe" || step.action === "drag") {
					const end = normalizedToPixel(
						{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
						resolution,
					);
					await this.requireAdb(serial, [
						"shell",
						"input",
						"swipe",
						String(pt.x),
						String(pt.y),
						String(end.x),
						String(end.y),
						String(step.durationMs ?? 280),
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
				} else if (step.action === "launch_app" && step.target !== undefined) {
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
			case "gamepad":
			case "wait_ui":
			case "assert_text":
				return;
		}
	}

	private serialFromTarget(targetId: string): string {
		return targetId.startsWith("android:") ? targetId.slice("android:".length) : targetId;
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

	private async dumpUiXml(serial: string): Promise<string | undefined> {
		const tty = await this.adb(serial, ["exec-out", "uiautomator", "dump", "/dev/tty"], 6_000);
		const text = decodeUtf8(tty.stdout);
		const xmlStart = text.indexOf("<hierarchy");
		if (xmlStart !== -1) {
			const xmlEnd = text.lastIndexOf("</hierarchy>");
			return xmlEnd !== -1
				? text.slice(xmlStart, xmlEnd + "</hierarchy>".length)
				: text.slice(xmlStart);
		}
		return undefined;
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
		return this.runner.run([this.adbBin, "-s", serial, ...args], { timeoutMs });
	}

	private async requireAdb(serial: string, args: readonly string[]): Promise<void> {
		const res = await this.adb(serial, args);
		if (res.exitCode !== 0) {
			throw new Error(`adb_command_failed (${args.join(" ")}): ${res.stderr.trim()}`);
		}
	}
}
