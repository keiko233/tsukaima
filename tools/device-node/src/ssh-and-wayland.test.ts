import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AndroidAdbDriver,
	buildRemoteShellCommand,
	executeMicroMacro,
	LinuxDesktopDriver,
	parsePngDimensions,
	parseWaydroidStatusOutput,
	posixShellQuote,
	SshCommandRunner,
	SshKeyManager,
	type CommandRunner,
	type ExecCommandOptions,
} from "./index.ts";

function makePngHeaderBytes(width: number, height: number): Uint8Array {
	const buf = new Uint8Array(24);
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	buf.set([0x00, 0x00, 0x00, 0x0d], 8);
	buf.set([0x49, 0x48, 0x44, 0x52], 12);
	const view = new DataView(buf.buffer);
	view.setUint32(16, width, false);
	view.setUint32(20, height, false);
	return buf;
}

describe("SshKeyManager, SshCommandRunner, and remote Wayland/Waydroid drivers", () => {
	test("provisions persistent Ed25519 SSH keypair with 0700/0600 permissions", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsk-ssh-keys-"));
		try {
			const keys = new SshKeyManager({ sshHomeDir: join(dir, "ssh") });
			const probe = await keys.probeClient();
			expect(probe.available).toBe(true);
			expect(probe.keyPersisted).toBe(true);
			expect(probe.publicKey).toContain("ssh-ed25519 ");
			expect(probe.publicKey).toContain("tsukaima-device-control");
			const keyStat = await stat(keys.privateKeyPath);
			expect(keyStat.mode & 0o777).toBe(0o600);
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});

	test("quotes POSIX arguments safely, disables PTY (-T), uses short ControlPath, and discovers Waydroid", async () => {
		expect(posixShellQuote("plain-arg_1.0")).toBe("plain-arg_1.0");
		expect(posixShellQuote("it's $(rm -rf /)")).toBe("'it'\\''s $(rm -rf /)'");
		expect(
			buildRemoteShellCommand(["grim", "-t", "png", "-"], {
				WAYLAND_DISPLAY: "wayland-0",
				XDG_RUNTIME_DIR: "/run/user/1000",
			}),
		).toBe("env WAYLAND_DISPLAY=wayland-0 XDG_RUNTIME_DIR=/run/user/1000 grim -t png -");

		const dir = await mkdtemp(join(tmpdir(), "tsk-ssh-runner-"));
		const recordedCalls: { readonly cmd: readonly string[]; readonly opts?: ExecCommandOptions }[] =
			[];
		let adbConnected = false;

		const mockLocalRunner: CommandRunner = {
			async run(cmd, opts) {
				recordedCalls.push({ cmd, ...(opts === undefined ? {} : { opts }) });
				if (cmd[0] === "ssh-keygen") {
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				}
				const remoteScript = cmd[cmd.length - 1] ?? "";
				if (remoteScript.includes("uname -s -n")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode("Linux example-box\n"),
					};
				}
				if (remoteScript.includes("__WD_BIN__")) {
					const out = [
						"__WD_BIN__=1",
						"__WD_STATUS_START__",
						"Session:\tRUNNING",
						"Container:\tRUNNING",
						"Vendor type:\tMAINLINE",
						"IP address:\t192.168.240.112",
						"__WD_STATUS_END__",
						"__WD_ADB_START__",
						"List of devices attached",
						adbConnected ? "192.168.240.112:5555\tdevice" : "",
						"__WD_ADB_END__",
					].join("\n");
					return { exitCode: 0, stderr: "", stdout: new TextEncoder().encode(out) };
				}
				if (remoteScript.includes("adb connect 192.168.240.112:5555")) {
					adbConnected = true;
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode("connected to 192.168.240.112:5555\n"),
					};
				}
				if (remoteScript.includes("echo hello")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode("hello\n"),
					};
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};

		try {
			const keyManager = new SshKeyManager({ runner: mockLocalRunner, sshHomeDir: dir });
			const ssh = new SshCommandRunner({
				controlDir: dir,
				endpoint: "198.51.100.50:2222",
				keyManager,
				runner: mockLocalRunner,
				username: "test-user",
			});
			expect(ssh.controlSocketPath.length).toBeLessThan(96);

			const conn = await ssh.probeConnection();
			expect(conn).toEqual({
				connected: true,
				remoteHostname: "example-box",
				state: "connected",
			});
			const firstSshCall = recordedCalls.find((entry) => entry.cmd[0] === "ssh");
			expect(firstSshCall?.cmd).toContain("-T");
			expect(firstSshCall?.cmd).toContain("ControlMaster=auto");
			expect(firstSshCall?.cmd).toContain("-p");
			expect(firstSshCall?.cmd).toContain("2222");
			expect(firstSshCall?.cmd).toContain("test-user@198.51.100.50");

			const wd = await ssh.probeWaydroid(true);
			expect(wd.available).toBe(true);
			expect(wd.sessionState).toBe("running");
			expect(wd.containerIp).toBe("192.168.240.112");
			expect(wd.adbSerial).toBe("192.168.240.112:5555");
			expect(wd.adbConnected).toBe(true);

			const execRes = await ssh.execShell({
				command: "echo hello",
				cwd: "/var/lib/waydroid",
				targetId: "linux:example-host",
				timeoutMs: 5_000,
			});
			expect(execRes.ok).toBe(true);
			expect(execRes.stdout).toBe("hello\n");

			expect(
				parseWaydroidStatusOutput("Session:\tSTOPPED\nContainer:\tFROZEN\n").sessionState,
			).toBe("frozen");
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});

	test("discovers remote Wayland sockets, parses PNG IHDR dimensions without xdpyinfo, and isolates remote Waydroid ADB targets", async () => {
		const png2560x1440 = makePngHeaderBytes(2560, 1440);
		expect(parsePngDimensions(png2560x1440)).toEqual({ height: 1440, width: 2560 });

		const waylandCommands: {
			readonly cmd: readonly string[];
			readonly env?: Record<string, string | undefined>;
		}[] = [];
		let headless = true;

		const remoteMockRunner: CommandRunner = {
			async run(cmd, opts) {
				waylandCommands.push({
					cmd,
					...(opts?.env === undefined ? {} : { env: { ...opts.env } }),
				});
				if (cmd[0] === "sh" && (cmd[2] ?? "").includes("XDG_RUNTIME_DIR")) {
					const out = headless
						? "headless|/run/user/1000|\n"
						: "wayland|/run/user/1000|wayland-tsukaima\n";
					return { exitCode: 0, stderr: "", stdout: new TextEncoder().encode(out) };
				}
				if (cmd[0] === "wlr-randr") {
					return { exitCode: 127, stderr: "not installed", stdout: new Uint8Array() };
				}
				if (cmd[0] === "grim") {
					return { exitCode: 0, stderr: "", stdout: png2560x1440 };
				}
				if (cmd[0] === "python3") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode(
							JSON.stringify([
								{
									h: 144,
									interactive: true,
									label: "Start Battle",
									role: "push_button",
									w: 256,
									x: 1280,
									y: 720,
								},
							]),
						),
					};
				}
				if (cmd[0] === "adb" && cmd[1] === "devices") {
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode(
							"List of devices attached\n192.168.240.112:5555 device product:waydroid_x86_64 model:Waydroid_x86_64 transport_id:2\n",
						),
					};
				}
				if (cmd[0] === "adb" && cmd.includes("wm")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode("Physical size: 1280x720\n"),
					};
				}
				if (cmd[0] === "adb" && cmd.includes("dumpsys")) {
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode(
							"topResumedActivity=ActivityRecord{1a u0 com.hypergryph.arknights/com.u8.sdk.U8UnityContext t4}\n",
						),
					};
				}
				return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
			},
		};

		const linuxDriver = new LinuxDesktopDriver({
			allowHeadlessTarget: true,
			hostLabel: "Example",
			includeShellCapability: true,
			remote: true,
			runner: remoteMockRunner,
			targetId: "linux:example-host",
		});

		// 1. Pure headless server before Weston starts still exposes shell-capable Linux target.
		const headlessTargets = await linuxDriver.listTargets();
		expect(headlessTargets).toHaveLength(1);
		expect(headlessTargets[0]?.capabilities).toEqual(["shell", "system"]);
		expect(headlessTargets[0]?.label).toBe("Example (Headless SSH)");

		// 2. Once headless Weston + Waydroid start, target upgrades to full Wayland GUI capabilities.
		headless = false;
		const guiTargets = await linuxDriver.listTargets();
		expect(guiTargets[0]?.capabilities).toContain("frame.capture");
		expect(guiTargets[0]?.capabilities).toContain("shell");
		expect(guiTargets[0]?.label).toBe("Example (WAYLAND wayland-tsukaima)");

		const obs = await linuxDriver.observe({
			includeFrame: true,
			includeUiTree: true,
			maxUiNodes: 20,
			somGrid: true,
			targetId: "linux:example-host",
		});
		expect(obs.resolution).toEqual({ height: 1440, width: 2560 });
		expect(obs.uiNodes?.[0]?.label).toBe("Start Battle");

		await linuxDriver.executePrimitive("linux:example-host", {
			action: "type_text",
			kind: "keyboard",
			text: "waydroid",
		});
		await linuxDriver.executePrimitive("linux:example-host", {
			action: "hotkey",
			keys: ["ctrl", "l"],
			kind: "keyboard",
		});
		const wtypeCall = waylandCommands.find(
			(item) => item.cmd[0] === "wtype" && item.cmd[1] === "--",
		);
		expect(wtypeCall?.env?.WAYLAND_DISPLAY).toBe("wayland-tsukaima");
		expect(wtypeCall?.env?.XDG_RUNTIME_DIR).toBe("/run/user/1000");

		// 3. Remote AndroidAdbDriver over the same runner namespaces Waydroid targets per Linux host.
		const remoteWaydroidDriver = new AndroidAdbDriver({
			labelPrefix: "Waydroid @ Example",
			runner: remoteMockRunner,
			targetIdPrefix: "android:example-host:",
		});
		const wdTargets = await remoteWaydroidDriver.listTargets();
		expect(wdTargets).toHaveLength(1);
		expect(wdTargets[0]?.targetId).toBe("android:example-host:192.168.240.112:5555");
		expect(wdTargets[0]?.label).toContain("Waydroid @ Example");
		expect(wdTargets[0]?.activeApp?.packageName).toBe("com.hypergryph.arknights");

		await remoteWaydroidDriver.executePrimitive("android:example-host:192.168.240.112:5555", {
			action: "tap",
			kind: "touch",
			x: 500,
			y: 500,
		});
		const tapCall = waylandCommands.find(
			(item) => item.cmd[0] === "adb" && item.cmd.includes("tap"),
		);
		expect(tapCall?.cmd).toEqual([
			"adb",
			"-s",
			"192.168.240.112:5555",
			"shell",
			"input",
			"touchscreen",
			"tap",
			"640",
			"360",
		]);
	});

	test("falls back when grim fails on headless Wayland, reports frameUnavailableReason when headless, and prefers cage on start_headless", async () => {
		const png1280x720 = makePngHeaderBytes(1280, 720);
		let headless = true;
		let fallbackAvailable = false;

		const runner: CommandRunner = {
			async run(cmd) {
				if (cmd[0] === "sh" && (cmd[2] ?? "").includes("XDG_RUNTIME_DIR")) {
					const out = headless
						? "headless|/run/user/1000|\n"
						: "wayland|/run/user/1000|wayland-tsukaima\n";
					return { exitCode: 0, stderr: "", stdout: new TextEncoder().encode(out) };
				}
				if (cmd[0] === "grim") {
					return {
						exitCode: 1,
						stderr: "compositor doesn't support zwlr_screencopy_manager_v1",
						stdout: new Uint8Array(),
					};
				}
				if (cmd[0] === "sh" && (cmd[2] ?? "").includes("weston-screenshooter")) {
					if (fallbackAvailable) {
						return { exitCode: 0, stderr: "", stdout: png1280x720 };
					}
					return { exitCode: 1, stderr: "", stdout: new Uint8Array() };
				}
				return { exitCode: 127, stderr: "", stdout: new Uint8Array() };
			},
		};

		const driver = new LinuxDesktopDriver({
			allowHeadlessTarget: true,
			enableAtSpi: false,
			remote: true,
			runner,
			targetId: "linux:headless-box",
		});

		const headlessObs = await driver.observe({
			includeFrame: true,
			includeUiTree: false,
			maxUiNodes: 10,
			somGrid: true,
			targetId: "linux:headless-box",
		});
		expect(headlessObs.frame).toBeUndefined();
		expect(headlessObs.frameUnavailableReason).toContain("headless SSH session");

		// Once Cage/Weston starts remotely, observe() re-probes without requiring listTargets() first.
		headless = false;
		const missingToolObs = await driver.observe({
			includeFrame: true,
			includeUiTree: false,
			maxUiNodes: 10,
			somGrid: true,
			targetId: "linux:headless-box",
		});
		expect(missingToolObs.frame).toBeUndefined();
		expect(missingToolObs.frameUnavailableReason).toContain("WAYLAND");

		fallbackAvailable = true;
		const fallbackObs = await driver.observe({
			includeFrame: true,
			includeUiTree: false,
			maxUiNodes: 10,
			somGrid: true,
			targetId: "linux:headless-box",
		});
		expect(fallbackObs.frame?.mimeType).toBe("image/png");
		expect(fallbackObs.resolution).toEqual({ height: 720, width: 1280 });
		expect(fallbackObs.frameUnavailableReason).toBeUndefined();

		const dir = await mkdtemp(join(tmpdir(), "tsk-ssh-headless-"));
		let capturedHeadlessScript = "";
		try {
			const sshMock: CommandRunner = {
				async run(cmd) {
					const last = cmd[cmd.length - 1] ?? "";
					if (last.includes("started_cage_headless")) {
						capturedHeadlessScript = last;
						return {
							exitCode: 0,
							stderr: "",
							stdout: new TextEncoder().encode("started_cage_headless\n"),
						};
					}
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode(
							"__WD_BIN__=1\n__WD_STATUS_START__\nSession:\tRUNNING\n__WD_STATUS_END__\n",
						),
					};
				},
			};
			const km = new SshKeyManager({ runner: sshMock, sshHomeDir: dir });
			const sshRunner = new SshCommandRunner({
				controlDir: dir,
				endpoint: "198.51.100.51:22",
				keyManager: km,
				runner: sshMock,
				username: "keiko",
			});
			const res = await sshRunner.manageWaydroid("start_headless");
			expect(res.ok).toBe(true);
			expect(capturedHeadlessScript.indexOf("command -v cage")).toBeLessThan(
				capturedHeadlessScript.indexOf("command -v weston"),
			);
			expect(capturedHeadlessScript).toContain("--debug");
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});

	test("propagates KDE Wayland DBUS_SESSION_BUS_ADDRESS for spectacle, prunes unavailable input/a11y capabilities, and fails executePrimitive on non-zero exit", async () => {
		const png1920x1080 = makePngHeaderBytes(1920, 1080);
		const executed: {
			readonly cmd: readonly string[];
			readonly env?: Record<string, string | undefined>;
		}[] = [];

		const kdeRunner: CommandRunner = {
			async run(cmd, opts) {
				executed.push({ cmd, ...(opts?.env === undefined ? {} : { env: opts.env }) });
				if (cmd[0] === "sh" && (cmd[2] ?? "").includes("XDG_RUNTIME_DIR")) {
					const discoveryLine = [
						"wayland",
						"/run/user/1000",
						"wayland-0",
						"",
						"kde",
						"spectacle,qdbus6,gdbus,python3",
						[
							"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
							"XDG_SESSION_TYPE=wayland",
							"XDG_CURRENT_DESKTOP=KDE",
							"KDE_FULL_SESSION=true",
							"DISPLAY=:1",
							"XAUTHORITY=/run/user/1000/xauth_test",
						].join("\t"),
					].join("|");
					return {
						exitCode: 0,
						stderr: "",
						stdout: new TextEncoder().encode(`${discoveryLine}\n`),
					};
				}
				if (cmd[0] === "sh" && (cmd[2] ?? "").includes("spectacle -b -n -o")) {
					// Spectacle on KDE Wayland silently exits 0 without producing a file unless DBus session bus is set!
					if (opts?.env?.DBUS_SESSION_BUS_ADDRESS === "unix:path=/run/user/1000/bus") {
						return { exitCode: 0, stderr: "", stdout: png1920x1080 };
					}
					return { exitCode: 1, stderr: "", stdout: new Uint8Array() };
				}
				return { exitCode: 127, stderr: "command not found", stdout: new Uint8Array() };
			},
		};

		const driver = new LinuxDesktopDriver({
			hostLabel: "Plasma Workstation",
			includeShellCapability: true,
			remote: true,
			runner: kdeRunner,
			targetId: "linux:plasma-box",
		});

		const targets = await driver.listTargets();
		expect(targets).toHaveLength(1);
		expect(targets[0]?.captureBackend).toBe("wayland-spectacle");
		expect(targets[0]?.inputBackend).toBe("none");
		expect(targets[0]?.capabilities).toEqual(["shell", "frame.capture", "system"]);

		const obs = await driver.observe({
			includeFrame: true,
			includeUiTree: true,
			maxUiNodes: 40,
			somGrid: false,
			targetId: "linux:plasma-box",
		});
		expect(obs.frame?.mimeType).toBe("image/png");
		expect(obs.captureBackend).toBe("wayland-spectacle");
		expect(obs.resolution).toEqual({ height: 1080, width: 1920 });
		// Must not waste SSH round-trips on missing grim, wlr-randr, hyprctl, or swaymsg
		expect(executed.some((c) => c.cmd[0] === "grim")).toBe(false);
		expect(executed.some((c) => c.cmd[0] === "wlr-randr")).toBe(false);
		expect(executed.some((c) => c.cmd[0] === "hyprctl")).toBe(false);
		expect(executed.some((c) => c.cmd[0] === "swaymsg")).toBe(false);

		const captureCall = executed.find(
			(c) => c.cmd[0] === "sh" && (c.cmd[2] ?? "").includes("spectacle -b -n -o"),
		);
		expect(captureCall?.env).toEqual(
			expect.objectContaining({
				DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
				DISPLAY: ":1",
				KDE_FULL_SESSION: "true",
				TSK_CAPTURE_TMP: "/run/user/1000",
				WAYLAND_DISPLAY: "wayland-0",
				XAUTHORITY: "/run/user/1000/xauth_test",
				XDG_CURRENT_DESKTOP: "KDE",
				XDG_RUNTIME_DIR: "/run/user/1000",
				XDG_SESSION_TYPE: "wayland",
			}),
		);

		// Attempting pointer/keyboard synthesis when backends are absent must report failure, not ok:true
		const actOutcome = await executeMicroMacro({
			driver,
			request: {
				observeAfter: false,
				settleMs: 0,
				steps: [{ action: "click", kind: "pointer", x: 500, y: 500 }],
				targetId: "linux:plasma-box",
				yieldOnHumanInput: false,
			},
		});
		expect(actOutcome.ok).toBe(false);
		expect(actOutcome.completedSteps).toBe(0);
		expect(actOutcome.abortedReason).toContain("linux_input_unavailable(pointer)");

		const ydotoolDriver = new LinuxDesktopDriver({
			remote: true,
			runner: {
				async run(cmd, opts) {
					if (cmd[0] === "sh" && (cmd[2] ?? "").includes("XDG_RUNTIME_DIR")) {
						return {
							exitCode: 0,
							stderr: "",
							stdout: new TextEncoder().encode("wayland|/run/user/1000|wayland-0||kde|ydotool\n"),
						};
					}
					executed.push({ cmd, ...(opts?.env === undefined ? {} : { env: opts.env }) });
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				},
			},
			targetId: "linux:ydotool-box",
		});
		const beforeKeyboard = executed.length;
		await ydotoolDriver.executePrimitive("linux:ydotool-box", {
			action: "hotkey",
			keys: ["ctrl", "l"],
			kind: "keyboard",
		});
		expect(executed[beforeKeyboard]?.cmd).toEqual([
			"ydotool",
			"key",
			"29:1",
			"38:1",
			"38:0",
			"29:0",
		]);
		await ydotoolDriver.executePrimitive("linux:ydotool-box", {
			action: "press",
			key: "BackSpace",
			kind: "keyboard",
		});
		expect(executed[beforeKeyboard + 1]?.cmd).toEqual(["ydotool", "key", "14:1", "14:0"]);
		await ydotoolDriver.executePrimitive("linux:ydotool-box", {
			action: "long_press",
			durationMs: 0,
			kind: "touch",
			x: 500,
			y: 500,
		});
		const longPressCommands = executed.slice(beforeKeyboard + 2).map((entry) => entry.cmd);
		expect(longPressCommands).toContainEqual(["ydotool", "click", "0x40"]);
		expect(longPressCommands).toContainEqual(["ydotool", "click", "0x80"]);
		expect(longPressCommands).not.toContainEqual(["ydotool", "click", "0xC1"]);

		// Even on X11 where xdotool is expected, a non-zero exitCode must fail the action step
		const failingX11Driver = new LinuxDesktopDriver({
			display: ":0",
			runner: {
				async run(cmd) {
					if (cmd[0] === "xdotool") {
						return { exitCode: 127, stderr: "xdotool: not found", stdout: new Uint8Array() };
					}
					return { exitCode: 0, stderr: "", stdout: new Uint8Array() };
				},
			},
			sessionType: "x11",
		});
		const x11Outcome = await executeMicroMacro({
			driver: failingX11Driver,
			request: {
				observeAfter: false,
				settleMs: 0,
				steps: [{ action: "type_text", kind: "keyboard", text: "hello" }],
				targetId: "linux:x11-0",
				yieldOnHumanInput: false,
			},
		});
		expect(x11Outcome.ok).toBe(false);
		expect(x11Outcome.abortedReason).toContain("linux_input_failed(type_text)");
	});
});
