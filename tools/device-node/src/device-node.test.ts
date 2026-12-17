import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
	parseSkillDocument,
	validateSkillFields,
} from "../../../plugins/skills/src/frontmatter.ts";
import { buildAndroidMotionDragShellScript } from "./drivers/android-fast-bridge.ts";
import {
	AdbCliController,
	AndroidAdbDriver,
	executeMicroMacro,
	LinuxDesktopDriver,
	TINY_PNG_BASE64,
	parseAndroidUiautomatorXml,
	parseVlaActionResponse,
	resolveDeviceGatewayUrl,
	type CommandRunner,
} from "./index.ts";

const SAMPLE_UIAUTOMATOR_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="1">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.hypergryph.arknights" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[0,0][1920,1080]">
    <node index="1" text="开始行动 &amp; 部署" resource-id="com.hypergryph.arknights:id/btn_start" class="android.widget.Button" package="com.hypergryph.arknights" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[1440,864][1824,1026]" />
    <node index="2" text="PRTS 代理指挥" resource-id="com.hypergryph.arknights:id/chk_auto" class="android.widget.CheckBox" package="com.hypergryph.arknights" content-desc="" checkable="true" checked="true" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" visible-to-user="true" bounds="[1440,756][1824,840]" />
    <node index="3" text="" resource-id="com.hypergryph.arknights:id/hidden_overlay" class="android.view.View" package="com.hypergryph.arknights" content-desc="Hidden" clickable="true" enabled="true" visible-to-user="false" bounds="[0,0][100,100]" />
    <node index="4" text="Search Stage" resource-id="com.hypergryph.arknights:id/search_input" class="android.widget.EditText" package="com.hypergryph.arknights" content-desc="" clickable="true" enabled="true" focused="true" visible-to-user="true" bounds="[192,108][768,180]" />
  </node>
