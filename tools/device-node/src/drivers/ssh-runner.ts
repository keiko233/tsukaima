import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	DEVICE_EXEC_OUTPUT_MAX_CHARS,
	parseSshEndpointParts,
	sshEndpointSchema,
	sshUsernameSchema,
	type DeviceExecResult,
	type SshConnectionState,
	type SshHostKeyPolicy,
	type SshWaydroidAction,
	type WaydroidContainerStatus,
	type WaydroidSessionState,
} from "@tsukaima/contracts";
import {
	createBunCommandRunner,
	decodeUtf8,
	type CommandRunner,
	type ExecCommandOptions,
	type ExecCommandResult,
	type PersistentCommandProcess,
} from "./types.ts";

const SAFE_UNQUOTED_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/u;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const DEFAULT_WAYDROID_IP = "192.168.240.112";

export function posixShellQuote(value: string): string {
	if (value.length === 0) return "''";
	if (SAFE_UNQUOTED_TOKEN.test(value)) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildRemoteShellCommand(
	command: readonly string[],
	env?: Readonly<Record<string, string | undefined>>,
	cwd?: string,
): string {
	if (command.length === 0) return "true";
	const envAssignments: string[] = [];
	if (env !== undefined) {
		for (const [key, val] of Object.entries(env)) {
			if (val === undefined || !ENV_NAME_PATTERN.test(key)) continue;
			envAssignments.push(`${key}=${posixShellQuote(val)}`);
		}
	}
	const quotedArgs = command.map((item) => posixShellQuote(item)).join(" ");
	const invocation =
		envAssignments.length > 0 ? `env ${envAssignments.join(" ")} ${quotedArgs}` : quotedArgs;
	if (cwd !== undefined && cwd.trim().length > 0) {
		return `cd -- ${posixShellQuote(cwd.trim())} && ${invocation}`;
	}
	return invocation;
}

export function parseSshVersion(output: string): string | undefined {
	const match = /(OpenSSH_[^\s,\r\n]+(?:\s+[^\r\n,]+)?)/iu.exec(output);
	if (match?.[1] !== undefined) return match[1].trim();
	const firstLine = output
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return firstLine?.slice(0, 128);
}

export function parseWaydroidStatusOutput(output: string): {
	readonly containerIp?: string;
	readonly detail?: string;
	readonly sessionState: WaydroidSessionState;
} {
	const sessionMatch = /^\s*Session:\s*([A-Za-z_-]+)/imu.exec(output);
	const containerMatch = /^\s*Container:\s*([A-Za-z_-]+)/imu.exec(output);
	const ipMatch = /^\s*IP(?:\s+address)?:\s*([0-9]{1,3}(?:\.[0-9]{1,3}){3})/imu.exec(output);
	const rawSession = sessionMatch?.[1]?.toUpperCase();
	const rawContainer = containerMatch?.[1]?.toUpperCase();

	let sessionState: WaydroidSessionState = "stopped";
	if (rawSession === "RUNNING") {
		sessionState = "running";
	} else if (rawContainer === "FROZEN" || rawSession === "FROZEN") {
		sessionState = "frozen";
	}

	const summaryLines = output
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.slice(0, 4)
		.join(" · ");

	return {
		...(ipMatch?.[1] === undefined ? {} : { containerIp: ipMatch[1] }),
		...(summaryLines.length === 0 ? {} : { detail: summaryLines.slice(0, 320) }),
		sessionState,
	};
}

function clipOutput(raw: string): { readonly text: string; readonly truncated: boolean } {
	if (raw.length <= DEVICE_EXEC_OUTPUT_MAX_CHARS) {
		return { text: raw, truncated: false };
	}
	return {
		text: raw.slice(0, DEVICE_EXEC_OUTPUT_MAX_CHARS),
		truncated: true,
	};
}

function summarizeSshError(res: ExecCommandResult): string {
	const combined = `${res.stderr}\n${decodeUtf8(res.stdout)}`
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.join(" ");
	return combined.length > 0 ? combined.slice(0, 360) : `ssh exited with code ${res.exitCode}`;
}

export interface SshKeyManagerOptions {
	readonly keyComment?: string;
	readonly runner?: CommandRunner;
	readonly sshBin?: string;
	readonly sshHomeDir?: string;
	readonly sshKeygenBin?: string;
}

export class SshKeyManager {
	public readonly homeDir: string;
	private readonly keyComment: string;
	public readonly knownHostsPath: string;
	public readonly privateKeyPath: string;
	public readonly publicKeyPath: string;
	private readonly runner: CommandRunner;
	public readonly sshBin: string;
	public readonly sshKeygenBin: string;
	private cachedSshVersion: { readonly sshVersion?: string } | undefined;

	public constructor(options: SshKeyManagerOptions = {}) {
		this.homeDir =
			options.sshHomeDir !== undefined && options.sshHomeDir.trim().length > 0
				? resolve(options.sshHomeDir.trim())
				: join(homedir(), ".tsukaima", "device-control", "ssh");
		this.privateKeyPath = join(this.homeDir, "id_ed25519");
		this.publicKeyPath = join(this.homeDir, "id_ed25519.pub");
		this.knownHostsPath = join(this.homeDir, "known_hosts");
		this.sshBin = options.sshBin ?? "ssh";
		this.sshKeygenBin = options.sshKeygenBin ?? "ssh-keygen";
		this.keyComment = options.keyComment ?? "tsukaima-device-control";
		this.runner = options.runner ?? createBunCommandRunner();
	}

	public isKeyPersisted(): boolean {
		return existsSync(this.privateKeyPath) && existsSync(this.publicKeyPath);
	}

	public async readPublicKey(): Promise<string | undefined> {
		if (!existsSync(this.publicKeyPath)) return undefined;
		const content = (await readFile(this.publicKeyPath, "utf8")).trim();
		return content.length > 0 ? content : undefined;
	}

	public async ensureKeyPair(): Promise<{
		readonly keyPersisted: boolean;
		readonly publicKey?: string;
	}> {
		await mkdir(this.homeDir, { mode: 0o700, recursive: true });
		if (!existsSync(this.knownHostsPath)) {
			await writeFile(this.knownHostsPath, "", { mode: 0o600 });
		}
		if (!this.isKeyPersisted()) {
			const gen = await this.runner.run(
				[
					this.sshKeygenBin,
					"-q",
					"-t",
					"ed25519",
					"-N",
					"",
					"-C",
					this.keyComment,
					"-f",
					this.privateKeyPath,
				],
				{ timeoutMs: 8_000 },
			);
			if (gen.exitCode === 0 && existsSync(this.privateKeyPath)) {
				await chmod(this.privateKeyPath, 0o600).catch(() => undefined);
			}
		}
		const publicKey = await this.readPublicKey();
		return {
			keyPersisted: this.isKeyPersisted(),
			...(publicKey === undefined ? {} : { publicKey }),
		};
	}

	public async probeClient(): Promise<{
		readonly available: boolean;
		readonly error?: string;
		readonly keyPersisted: boolean;
		readonly publicKey?: string;
		readonly sshVersion?: string;
	}> {
		if (this.cachedSshVersion === undefined) {
			const res = await this.runner.run([this.sshBin, "-V"], { timeoutMs: 4_000 });
			const versionText = `${res.stderr}\n${decodeUtf8(res.stdout)}`.trim();
			// OpenSSH `ssh -V` exits 0 and writes its version banner to stderr.
			if (res.exitCode !== 0 && !versionText.toLowerCase().includes("openssh")) {
				return {
					available: false,
					error: summarizeSshError(res),
					keyPersisted: this.isKeyPersisted(),
				};
			}
			const sshVersion = parseSshVersion(versionText);
			this.cachedSshVersion = sshVersion === undefined ? {} : { sshVersion };
		}
		const keys = await this.ensureKeyPair();
		return {
			available: true,
			keyPersisted: keys.keyPersisted,
			...(keys.publicKey === undefined ? {} : { publicKey: keys.publicKey }),
			...(this.cachedSshVersion.sshVersion === undefined
				? {}
				: { sshVersion: this.cachedSshVersion.sshVersion }),
		};
	}
}

export interface SshCommandRunnerOptions {
	readonly connectTimeoutSec?: number;
	readonly controlDir?: string;
	readonly controlPersistSec?: number;
	readonly endpoint: string;
	readonly hostKeyPolicy?: SshHostKeyPolicy;
	readonly keyManager: SshKeyManager;
	readonly runner?: CommandRunner;
	readonly username: string;
}

const WAYDROID_PROBE_SCRIPT = [
	"if command -v waydroid >/dev/null 2>&1; then",
	'  printf "__WD_BIN__=1\\n"',
	'  printf "__WD_STATUS_START__\\n"',
	"  waydroid status 2>&1 || true",
	'  printf "\\n__WD_STATUS_END__\\n"',
	"  ip -4 -o addr show dev waydroid0 2>/dev/null | awk '{print \"__WD_IF_IP__=\" $4}' || true",
	"  if command -v adb >/dev/null 2>&1; then",
	'    printf "__WD_ADB_START__\\n"',
	"    adb devices 2>/dev/null || true",
	'    printf "\\n__WD_ADB_END__\\n"',
	"  fi",
	"else",
	'  printf "__WD_BIN__=0\\n"',
	"fi",
].join("\n");

export class SshCommandRunner implements CommandRunner {
	public readonly bareHost: string;
	private readonly connectTimeoutSec: number;
	private readonly controlPersistSec: number;
	public readonly controlSocketPath: string;
	public readonly endpoint: string;
	public readonly hostKeyPolicy: SshHostKeyPolicy;
	public readonly keyManager: SshKeyManager;
	public readonly port: number;
	private readonly runner: CommandRunner;
	public readonly username: string;

	public constructor(options: SshCommandRunnerOptions) {
		const normalizedEndpoint = sshEndpointSchema.parse(options.endpoint);
		const parts = parseSshEndpointParts(normalizedEndpoint)!;
		this.endpoint = normalizedEndpoint;
		this.bareHost = parts.bareHost;
		this.port = parts.port;
		this.username = sshUsernameSchema.parse(options.username);
		this.keyManager = options.keyManager;
		this.hostKeyPolicy = options.hostKeyPolicy ?? "accept-new";
		this.connectTimeoutSec = options.connectTimeoutSec ?? 6;
		this.controlPersistSec = options.controlPersistSec ?? 60;
		this.runner = options.runner ?? createBunCommandRunner();

		const controlDir = resolve(options.controlDir ?? tmpdir());
		const digest = createHash("sha256")
			.update(`${this.username}@${this.bareHost}:${this.port}`)
			.digest("hex")
			.slice(0, 16);
		this.controlSocketPath = join(controlDir, `tsk-ssh-${digest}`);
	}

	private buildSshBaseArgs(): readonly string[] {
		return [
			this.keyManager.sshBin,
			"-T",
			"-o",
			"BatchMode=yes",
			"-o",
			`ConnectTimeout=${this.connectTimeoutSec}`,
			"-o",
			"ServerAliveInterval=15",
			"-o",
			"ServerAliveCountMax=2",
			"-o",
			`StrictHostKeyChecking=${this.hostKeyPolicy}`,
			"-o",
			`UserKnownHostsFile=${this.keyManager.knownHostsPath}`,
			"-o",
			`IdentityFile=${this.keyManager.privateKeyPath}`,
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"ControlMaster=auto",
			"-o",
			`ControlPersist=${this.controlPersistSec}s`,
			"-o",
			`ControlPath=${this.controlSocketPath}`,
			"-p",
			String(this.port),
		];
	}

	public spawn(command: readonly string[], options?: ExecCommandOptions): PersistentCommandProcess {
		const remoteCmd = buildRemoteShellCommand(command, options?.env);
		const argv = [...this.buildSshBaseArgs(), "--", `${this.username}@${this.bareHost}`, remoteCmd];
		return Bun.spawn(argv, { stderr: "pipe", stdin: "pipe", stdout: "pipe" });
	}

	public async run(
		command: readonly string[],
		options?: ExecCommandOptions,
	): Promise<ExecCommandResult> {
		if (command.length === 0) {
			return { exitCode: 127, stderr: "empty command", stdout: new Uint8Array() };
		}
		await this.keyManager.ensureKeyPair();
		const remoteCmd = buildRemoteShellCommand(command, options?.env);
		const argv = [...this.buildSshBaseArgs(), "--", `${this.username}@${this.bareHost}`, remoteCmd];
		return await this.runner.run(argv, {
			...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
			timeoutMs: options?.timeoutMs ?? 15_000,
		});
	}

	public async execShell(request: {
		readonly background?: boolean;
		readonly command: string;
		readonly cwd?: string;
		readonly env?: Readonly<Record<string, string>>;
		readonly stdin?: string;
		readonly targetId?: string;
		readonly timeoutMs?: number;
	}): Promise<DeviceExecResult> {
		const startedAt = Date.now();
		await this.keyManager.ensureKeyPair();
		const body = request.background
			? `( ${request.command} ) >/dev/null 2>&1 </dev/null & printf '%s\\n' "$!"`
			: request.command;
		const remoteCmd = buildRemoteShellCommand(["sh", "-lc", body], request.env, request.cwd);
		const argv = [...this.buildSshBaseArgs(), "--", `${this.username}@${this.bareHost}`, remoteCmd];
		const res = await this.runner.run(argv, {
			...(request.stdin === undefined ? {} : { stdin: request.stdin }),
			timeoutMs: request.timeoutMs ?? 15_000,
		});
		const durationMs = Math.max(0, Date.now() - startedAt);
		const outClip = clipOutput(decodeUtf8(res.stdout));
		const errClip = clipOutput(res.stderr);
		const timedOut = res.exitCode === 124;
		return {
			durationMs,
			exitCode: res.exitCode,
			ok: res.exitCode === 0,
			stderr: errClip.text,
			stdout: outClip.text,
			targetId: request.targetId ?? "linux",
			...(timedOut ? { timedOut: true } : {}),
			...(outClip.truncated || errClip.truncated ? { truncated: true } : {}),
		};
	}

	public async probeConnection(): Promise<{
		readonly connected: boolean;
		readonly error?: string;
		readonly remoteHostname?: string;
		readonly state: SshConnectionState;
	}> {
		const res = await this.run(["uname", "-s", "-n"], { timeoutMs: 8_000 });
		if (res.exitCode === 0) {
			const parts = decodeUtf8(res.stdout).trim().split(/\s+/u);
			const remoteHostname = parts[1] ?? parts[0];
			return {
				connected: true,
				...(remoteHostname !== undefined && remoteHostname.length > 0 ? { remoteHostname } : {}),
				state: "connected",
			};
		}
		const message = summarizeSshError(res);
		const lower = message.toLowerCase();
		const isAuthError =
			lower.includes("permission denied") ||
			lower.includes("publickey") ||
			lower.includes("host key verification failed");
		return {
			connected: false,
			error: message,
			state: isAuthError ? "auth-failed" : "unreachable",
		};
	}

	public async probeWaydroid(autoConnectAdb = true): Promise<WaydroidContainerStatus> {
		const res = await this.run(["sh", "-c", WAYDROID_PROBE_SCRIPT], { timeoutMs: 7_000 });
		if (res.exitCode !== 0) {
			return {
				available: false,
				detail: summarizeSshError(res),
				sessionState: "absent",
			};
		}
		const out = decodeUtf8(res.stdout);
		if (!out.includes("__WD_BIN__=1")) {
			return { available: false, sessionState: "absent" };
		}
		const statusBlock = /__WD_STATUS_START__\n([\s\S]*?)\n__WD_STATUS_END__/u.exec(out)?.[1] ?? "";
		const parsed = parseWaydroidStatusOutput(statusBlock);
		const ifaceIp = /__WD_IF_IP__=([0-9]{1,3}(?:\.[0-9]{1,3}){3})/u.exec(out)?.[1];
		const containerIp =
			parsed.containerIp ??
			(parsed.sessionState === "running" ? (ifaceIp ?? DEFAULT_WAYDROID_IP) : ifaceIp);
		const adbBlock = /__WD_ADB_START__\n([\s\S]*?)\n__WD_ADB_END__/u.exec(out)?.[1] ?? "";
		const adbSerial = containerIp === undefined ? undefined : `${containerIp}:5555`;
		let adbConnected =
			adbSerial !== undefined &&
			new RegExp(`^\\s*${adbSerial.replaceAll(".", "\\.")}\\s+device\\b`, "mu").test(adbBlock);

		if (
			autoConnectAdb &&
			parsed.sessionState === "running" &&
			adbSerial !== undefined &&
			!adbConnected
		) {
			const connectRes = await this.run(["adb", "connect", adbSerial], { timeoutMs: 6_000 });
			const connectOut = decodeUtf8(connectRes.stdout).toLowerCase();
			if (
				connectRes.exitCode === 0 &&
				connectOut.includes("connected to") &&
				!connectOut.includes("failed") &&
				!connectOut.includes("cannot")
			) {
				adbConnected = true;
			}
		}

		return {
			...(adbSerial === undefined ? {} : { adbConnected, adbSerial }),
			available: true,
			...(containerIp === undefined ? {} : { containerIp }),
			...(parsed.detail === undefined ? {} : { detail: parsed.detail }),
			sessionState: parsed.sessionState,
		};
	}

	public async manageWaydroid(action: SshWaydroidAction): Promise<{
		readonly message: string;
		readonly ok: boolean;
		readonly waydroid: WaydroidContainerStatus;
	}> {
		if (action === "status") {
			const waydroid = await this.probeWaydroid(true);
			return {
				message: waydroid.available
					? `Waydroid session is ${waydroid.sessionState}`
					: "Waydroid is not installed on this Linux host",
				ok: waydroid.available,
				waydroid,
			};
		}
		if (action === "stop_session") {
			const res = await this.run(["waydroid", "session", "stop"], { timeoutMs: 12_000 });
			const waydroid = await this.probeWaydroid(false);
			return {
				message: res.exitCode === 0 ? "Stopped Waydroid session." : summarizeSshError(res),
				ok: res.exitCode === 0,
				waydroid,
			};
		}

		// Prefer wlroots headless compositors (`cage` / `sway`) first so `grim`
		// (`zwlr_screencopy_manager_v1`) and `wtype` work natively; pass `--debug`
		// when falling back to `weston` so `weston-screenshooter` is enabled.
		const script =
			action === "start_headless"
				? [
						'UID_NUM="$(id -u)"',
						'XDG_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"',
						'export XDG_RUNTIME_DIR="$XDG_DIR"',
						'SOCK=""',
						'for cand in "$XDG_DIR"/wayland-*; do',
						'  case "$cand" in *.lock|*"*") continue ;; esac',
						'  if [ -S "$cand" ]; then SOCK="$(basename "$cand")"; break; fi',
						"done",
						'if [ -z "$SOCK" ]; then',
						"  if command -v cage >/dev/null 2>&1; then",
						"    WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 nohup cage -s -- waydroid show-full-ui >/dev/null 2>&1 </dev/null &",
						"    sleep 1",
						'    printf "started_cage_headless\\n"',
						"    exit 0",
						"  elif command -v sway >/dev/null 2>&1; then",
						"    WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 nohup sway >/dev/null 2>&1 </dev/null &",
						"    for _i in 1 2 3 4 5 6 7 8 9 10; do",
						'      for cand in "$XDG_DIR"/wayland-*; do',
						'        case "$cand" in *.lock|*"*") continue ;; esac',
						'        if [ -S "$cand" ]; then SOCK="$(basename "$cand")"; break 2; fi',
						"      done",
						"      sleep 0.2",
						"    done",
						"  elif command -v weston >/dev/null 2>&1; then",
						"    nohup weston --backend=headless-backend.so --debug --socket=wayland-tsukaima --width=1280 --height=720 >/dev/null 2>&1 </dev/null &",
						"    for _i in 1 2 3 4 5 6 7 8 9 10; do",
						'      [ -S "$XDG_DIR/wayland-tsukaima" ] && break',
						"      sleep 0.2",
						"    done",
						'    SOCK="wayland-tsukaima"',
						"  else",
						'    printf "missing_headless_compositor: install cage, sway, or weston\\n" >&2',
						"    exit 2",
						"  fi",
						"fi",
						'export WAYLAND_DISPLAY="$SOCK"',
						"nohup waydroid show-full-ui >/dev/null 2>&1 </dev/null &",
						"sleep 1",
						'printf "started_on_%s\\n" "$SOCK"',
					].join("\n")
				: [
						'UID_NUM="$(id -u)"',
						'XDG_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"',
						'export XDG_RUNTIME_DIR="$XDG_DIR"',
						'for cand in "$XDG_DIR"/wayland-*; do',
						'  case "$cand" in *.lock|*"*") continue ;; esac',
						'  if [ -S "$cand" ]; then export WAYLAND_DISPLAY="$(basename "$cand")"; break; fi',
						"done",
						'if [ -z "${WAYLAND_DISPLAY:-}" ]; then',
						'  printf "no_wayland_socket_found\\n" >&2',
						"  exit 2",
						"fi",
						"nohup waydroid show-full-ui >/dev/null 2>&1 </dev/null &",
						"sleep 1",
						'printf "launched_full_ui_%s\\n" "$WAYLAND_DISPLAY"',
					].join("\n");

		const res = await this.run(["sh", "-c", script], { timeoutMs: 18_000 });
		const waydroid = await this.probeWaydroid(true);
		const outMsg = decodeUtf8(res.stdout).trim();
		return {
			message: res.exitCode === 0 ? outMsg || "Waydroid UI launched." : summarizeSshError(res),
			ok: res.exitCode === 0,
			waydroid,
		};
	}

	public async closeMaster(): Promise<void> {
		if (!existsSync(this.controlSocketPath)) return;
		await this.runner
			.run(
				[
					this.keyManager.sshBin,
					"-O",
					"exit",
					"-o",
					`ControlPath=${this.controlSocketPath}`,
					"-p",
					String(this.port),
					"--",
					`${this.username}@${this.bareHost}`,
				],
				{ timeoutMs: 3_000 },
			)
			.catch(() => undefined);
	}
}
