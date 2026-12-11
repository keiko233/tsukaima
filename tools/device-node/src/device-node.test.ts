import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	parseSkillDocument,
	validateSkillFields,
} from "../../../plugins/skills/src/frontmatter.ts";
import {
	AndroidAdbDriver,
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
			bounds: { height: 150, width: 200, x: 750, y: 800 },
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
		expect(nodes[2]).toEqual(
			expect.objectContaining({
				focused: true,
				ref: "#3",
				role: "textbox",
				value: "Search Stage",
			}),
		);
	});

	test("discovers ADB targets, captures frames + UI tree, and dispatches normalized touch & CJK text", async () => {
		const calls: string[][] = [];
		const pngBytes = new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));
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
				if (joined.includes("exec-out screencap -p")) {
					return { exitCode: 0, stderr: "", stdout: pngBytes };
				}
				if (joined.includes("uiautomator dump /dev/tty")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(`UI hierchary dumped to: /dev/tty\n${SAMPLE_UIAUTOMATOR_XML}`),
					};
				}
				if (joined.includes("ADB_INPUT_B64")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(
							"Broadcasting: Intent { act=ADB_INPUT_B64 } Broadcast completed: result=-1",
						),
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

		await driver.executePrimitive("android:emulator-5554", {
			action: "tap",
			kind: "touch",
			x: 850,
			y: 875,
		});
		await driver.executePrimitive("android:emulator-5554", {
			action: "type_text",
			kind: "keyboard",
			text: "剿灭作战",
		});

		expect(calls).toContainEqual([
			"adb",
			"-s",
			"emulator-5554",
			"shell",
			"input",
			"tap",
			"1632",
			"945",
		]);
		expect(
			calls.some(
				(cmd) =>
					cmd.includes("ADB_INPUT_B64") && cmd.includes(Buffer.from("剿灭作战").toString("base64")),
			),
		).toBe(true);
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
