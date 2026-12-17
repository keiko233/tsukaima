import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AdbConnectResult, AdbHostStatus, AdbPairResult } from "@tsukaima/contracts";
import { TINY_PNG_BASE64, type CommandRunner } from "@tsukaima/device-node";
import {
	createPluginContext,
	LocalRpcBridge,
	LocalStorageBridge,
	type AuditEntry,
	type PluginMediaRecord,
} from "@tsukaima/sdk";
import {
	createDeviceControlPlugin,
	DEVICE_ACT_TOOL,
	DEVICE_CONTROL_PATHS_BINDING,
	DEVICE_LIST_TOOL,
	DEVICE_OBSERVE_TOOL,
	DEVICE_WATCH_TOOL,
	deviceControlManifest,
	HOST_ADB_NODE_ID,
} from "./index.ts";

const SAMPLE_UIAUTOMATOR_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.hypergryph.arknights" content-desc="" clickable="false" enabled="true" visible-to-user="true" bounds="[0,0][1920,1080]">
    <node index="1" text="开始行动" resource-id="com.hypergryph.arknights:id/btn_start" class="android.widget.Button" package="com.hypergryph.arknights" content-desc="" clickable="true" enabled="true" visible-to-user="true" bounds="[1440,864][1824,1026]" />
  </node>