</hierarchy>`;

function utf8(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

describe("Android uiautomator XML parser & ADB driver", () => {
	test("prunes invisible containers and normalizes pixel bounds into [0, 1000] #ref nodes", () => {
		const nodes = parseAndroidUiautomatorXml(SAMPLE_UIAUTOMATOR_XML, {
			height: 1080,
			width: 1920,
		});
		expect(nodes).toHaveLength(3);
		expect(nodes[0]).toEqual({
			actions: ["click", "focus"],
			bounds: { height: 150, width: 200, x: 750, y: 800 },
			depth: 1,
			enabled: true,
			interactive: true,
			label: "开始行动 & 部署",
			packageName: "com.hypergryph.arknights",
			ref: "#1",
			resourceId: "com.hypergryph.arknights:id/btn_start",
			role: "button",
		});
		expect(nodes[1]?.ref).toBe("#2");
		expect(nodes[1]?.role).toBe("checkbox");
		expect(nodes[1]?.checkable).toBe(true);
		expect(nodes[1]?.checked).toBe(true);
		expect(nodes[2]).toEqual(
			expect.objectContaining({
				actions: ["click", "focus", "set_text", "clear_text"],
				editable: true,
				focused: true,
				ref: "#3",
				role: "textbox",
				value: "Search Stage",
			}),
		);
	});

	test("discovers ADB targets, supports RawWithGzip fastCapture + uiautomator circuit-breaker, 2-finger pinch, and native a11y set_text", async () => {
		const calls: string[][] = [];
		const pngBytes = new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));

		// Build a 2x2 RGBA_8888 RawWithGzip framebuffer payload
		const rawFb = new Uint8Array(16 + 2 * 2 * 4);
		const fbView = new DataView(rawFb.buffer);
		fbView.setUint32(0, 2, true);
		fbView.setUint32(4, 2, true);
		fbView.setUint32(8, 1, true); // RGBA_8888
		fbView.setUint32(12, 0, true);
		rawFb.fill(180, 16);
		const rawFbGz = new Uint8Array(Bun.gzipSync(rawFb));

		let simulateUiTreeHang = false;
		const runner: CommandRunner = {
			async run(cmd) {
				calls.push([...cmd]);
				const joined = cmd.join(" ");
				if (joined.includes("devices -l")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(
							"List of devices attached\nemulator-5554          device product:sdk_gphone64 model:Pixel_Tablet transport_id:2\n",
						),
					};
				}
				if (joined.includes("shell wm size")) {
					return { exitCode: 0, stderr: "", stdout: utf8("Physical size: 1920x1080\n") };
				}
				if (joined.includes("dumpsys activity activities")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(
							"  topResumedActivity=ActivityRecord{12a u0 com.hypergryph.arknights/.MainActivity t44}\n",
						),
					};
				}
				if (joined.includes("screencap | gzip -1")) {
					return { exitCode: 0, stderr: "", stdout: rawFbGz };
				}
				if (joined.includes("exec-out screencap -p")) {
					return { exitCode: 0, stderr: "", stdout: pngBytes };
				}
				if (joined.includes("uiautomator dump")) {
					if (simulateUiTreeHang) {
						return { exitCode: 124, stderr: "timed out", stdout: new Uint8Array() };
					}
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(`UI hierchary dumped to: /dev/tty\n${SAMPLE_UIAUTOMATOR_XML}`),
					};
				}
				if (joined.includes("ADB_CLEAR_TEXT") || joined.includes("ADB_INPUT_B64")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("Broadcasting: Intent {} Broadcast completed: result=-1"),
					};
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};

		const driver = new AndroidAdbDriver({ runner });
		const targets = await driver.listTargets();
		expect(targets).toHaveLength(1);
		expect(targets[0]).toEqual(
			expect.objectContaining({
				activeApp: {
					packageName: "com.hypergryph.arknights",
					title: "com.hypergryph.arknights/.MainActivity",
				},
				capabilities: expect.arrayContaining(["a11y", "ui.tree", "frame.capture"]),
				label: "Android Pixel Tablet (emulator-5554)",
				platform: "android",
				resolution: { height: 1080, width: 1920 },
				targetId: "android:emulator-5554",
			}),
		);

		const obs = await driver.observe({
			includeFrame: true,
			includeUiTree: true,
			maxUiNodes: 50,
			somGrid: true,
			targetId: "android:emulator-5554",
		});
		expect(obs.frame?.base64Data).toBe(TINY_PNG_BASE64);
		expect(obs.uiNodes).toHaveLength(3);

		// FastCapture switches to RawWithGzip and trips circuit-breaker on uiautomator hang
		simulateUiTreeHang = true;
		const fastObs1 = await driver.observe({
			fastCapture: true,
			includeFrame: true,
			includeUiTree: true,
			maxUiNodes: 50,
			somGrid: false,
			targetId: "android:emulator-5554",
		});
		expect(fastObs1.captureBackend).toBe("adb-raw-gzip");
		expect(fastObs1.uiTreeSkippedReason).toContain("Skipped blocking uiautomator dump");

		const callCountBeforeFast2 = calls.length;
		const fastObs2 = await driver.observe({
			fastCapture: true,
			includeFrame: true,
			includeUiTree: true,
			maxUiNodes: 50,
			somGrid: false,
			targetId: "android:emulator-5554",
		});
		expect(fastObs2.uiTreeSkippedReason).toContain("Skipped blocking uiautomator dump");
		// Second fastCapture skipped uiautomator entirely without invoking adb uiautomator dump!
		expect(
			calls.slice(callCountBeforeFast2).some((c) => c.join(" ").includes("uiautomator dump")),
		).toBe(false);
		simulateUiTreeHang = false;

		await driver.executePrimitive("android:emulator-5554", {
			action: "tap",
			kind: "touch",
			x: 500,
			y: 500,
		});
		expect(calls).toContainEqual([
			"adb",
			"-s",
			"emulator-5554",
			"shell",
			"input",
			"touchscreen",
			"tap",
			"1",
			"1",
		]);
		await driver.executePrimitive("android:emulator-5554", {
			action: "pinch",
			durationMs: 240,
			kind: "touch",
			scale: 0.5,
			x: 500,
			y: 500,
		});
		expect(calls.some((cmd) => cmd.join(" ").includes("input touchscreen swipe"))).toBe(true);

		// Native Android accessibility set_text clears previous value and injects CJK text
		const macroRes = await executeMicroMacro({
			driver,
			request: {
				observeAfter: false,
				settleMs: 0,
				steps: [
					{
						action: "set_text",
						kind: "a11y",
						selector: { resourceId: "search_input" },
						text: "剿灭作战",
					},
				],
				targetId: "android:emulator-5554",
				yieldOnHumanInput: false,
			},
		});
		expect(macroRes.ok).toBe(true);
		expect(calls.some((cmd) => cmd.includes("ADB_CLEAR_TEXT"))).toBe(true);
		expect(
			calls.some(
				(cmd) =>
					cmd.includes("ADB_INPUT_B64") && cmd.includes(Buffer.from("剿灭作战").toString("base64")),
			),
		).toBe(true);
	});

	test("buildAndroidMotionDragShellScript emits DOWN -> holdStart -> interpolated MOVE -> holdEnd -> UP with fallback and never CANCEL", async () => {
		const enc = new TextEncoder();
		const script = buildAndroidMotionDragShellScript({
			durationMs: 360,
			endX: 960,
			endY: 540,
			startX: 200,
			startY: 900,
		});
		const lines = script.split("\n").map((line) => line.trim());
		expect(lines[0]).toBe("if input touchscreen motionevent DOWN 200 900 2>/dev/null; then");
		expect(lines[1]).toBe("sleep 0.140");
		const moveLines = lines.filter((line) =>
			line.startsWith("input touchscreen motionevent MOVE "),
		);
		expect(moveLines.length).toBeGreaterThanOrEqual(6);
		expect(moveLines.length).toBeLessThanOrEqual(10);
		expect(moveLines[moveLines.length - 1]).toBe("input touchscreen motionevent MOVE 960 540");
		const upIdx = lines.indexOf("input touchscreen motionevent UP 960 540");
		expect(upIdx).toBeGreaterThan(2);
		expect(lines[upIdx - 1]).toBe("sleep 0.140");
		expect(script).not.toContain("CANCEL");
		expect(script).toContain(
			"input touchscreen draganddrop 200 900 960 540 640 2>/dev/null || input touchscreen swipe 200 900 960 540 640",
		);

		// AndroidAdbDriver wires drag -> motionevent script, while swipe stays fast on input touchscreen swipe
		const calls: string[][] = [];
		const runner: CommandRunner = {
			async run(cmd) {
				calls.push([...cmd]);
				if (cmd.join(" ").includes("wm size")) {
					return { exitCode: 0, stderr: "", stdout: enc.encode("Physical size: 1920x1080\n") };
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};
		const driver = new AndroidAdbDriver({ runner });
		await driver.executePrimitive("android:waydroid-1", {
			action: "drag",
			durationMs: 400,
			kind: "pointer",
			toX: 500,
			toY: 500,
			x: 100,
			y: 800,
		});
		const dragCmd = calls.find((cmd) => cmd.includes("sh") && cmd.includes("-c"));
		expect(dragCmd).toBeDefined();
		expect(dragCmd?.at(-1)).toContain("input touchscreen motionevent DOWN");
		expect(dragCmd?.at(-1)).toContain("input touchscreen motionevent UP");
		expect(dragCmd?.at(-1)).not.toContain("CANCEL");

		await driver.executePrimitive("android:waydroid-1", {
			action: "swipe",
			durationMs: 220,
			kind: "touch",
			toX: 800,
			toY: 500,
			x: 200,
			y: 500,
		});
		expect(
			calls.some((cmd) => cmd.includes("swipe") && !cmd.includes("sh") && cmd.at(-1) === "220"),
		).toBe(true);
	});

	test("threads gesture hold timing onto drag and swipe scripts while keeping plain swipe fast", async () => {
		const enc = new TextEncoder();
		const calls: string[][] = [];
		const runner: CommandRunner = {
			async run(cmd) {
				calls.push([...cmd]);
				if (cmd.join(" ").includes("wm size")) {
					return { exitCode: 0, stderr: "", stdout: enc.encode("Physical size: 1920x1080\n") };
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};
		const driver = new AndroidAdbDriver({ runner });

		await driver.executePrimitive("android:waydroid-1", {
			action: "drag",
			durationMs: 400,
			holdEndMs: 250,
			holdStartMs: 500,
			kind: "pointer",
			toX: 500,
			toY: 500,
			x: 100,
			y: 800,
		});
		const dragScript = calls
			.filter((cmd) => cmd.includes("sh") && cmd.includes("-c"))
			.at(-1)
			?.at(-1);
		expect(dragScript).toContain("input touchscreen motionevent DOWN");
		expect(dragScript).toContain("sleep 0.500");
		expect(dragScript).toContain("sleep 0.250");

		calls.length = 0;
		await driver.executePrimitive("android:waydroid-1", {
			action: "swipe",
			durationMs: 220,
			holdStartMs: 300,
			kind: "touch",
			toX: 800,
			toY: 500,
			x: 200,
			y: 500,
		});
		const swipeScript = calls
			.filter((cmd) => cmd.includes("sh") && cmd.includes("-c"))
			.at(-1)
			?.at(-1);
		expect(swipeScript).toContain("input touchscreen motionevent DOWN");
		expect(swipeScript).toContain("sleep 0.300");
		expect(
			calls.some((cmd) => cmd.includes("swipe") && !cmd.includes("sh") && cmd.at(-1) === "220"),
		).toBe(false);
	});
});

describe("Linux desktop driver, VLA JSON parser, and starter skills", () => {
	test("parses AT-SPI2 nodes, detects physical mouse drift for Human-First Yield, and releases held keys", async () => {
		const calls: string[][] = [];
		let pointerX = 960;
		let pointerY = 540;
		const runner: CommandRunner = {
			async run(cmd) {
				calls.push([...cmd]);
				const joined = cmd.join(" ");
				if (cmd[0] === "xdpyinfo") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("  dimensions:    2560x1440 pixels (677x381 millimeters)\n"),
					};
				}
				if (joined === "xdotool getactivewindow") {
					return { exitCode: 0, stderr: "", stdout: utf8("41943045\n") };
				}
				if (joined.startsWith("xdotool getwindowname")) {
					return { exitCode: 0, stderr: "", stdout: utf8("Blender 4.3 - Scene.blend\n") };
				}
				if (joined.startsWith("xdotool mousemove")) {
					pointerX = Number(cmd[2]);
					pointerY = Number(cmd[3]);
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				}
				if (joined === "xdotool getmouselocation --shell") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(`X=${pointerX}\nY=${pointerY}\nSCREEN=0\n`),
					};
				}
				if (cmd[0] === "python3") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(
							JSON.stringify([
								{
									h: 144,
									interactive: true,
									label: "Render Image",
									role: "push_button",
									w: 256,
									x: 1280,
									y: 720,
								},
							]),
						),
					};
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};

		const driver = new LinuxDesktopDriver({
			display: ":0",
			runner,
			sessionType: "x11",
		});
		const obs = await driver.observe({
			includeFrame: false,
			includeUiTree: true,
			maxUiNodes: 20,
			somGrid: false,
			targetId: "linux:x11-0",
		});
		expect(obs.activeApp?.title).toBe("Blender 4.3 - Scene.blend");
		expect(obs.uiNodes?.[0]).toEqual(
			expect.objectContaining({
				bounds: { height: 100, width: 100, x: 500, y: 500 },
				label: "Render Image",
				ref: "#1",
				role: "push_button",
			}),
		);

		await driver.executePrimitive("linux:x11-0", {
			action: "click",
			kind: "pointer",
			x: 500,
			y: 500,
		});
		expect(await driver.detectHumanActivity("linux:x11-0")).toBeUndefined();

		// Simulate the human moving the physical mouse by +140px.
		pointerX += 140;
		expect(await driver.detectHumanActivity("linux:x11-0")).toContain("physical_pointer_drift");

		// Hold 'w' for 3D locomotion, then verify emergency releaseAllInputs sends keyup.
		await driver.executePrimitive("linux:x11-0", {
			action: "down",
			key: "w",
			kind: "keyboard",
		});
		await driver.releaseAllInputs();
		expect(calls).toContainEqual(["xdotool", "keyup", "w"]);
	});

	test("extracts structured VLA steps even when wrapped in markdown fences", () => {
		const parsed = parseVlaActionResponse(
			'```json\n{"done":false,"summary":"strafe forward","steps":[{"kind":"keyboard","action":"press","key":"w","holdMs":120},{"kind":"gamepad","leftStick":{"x":0.2,"y":0.9},"buttons":["A"]}]}\n```',
		);
		expect(parsed.done).toBe(false);
		expect(parsed.summary).toBe("strafe forward");
		expect(parsed.steps).toHaveLength(2);
	});

	test("validates all bundled device-control starter SKILL.md playbooks against skills frontmatter rules", async () => {
		const root = resolve(import.meta.dirname, "../../../docs/examples/skills");
		for (const dirName of ["desktop-operator", "android-operator", "game-operator"]) {
			const content = await readFile(resolve(root, dirName, "SKILL.md"), "utf8");
			const parsed = parseSkillDocument(content);
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) continue;
			const validated = validateSkillFields(parsed.document.frontmatter, dirName);
			expect(validated.diagnostics).toEqual([]);
			expect(validated.fields?.name).toBe(dirName);
			expect(validated.fields?.allowedTools).toContain("device_observe");
			expect(validated.fields?.allowedTools).toContain("mem_patch");
		}
	});
});

describe("device-node unified host ingress URL resolution", () => {
	test("defaults to main Tsukaima server port /ws/plugins/device-control/node and converts http(s) --server URLs", () => {
		expect(resolveDeviceGatewayUrl({})).toBe("ws://127.0.0.1:7420/ws/plugins/device-control/node");
		expect(resolveDeviceGatewayUrl({ server: "https://tsukaima.example.com/" })).toBe(
			"wss://tsukaima.example.com/ws/plugins/device-control/node",
		);
		expect(resolveDeviceGatewayUrl({ server: "http://10.0.0.5:8080" })).toBe(
			"ws://10.0.0.5:8080/ws/plugins/device-control/node",
		);
		expect(
			resolveDeviceGatewayUrl({
				gateway: "wss://custom.example.com/ws/plugins/device-control/node",
				server: "http://ignored:7420",
			}),
		).toBe("wss://custom.example.com/ws/plugins/device-control/node");
	});
});

describe("AdbCliController persistent key home, wireless pairing, connect, and mDNS discovery", () => {
	test("creates .android key home, injects HOME & ADB_VENDOR_KEYS, parses mDNS & device states, and catches exit-0 connect failures", async () => {
		const adbHome = await mkdtemp(resolve(tmpdir(), "tsukaima-adb-home-"));
		const recordedEnvs: (Readonly<Record<string, string | undefined>> | undefined)[] = [];
		const recordedCmds: string[][] = [];

		try {
			const runner: CommandRunner = {
				async run(cmd, options) {
					recordedCmds.push([...cmd]);
					recordedEnvs.push(options?.env);
					const joined = cmd.join(" ");
					if (joined === "adb version") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\n"),
						};
					}
					if (joined === "adb devices -l") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8(
								[
									"List of devices attached",
									"* daemon not running; starting now at tcp:5037",
									"192.168.1.50:41567     device product:husky model:Pixel_8_Pro transport_id:4",
									"192.168.1.60:5555      unauthorized transport_id:5",
									"127.0.0.1:16384        offline",
								].join("\n"),
							),
						};
					}
					if (joined === "adb mdns check") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("mdns daemon version [Openscreen discovery 0.0.0]\n"),
						};
					}
					if (joined === "adb mdns services") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8(
								[
									"List of discovered mdns services",
									"adb-pixel8-pair\t_adb-tls-pairing._tcp.\t192.168.1.50:37123",
									"adb-pixel8-conn\t_adb-tls-connect._tcp.\t192.168.1.50:41567",
								].join("\n"),
							),
						};
					}
					if (joined === "adb pair 192.168.1.50:37123 482910") {
						await writeFile(resolve(adbHome, ".android", "adbkey"), "mock-rsa-key");
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("Successfully paired to 192.168.1.50:37123 [guid=adb-pixel8]\n"),
						};
					}
					if (joined === "adb connect 192.168.1.50:41567") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("connected to 192.168.1.50:41567\n"),
						};
					}
					if (joined === "adb connect 192.168.1.99:41567") {
						// Real adb often exits 0 even when printing "failed to connect to ..."
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("failed to connect to '192.168.1.99:41567': Connection refused\n"),
						};
					}
					if (joined === "adb disconnect 192.168.1.50:41567") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("disconnected 192.168.1.50:41567\n"),
						};
					}
					return { exitCode: 1, stderr: `unexpected: ${joined}`, stdout: new Uint8Array() };
				},
			};

			const cli = new AdbCliController({ adbHomeDir: adbHome, runner });
			const initialProbe = await cli.probe();
			expect(initialProbe.available).toBe(true);
			expect(initialProbe.adbVersion).toBe("1.0.41 (35.0.2-12147458)");
			expect(initialProbe.keyPersisted).toBe(false);
			expect(initialProbe.mdnsAvailable).toBe(true);
			expect(initialProbe.mdnsServices).toEqual([
				{
					endpoint: "192.168.1.50:37123",
					kind: "pairing",
					serviceName: "adb-pixel8-pair",
					serviceType: "_adb-tls-pairing._tcp.",
				},
				{
					endpoint: "192.168.1.50:41567",
					kind: "connect",
					serviceName: "adb-pixel8-conn",
					serviceType: "_adb-tls-connect._tcp.",
				},
			]);
			expect(initialProbe.devices).toEqual([
				{
					model: "Pixel 8 Pro",
					product: "husky",
					serial: "192.168.1.50:41567",
					state: "device",
					transportId: "4",
				},
				{ serial: "192.168.1.60:5555", state: "unauthorized", transportId: "5" },
				{ serial: "127.0.0.1:16384", state: "offline" },
			]);

			expect(recordedEnvs[0]).toEqual({
				ADB_VENDOR_KEYS: resolve(adbHome, ".android"),
				ANDROID_SDK_HOME: resolve(adbHome),
				HOME: resolve(adbHome),
			});

			const pairRes = await cli.pair("192.168.1.50:37123", "482910");
			expect(pairRes.paired).toBe(true);
			expect(cli.isKeyPersisted()).toBe(true);

			const connOk = await cli.connect("192.168.1.50:41567");
			expect(connOk.connected).toBe(true);

			const connFail = await cli.connect("192.168.1.99:41567");
			expect(connFail.connected).toBe(false);
			expect(connFail.message).toContain("Connection refused");

			const disc = await cli.disconnect("192.168.1.50:41567");
			expect(disc.disconnected).toBe(true);
		} finally {
			await rm(adbHome, { force: true, recursive: true });
		}
	});
});
