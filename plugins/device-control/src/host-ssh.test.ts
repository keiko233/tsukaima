import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	DeviceExecResult,
	SshConnectResult,
	SshHostStatus,
	SshWaydroidActionResult,
} from "@tsukaima/contracts";
import type { CommandRunner } from "@tsukaima/device-node";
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
	DEVICE_EXEC_TOOL,
	DEVICE_LIST_TOOL,
	DEVICE_OBSERVE_TOOL,
	DEVICE_WATCH_TOOL,
	deviceControlManifest,
	HOST_SSH_NODE_PREFIX,
} from "./index.ts";

const SAMPLE_WAYDROID_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.hypergryph.arknights" content-desc="" clickable="false" enabled="true" visible-to-user="true" bounds="[0,0][1280,720]">
    <node index="1" text="开始行动" resource-id="com.hypergryph.arknights:id/btn_start" class="android.widget.Button" package="com.hypergryph.arknights" content-desc="" clickable="true" enabled="true" visible-to-user="true" bounds="[960,560][1200,680]" />
  </node>
</hierarchy>`;

function makePngBytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(24);
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	buf.set([0x00, 0x00, 0x00, 0x0d], 8);
	buf.set([0x49, 0x48, 0x44, 0x52], 12);
	const view = new DataView(buf.buffer);
	view.setUint32(16, width, false);
	view.setUint32(20, height, false);
	return buf;
}

function utf8(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe("built-in Host Linux SSH & Waydroid dual-plane bridge", () => {
	test("provisions persistent SSH keys, connects headless Linux, enforces device_exec guards, launches headless Weston + Waydroid, operates both planes, and auto-reconnects across restarts", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "tsukaima-host-ssh-"));
		tempDirs.push(dataDir);
		const adbHomeDir = join(dataDir, "device-control", "adb");
		const sshHomeDir = join(dataDir, "device-control", "ssh");
		const waylandFrame = makePngBytes(1280, 720);

		let sshReachable = true;
		let waylandHeadlessStarted = false;
		let waydroidRunning = false;
		let waydroidAdbConnected = false;
		let waydroidUiXml = SAMPLE_WAYDROID_XML;
		const remoteTaps: string[] = [];
		const remotePathScripts: string[] = [];
		const shellExecCommands: string[] = [];

		const mockRunner: CommandRunner = {
			async run(cmd) {
				if (cmd[0] === "ssh-keygen") {
					const proc = Bun.spawn([...cmd], { stderr: "pipe", stdout: "pipe" });
					const [out, err, code] = await Promise.all([
						new Response(proc.stdout).arrayBuffer(),
						new Response(proc.stderr).text(),
						proc.exited,
					]);
					return { exitCode: code, stderr: err, stdout: new Uint8Array(out) };
				}
				if (cmd[0] === "ssh" && cmd[1] === "-V") {
					return {
						exitCode: 0,
						stderr: "OpenSSH_9.2p1 Debian-2+deb12u7, OpenSSL 3.0.15\n",
						stdout: new Uint8Array(),
					};
				}
				if (cmd[0] === "adb") {
					if (cmd[1] === "version") {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("Android Debug Bridge version 1.0.41\n"),
						};
					}
					return { exitCode: 0, stderr: "", stdout: utf8("List of devices attached\n") };
				}
				if (cmd[0] === "ssh") {
					if (!sshReachable) {
						return {
							exitCode: 255,
							stderr: "ssh: connect to host 198.51.100.77 port 22: No route to host\n",
							stdout: new Uint8Array(),
						};
					}
					const remoteCmd = cmd[cmd.length - 1] ?? "";
					if (remoteCmd.includes("uname -s -n")) {
						return { exitCode: 0, stderr: "", stdout: utf8("Linux example-node\n") };
					}
					if (remoteCmd.includes("wayland-tsukaima") && remoteCmd.includes("weston")) {
						waylandHeadlessStarted = true;
						waydroidRunning = true;
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("started_on_wayland-tsukaima\n"),
						};
					}
					if (remoteCmd.includes("XDG_RUNTIME_DIR") && remoteCmd.includes("/tmp/.X11-unix")) {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8(
								waylandHeadlessStarted
									? "wayland|/run/user/1000|wayland-tsukaima\n"
									: "headless|/run/user/1000|\n",
							),
						};
					}
					if (remoteCmd.includes("__WD_BIN__")) {
						const out = [
							"__WD_BIN__=1",
							"__WD_STATUS_START__",
							`Session:\t${waydroidRunning ? "RUNNING" : "STOPPED"}`,
							`Container:\t${waydroidRunning ? "RUNNING" : "STOPPED"}`,
							...(waydroidRunning ? ["IP address:\t192.168.240.112"] : []),
							"__WD_STATUS_END__",
							"__WD_ADB_START__",
							"List of devices attached",
							waydroidRunning && waydroidAdbConnected ? "192.168.240.112:5555\tdevice" : "",
							"__WD_ADB_END__",
						].join("\n");
						return { exitCode: 0, stderr: "", stdout: utf8(out) };
					}
					if (remoteCmd.includes("adb connect 192.168.240.112:5555")) {
						waydroidAdbConnected = true;
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("connected to 192.168.240.112:5555\n"),
						};
					}
					if (remoteCmd.includes("adb devices -l")) {
						const line =
							waydroidRunning && waydroidAdbConnected
								? "192.168.240.112:5555 device product:waydroid_x86_64 model:Waydroid_x86_64 transport_id:4\n"
								: "";
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8(`List of devices attached\n${line}`),
						};
					}
					if (remoteCmd.includes("wm size")) {
						return { exitCode: 0, stderr: "", stdout: utf8("Physical size: 1280x720\n") };
					}
					if (remoteCmd.includes("dumpsys activity activities")) {
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8(
								"topResumedActivity=ActivityRecord{1a u0 com.hypergryph.arknights/com.u8.sdk.U8UnityContext t7}\n",
							),
						};
					}
					if (remoteCmd.includes("screencap -p") || remoteCmd.includes("grim -t png -")) {
						return { exitCode: 0, stderr: "", stdout: waylandFrame };
					}
					if (remoteCmd.includes("uiautomator dump")) {
						return { exitCode: 0, stderr: "", stdout: utf8(waydroidUiXml) };
					}
					if (remoteCmd.includes("input touchscreen tap")) {
						remoteTaps.push(remoteCmd);
						return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
					}
					if (remoteCmd.includes("input touchscreen motionevent DOWN")) {
						remotePathScripts.push(remoteCmd);
						return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
					}
					if (remoteCmd.startsWith("cd -- ") || remoteCmd.startsWith("sh -lc ")) {
						shellExecCommands.push(remoteCmd);
						return {
							exitCode: 0,
							stderr: "",
							stdout: utf8("podman-5.3.1\n"),
						};
					}
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};

		const sharedStorage = new LocalStorageBridge();
		const audits: AuditEntry[] = [];
		const storedMedia: PluginMediaRecord[] = [];
		const dependencies = new Map<string, unknown>([
			[DEVICE_CONTROL_PATHS_BINDING, { adbHomeDir, sshHomeDir }],
		]);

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
						return waylandFrame;
					},
					async stageToTempFile() {
						throw new Error("not implemented");
					},
					async store(input) {
						const rec: PluginMediaRecord = {
							createdAt: new Date().toISOString(),
							durationMs: null,
							expiresAt: null,
							height: input.height ?? 720,
							id: `media-${storedMedia.length + 1}`,
							kind: input.kind,
							mimeType: input.mimeType ?? "image/png",
							sha256: `sha-${storedMedia.length + 1}`,
							sizeBytes: input.bytes.byteLength,
							source: input.source ?? "generated",
							width: input.width ?? 1280,
						};
						storedMedia.push(rec);
						return rec;
					},
				},
				pluginId: "device-control",
				rpc,
				settings: {
					async get() {
						return {
							allowRemoteShell: true,
							enabled: true,
							hostAdbEnabled: true,
							hostSshEnabled: true,
							hostSshPollIntervalMs: 60_000,
						};
					},
					onChange() {
						return () => {};
					},
				},
				storage: sharedStorage,
			});
			return { context, rpc };
		};

		const host1 = makeHostContext();
		const plugin1 = createDeviceControlPlugin({
			runner: mockRunner,
			ssh: { controlDir: dataDir, runner: mockRunner },
		});
		await plugin1.setup?.(host1.context);

		try {
			// 1. Check SSH status & auto-generated Ed25519 public key in dataDir
			const status0 = (await host1.rpc.invoke("ssh.status", {})) as SshHostStatus;
			expect(status0.available).toBe(true);
			expect(status0.keyPersisted).toBe(true);
			expect(status0.publicKey).toContain("ssh-ed25519 ");
			expect(status0.sshVersion).toContain("OpenSSH_9.2p1");

			// Reject CLI flag injection on ssh.connect
			await expect(
				host1.rpc.invoke("ssh.connect", {
					endpoint: "-oProxyCommand=id",
					username: "test-user",
				}),
			).rejects.toThrow();

			// 2. Connect to headless Linux server (Waydroid currently stopped)
			const connRes = (await host1.rpc.invoke("ssh.connect", {
				discoverWaydroid: true,
				endpoint: "198.51.100.77",
				label: "Example Box",
				remember: true,
				username: "test-user",
			})) as SshConnectResult;
			expect(connRes.connected).toBe(true);
			expect(connRes.hostId).toBe("test-user-198.51.100.77");
			expect(connRes.status.hosts[0]?.desktopSession).toBe("headless");
			expect(connRes.status.hosts[0]?.waydroid?.sessionState).toBe("stopped");

			const tools1 = new Map(host1.context.tools.list().map((tool) => [tool.name, tool]));

			// 3. Guarded device_exec: reject non-admin group call, then execute authorized Linux shell command
			const deniedGroup = await tools1
				.get(DEVICE_EXEC_TOOL)!
				.execute(
					{ command: "podman --version" },
					{ chatKind: "group", conversationId: "conv-1", isAdmin: false },
				);
			expect(JSON.parse(deniedGroup.content[0]!.text!)).toEqual({ error: "admin_required" });

			const execOk = await tools1
				.get(DEVICE_EXEC_TOOL)!
				.execute(
					{ command: "podman --version", cwd: "/srv/containers" },
					{ chatKind: "webui", conversationId: "conv-1", isAdmin: true },
				);
			const execParsed = JSON.parse(execOk.content[0]!.text!) as DeviceExecResult;
			expect(execParsed.ok).toBe(true);
			expect(execParsed.targetId).toBe("linux:test-user-198.51.100.77");
			expect(execParsed.stdout).toBe("podman-5.3.1\n");
			expect(shellExecCommands).toHaveLength(1);

			// 4. Launch headless Weston + Waydroid via RPC and verify dual-plane target mount!
			const wdStart = (await host1.rpc.invoke("ssh.waydroid", {
				action: "start_headless",
				hostId: "test-user-198.51.100.77",
			})) as SshWaydroidActionResult;
			expect(wdStart.ok).toBe(true);
			expect(wdStart.waydroid.sessionState).toBe("running");
			expect(wdStart.waydroid.adbConnected).toBe(true);

			const listRes = await tools1.get(DEVICE_LIST_TOOL)!.execute({}, { chatKind: "webui" });
			const listed = JSON.parse(listRes.content[0]!.text!) as {
				readonly targets: readonly {
					readonly capabilities: readonly string[];
					readonly nodeId: string;
					readonly platform: string;
					readonly targetId: string;
				}[];
			};
			expect(listed.targets.map((t) => t.targetId)).toEqual([
				"linux:test-user-198.51.100.77",
				"android:test-user-198.51.100.77:192.168.240.112:5555",
			]);
			expect(listed.targets[0]?.nodeId).toBe(`${HOST_SSH_NODE_PREFIX}test-user-198.51.100.77`);
			expect(listed.targets[0]?.capabilities).toContain("frame.capture");
			expect(listed.targets[0]?.capabilities).toContain("shell");
			expect(listed.targets[1]?.platform).toBe("android");

			// Calling device_exec against the Android Waydroid target is rejected cleanly
			const androidExecDenied = await tools1.get(DEVICE_EXEC_TOOL)!.execute(
				{
					command: "id",
					targetId: "android:test-user-198.51.100.77:192.168.240.112:5555",
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(JSON.parse(androidExecDenied.content[0]!.text!).error).toBe(
				"target_missing_shell_capability",
			);

			// 5. Operate Waydroid Android plane (observe UI tree + #1 ref tap + zero-token watcher) over SSH!
			const wdTargetId = "android:test-user-198.51.100.77:192.168.240.112:5555";
			const obsRes = await tools1
				.get(DEVICE_OBSERVE_TOOL)!
				.execute({ targetId: wdTargetId }, { chatKind: "webui" });
			expect(obsRes.content[0]!.text).toContain("#1");
			expect(obsRes.content[0]!.text).toContain("开始行动");
			expect(storedMedia.length).toBeGreaterThanOrEqual(1);

			const actRes = await tools1.get(DEVICE_ACT_TOOL)!.execute(
				{
					steps: [{ action: "tap", kind: "touch", targetRef: "#1" }],
					targetId: wdTargetId,
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(JSON.parse(actRes.content[0]!.text!).ok).toBe(true);
			expect(remoteTaps).toHaveLength(1);
			expect(remoteTaps[0]).toContain("input touchscreen tap 1080 620");

			// 5b. Continuous path gesture over SSH/Waydroid runs one motionevent script
			const pathRes = await tools1.get(DEVICE_ACT_TOOL)!.execute(
				{
					settleMs: 0,
					steps: [
						{
							action: "path",
							durationMs: 120,
							kind: "touch",
							waypoints: [
								{ holdMs: 60, x: 120, y: 820 },
								{ holdMs: 90, x: 500, y: 400 },
								{ x: 620, y: 340 },
							],
						},
					],
					targetId: wdTargetId,
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(JSON.parse(pathRes.content[0]!.text!).ok).toBe(true);
			expect(remotePathScripts).toHaveLength(1);
			expect(remotePathScripts[0]).toContain("input touchscreen motionevent DOWN 154 590");
			expect(remotePathScripts[0]).toContain("input touchscreen motionevent UP 794 245");
			expect(remotePathScripts[0]).not.toContain("CANCEL");

			await tools1.get(DEVICE_WATCH_TOOL)!.execute(
				{
					action: "add",
					condition: { kind: "text_match", pattern: "行动结束" },
					intervalMs: 200,
					once: true,
					targetId: wdTargetId,
				},
				{ chatKind: "webui", conversationId: "conv-1" },
			);
			waydroidUiXml = SAMPLE_WAYDROID_XML.replace("开始行动", "行动结束");
			await Bun.sleep(320);
			const turnCtx = (await host1.rpc.invoke("turnContext", {})) as {
				readonly text: string | null;
			};
			expect(turnCtx.text).toContain("device_exec");
			expect(turnCtx.text).toContain("watcher.triggered");
		} finally {
			await plugin1.teardown?.(host1.context);
		}

		// 6. Simulate transient network drop on restart, then recovery -> auto-reconnects saved SSH + Waydroid!
		sshReachable = false;
		const host2 = makeHostContext();
		const plugin2 = createDeviceControlPlugin({
			runner: mockRunner,
			ssh: { controlDir: dataDir, runner: mockRunner },
		});
		await plugin2.setup?.(host2.context);

		try {
			const statusOffline = (await host2.rpc.invoke("ssh.status", {})) as SshHostStatus;
			expect(statusOffline.hosts[0]?.state).toBe("unreachable");

			sshReachable = true;
			const statusHealed = (await host2.rpc.invoke("ssh.status", {})) as SshHostStatus;
			expect(statusHealed.hosts[0]?.connected).toBe(true);
			const firstConnectedAt = statusHealed.hosts[0]?.lastConnectedAtMs;
			expect(typeof firstConnectedAt).toBe("number");
			await Bun.sleep(10);
			const statusSteady = (await host2.rpc.invoke("ssh.status", {})) as SshHostStatus;
			expect(statusSteady.hosts[0]?.lastConnectedAtMs).toBe(firstConnectedAt);
			expect(statusHealed.hosts[0]?.androidTargets).toEqual([
				"android:test-user-198.51.100.77:192.168.240.112:5555",
			]);
			expect(
				audits.some((a) => a.action === "device-control.ssh.connect" && a.result === "ok"),
			).toBe(true);
			expect(audits.some((a) => a.action === DEVICE_EXEC_TOOL && a.result === "ok")).toBe(true);
		} finally {
			await plugin2.teardown?.(host2.context);
		}
	});
});