</hierarchy>`;

function utf8(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe("built-in Host ADB wireless pairing, mDNS discovery, key persistence, and auto-reconnect", () => {
	test("pairs & connects Android 11+ wireless device, persists keys in dataDir, executes observe/act/watch without external device-node, and heals offline drops across restarts", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "tsukaima-host-adb-"));
		tempDirs.push(dataDir);
		const adbHomeDir = join(dataDir, "device-control", "adb");
		const pngBytes = new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));

		let paired = false;
		let deviceState: "disconnected" | "device" | "offline" = "disconnected";
		let uiXml = SAMPLE_UIAUTOMATOR_XML;
		const tapCalls: string[] = [];
		const pathScripts: string[] = [];
		const connectAttempts: string[] = [];
		const seenEnvs: (Readonly<Record<string, string | undefined>> | undefined)[] = [];

		const runner: CommandRunner = {
			async run(cmd, options) {
				seenEnvs.push(options?.env);
				const joined = cmd.join(" ");
				if (joined === "adb version") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\n"),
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
								"adb-pixel9-pair\t_adb-tls-pairing._tcp.\t192.168.1.88:38123",
								"adb-pixel9-conn\t_adb-tls-connect._tcp.\t192.168.1.88:42555",
							].join("\n"),
						),
					};
				}
				if (joined === "adb devices -l") {
					const rows = ["List of devices attached"];
					if (deviceState === "device") {
						rows.push(
							"192.168.1.88:42555     device product:komodo model:Pixel_9_Pro transport_id:9",
						);
					} else if (deviceState === "offline") {
						rows.push("192.168.1.88:42555     offline");
					}
					return { exitCode: 0, stderr: "", stdout: utf8(`${rows.join("\n")}\n`) };
				}
				if (joined === "adb pair 192.168.1.88:38123 739104") {
					paired = true;
					await writeFile(resolve(adbHomeDir, ".android", "adbkey"), "persisted-adb-rsa");
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("Successfully paired to 192.168.1.88:38123 [guid=adb-pixel9]\n"),
					};
				}
				if (joined === "adb connect 192.168.1.88:42555") {
					connectAttempts.push(joined);
					if (!paired) {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("failed to connect to 192.168.1.88:42555: Connection refused\n"),
						};
					}
					deviceState = "device";
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("connected to 192.168.1.88:42555\n"),
					};
				}
				if (joined === "adb disconnect 192.168.1.88:42555") {
					deviceState = "disconnected";
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8("disconnected 192.168.1.88:42555\n"),
					};
				}
				if (joined === "adb -s 192.168.1.88:42555 shell wm size") {
					return { exitCode: 0, stderr: "", stdout: utf8("Physical size: 1920x1080\n") };
				}
				if (joined === "adb -s 192.168.1.88:42555 shell dumpsys activity activities") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(
							"  topResumedActivity=ActivityRecord{1a u0 com.hypergryph.arknights/.MainActivity t8}\n",
						),
					};
				}
				if (joined === "adb -s 192.168.1.88:42555 exec-out screencap -p") {
					return { exitCode: 0, stderr: "", stdout: pngBytes };
				}
				if (joined === "adb -s 192.168.1.88:42555 exec-out uiautomator dump /dev/tty") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: utf8(`UI hierchary dumped to: /dev/tty\n${uiXml}`),
					};
				}
				if (joined.startsWith("adb -s 192.168.1.88:42555 shell input touchscreen tap ")) {
					tapCalls.push(joined);
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				}
				if (joined.includes("input touchscreen motionevent DOWN")) {
					pathScripts.push(joined);
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				}
				return { exitCode: 1, stderr: `unexpected: ${joined}`, stdout: new Uint8Array() };
			},
		};

		const sharedStorage = new LocalStorageBridge();
		const audits: AuditEntry[] = [];
		const storedMedia: PluginMediaRecord[] = [];
		const dependencies = new Map<string, unknown>([[DEVICE_CONTROL_PATHS_BINDING, { adbHomeDir }]]);

		const makeHostContext = () => {
			const rpc = new LocalRpcBridge();
			const context = createPluginContext({
				audit: {
					async record(entry) {
						audits.push(entry);
					},
				},
				dependencies: {
					get<T = unknown>(key: string) {
						return dependencies.get(key) as T | undefined;
					},
				},
				manifest: deviceControlManifest,
				media: {
					async findById(id) {
						return storedMedia.find((item) => item.id === id);
					},
					async findBySha(sha) {
						return storedMedia.find((item) => item.sha256 === sha);
					},
					async readBytes() {
						return pngBytes;
					},
					async stageToTempFile() {
						throw new Error("not implemented");
					},
					async store(input) {
						const rec: PluginMediaRecord = {
							createdAt: new Date().toISOString(),
							durationMs: null,
							expiresAt: null,
							height: input.height ?? 1080,
							id: `media-${storedMedia.length + 1}`,
							kind: input.kind,
							mimeType: input.mimeType ?? "image/png",
							sha256: "deadbeef",
							sizeBytes: input.bytes.byteLength,
							source: input.source ?? "generated",
							width: input.width ?? 1920,
						};
						storedMedia.push(rec);
						return rec;
					},
				},
				pluginId: "device-control",
				rpc,
				settings: {
					async get() {
						return { enabled: true, hostAdbEnabled: true, hostAdbPollIntervalMs: 60_000 };
					},
					onChange() {
						return () => {};
					},
				},
				storage: sharedStorage,
			});
			return { context, rpc };
		};

		const firstPlugin = createDeviceControlPlugin({ runner });
		const firstHost = makeHostContext();
		await firstPlugin.setup?.(firstHost.context);

		try {
			// 1. Probe initial status & mDNS discovery before pairing
			const initialStatus = (await firstHost.rpc.invoke("adb.status", {})) as AdbHostStatus;
			expect(initialStatus.available).toBe(true);
			expect(initialStatus.mdnsServices).toHaveLength(2);
			expect(initialStatus.keyDir).toBe(resolve(adbHomeDir, ".android"));
			expect(initialStatus.keyPersisted).toBe(false);
			expect(seenEnvs[0]).toEqual({
				ADB_VENDOR_KEYS: resolve(adbHomeDir, ".android"),
				ANDROID_SDK_HOME: resolve(adbHomeDir),
				HOME: resolve(adbHomeDir),
			});

			// 2. Reject shell injection in adb.pair
			await expect(
				firstHost.rpc.invoke("adb.pair", {
					endpoint: "192.168.1.88:38123;whoami",
					pairingCode: "739104",
				}),
			).rejects.toThrow();

			// 3. Pair + auto-connect in one RPC call
			const pairOut = (await firstHost.rpc.invoke("adb.pair", {
				connectEndpoint: "192.168.1.88:42555",
				endpoint: "192.168.1.88:38123",
				label: "Living Room Pixel 9",
				pairingCode: "739104",
				remember: true,
			})) as AdbPairResult;
			expect(pairOut.paired).toBe(true);
			expect(pairOut.connected).toBe(true);
			expect(pairOut.status.keyPersisted).toBe(true);
			expect(pairOut.status.savedEndpoints).toHaveLength(1);
			expect(pairOut.status.savedEndpoints[0]?.label).toBe("Living Room Pixel 9");

			// Verify pairing code is NEVER leaked in audit records
			expect(JSON.stringify(audits)).not.toContain("739104");
			expect(audits.map((a) => a.action)).toEqual([
				"device-control.adb.pair",
				"device-control.adb.connect",
			]);

			// 4. Built-in host-adb node is now mounted directly in DeviceGatewayService!
			const tools = firstHost.context.tools.list();
			const listTool = tools.find((t) => t.name === DEVICE_LIST_TOOL)!;
			const listRes = JSON.parse(
				(await listTool.execute({}, { chatKind: "webui" })).content[0]?.text ?? "{}",
			);
			expect(listRes.targets).toHaveLength(1);
			expect(listRes.targets[0]).toEqual(
				expect.objectContaining({
					label: "Living Room Pixel 9 (192.168.1.88:42555)",
					nodeId: HOST_ADB_NODE_ID,
					platform: "android",
					targetId: "android:192.168.1.88:42555",
				}),
			);

			// 5. Execute device_observe -> MediaStore ingestion + #1 accessibility ref
			const observeTool = tools.find((t) => t.name === DEVICE_OBSERVE_TOOL)!;
			const obsRes = await observeTool.execute({}, { chatKind: "webui" });
			const obsText = obsRes.content[0]?.text ?? "";
			expect(storedMedia).toHaveLength(1);
			expect(obsText).toContain("media-1");
			expect(obsText).toContain("开始行动");
			expect(obsText).toContain("#1");

			// 6. Execute device_act (#1 ref tap -> normalized center 850, 875 -> pixel 1632, 945)
			const actTool = tools.find((t) => t.name === DEVICE_ACT_TOOL)!;
			const actRes = JSON.parse(
				(
					await actTool.execute(
						{
							captureAfter: false,
							steps: [{ action: "tap", kind: "touch", targetRef: "#1" }],
						},
						{ chatKind: "webui", isAdmin: true, senderPlatformId: "admin-1" },
					)
				).content[0]?.text ?? "{}",
			);
			expect(actRes.ok).toBe(true);
			expect(tapCalls).toEqual(["adb -s 192.168.1.88:42555 shell input touchscreen tap 1632 945"]);

			// 6b. Continuous path gesture maps waypoints to pixels and runs one motionevent script
			const pathRes = JSON.parse(
				(
					await actTool.execute(
						{
							settleMs: 0,
							steps: [
								{
									action: "path",
									durationMs: 120,
									kind: "touch",
									waypoints: [
										{ holdMs: 60, x: 125, y: 812.5 },
										{ holdMs: 90, x: 375, y: 437.5 },
										{ x: 500, y: 500 },
									],
								},
							],
						},
						{ chatKind: "webui", isAdmin: true, senderPlatformId: "admin-1" },
					)
				).content[0]?.text ?? "{}",
			);
			expect(pathRes.ok).toBe(true);
			expect(pathScripts).toHaveLength(1);
			expect(pathScripts[0]).toContain("input touchscreen motionevent DOWN 240 878");
			expect(pathScripts[0]).toContain("sleep 0.060");
			expect(pathScripts[0]).toContain("sleep 0.090");
			expect(pathScripts[0]).toContain("input touchscreen motionevent UP 960 540");
			expect(pathScripts[0]).not.toContain("CANCEL");

			// 7. Zero-token EdgeWatcher works directly on host-adb and injects into turnContext!
			const watchTool = tools.find((t) => t.name === DEVICE_WATCH_TOOL)!;
			await watchTool.execute(
				{
					action: "add",
					condition: { kind: "text_match", pattern: "行动结束" },
					intervalMs: 200,
					name: "Battle Finished",
					once: true,
				},
				{ chatKind: "webui", isAdmin: true, senderPlatformId: "admin-1" },
			);
			uiXml = SAMPLE_UIAUTOMATOR_XML.replace("开始行动", "行动结束");
			await Bun.sleep(280);
			const turnCtx = (await firstHost.rpc.invoke("turnContext", {})) as {
				text: string | null;
			};
			expect(turnCtx.text).toContain("event[watcher.triggered] on android:192.168.1.88:42555");
		} finally {
			await firstPlugin.teardown?.(firstHost.context);
		}

		// 8. Simulate Wi-Fi drop ("offline") + server restart: saved endpoint auto-reconnects on boot!
		deviceState = "offline";
		const prevConnectCount = connectAttempts.length;
		const secondPlugin = createDeviceControlPlugin({ runner });
		const secondHost = makeHostContext();
		await secondPlugin.setup?.(secondHost.context);
		try {
			expect(connectAttempts.length).toBeGreaterThan(prevConnectCount);
			expect(String(deviceState)).toBe("device");
			const snapAfterRestart = (await secondHost.rpc.invoke("snapshot", {})) as {
				nodes: { builtin?: boolean; nodeId: string; targets: { targetId: string }[] }[];
			};
			expect(snapAfterRestart.nodes).toHaveLength(1);
			expect(snapAfterRestart.nodes[0]?.builtin).toBe(true);
			expect(snapAfterRestart.nodes[0]?.targets[0]?.targetId).toBe("android:192.168.1.88:42555");

			// 9. Disconnect & forget unmounts host-adb and clears savedEndpoints
			const discOut = (await secondHost.rpc.invoke("adb.disconnect", {
				endpoint: "192.168.1.88:42555",
				forget: true,
			})) as AdbConnectResult & { status: AdbHostStatus };
			expect(discOut.status.savedEndpoints).toHaveLength(0);
			const finalSnap = (await secondHost.rpc.invoke("snapshot", {})) as { nodes: unknown[] };
			expect(finalSnap.nodes).toHaveLength(0);
		} finally {
			await secondPlugin.teardown?.(secondHost.context);
		}
	});
});
