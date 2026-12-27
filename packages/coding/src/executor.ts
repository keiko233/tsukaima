import { access, constants, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { runManagedProcess, SCRUBBED_COMMAND_ENV } from "./runner.ts";
import {
	buildScratchBubblewrapArgv,
	resolveExecutable,
	SANDBOX_PATH_DIRS,
	SandboxUnavailableError,
} from "./sandbox.ts";

export interface ProcessExecRequest {
	readonly command: string;
	readonly args?: readonly string[] | undefined;
	readonly cancelGraceMs?: number | undefined;
	readonly cwd: string;
	readonly confineRoot?: string | undefined;
	readonly writableCwd?: boolean | undefined;
	readonly env?: Readonly<Record<string, string>> | undefined;
	readonly network?: "none" | "outbound" | undefined;
	readonly timeoutMs?: number | undefined;
	readonly maxOutputBytes?: number | undefined;
	readonly onOutputChunk?: ((stream: "stdout" | "stderr", chunk: Uint8Array) => void) | undefined;
	readonly signal?: AbortSignal | undefined;
	readonly readOnlyMounts?:
		| readonly { readonly hostPath: string; readonly mountPath: string }[]
		| undefined;
}

export interface ProcessExecResult {
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly timedOut: boolean;
	readonly cancelled?: boolean | undefined;
	readonly durationMs: number;
	readonly backend: "bwrap" | "direct";
}

export interface ProcessExecutor {
	readonly backend: "bwrap" | "direct";
	readonly isolated: boolean;
	exec(request: ProcessExecRequest): Promise<ProcessExecResult>;
	probe(): Promise<{ readonly available: boolean; readonly reason?: string | undefined }>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/** Directories searched for sandboxed commands, including the running Bun install. */
const COMMAND_PATH_DIRS: readonly string[] = [...SANDBOX_PATH_DIRS, dirname(process.execPath)];

function assertSafeCommandName(command: string): void {
	if (command.length === 0 || command.includes("\0")) {
		throw new Error("Invalid command name");
	}
}

async function resolveCommandPath(command: string): Promise<string> {
	if (isAbsolute(command)) {
		return await realpath(command).catch(() => command);
	}
	return (await resolveExecutable(command, COMMAND_PATH_DIRS)) ?? command;
}

function isWithinRoot(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function validateCwd(cwd: string, confineRoot: string | undefined): Promise<string> {
	if (cwd.includes("\0")) throw new Error("cwd contains NUL byte");
	const realCwd = await realpath(resolve(cwd));
	const cwdStat = await stat(realCwd);
	if (!cwdStat.isDirectory()) {
		throw new Error(`cwd is not a directory: ${cwd}`);
	}
	if (confineRoot !== undefined) {
		const realRoot = await realpath(resolve(confineRoot));
		if (!isWithinRoot(realRoot, realCwd)) {
			throw new Error(`cwd "${cwd}" escapes confineRoot "${confineRoot}"`);
		}
	}
	return realCwd;
}

/**
 * Direct host process executor for trusted admin/test contexts.
 * Still enforces cwd realpath + confineRoot validation, scrubbed env, timeoutMs, maxOutputBytes,
 * and process-group cleanup via runManagedProcess.
 */
export function createDirectProcessExecutor(
	options: {
		readonly baseEnv?: Readonly<Record<string, string>> | undefined;
	} = {},
): ProcessExecutor {
	return {
		backend: "direct",
		isolated: false,
		async probe() {
			return { available: true };
		},
		async exec(request: ProcessExecRequest): Promise<ProcessExecResult> {
			assertSafeCommandName(request.command);
			const realCwd = await validateCwd(request.cwd, request.confineRoot);
			const startedAt = Date.now();
			const env: Record<string, string> = {
				...SCRUBBED_COMMAND_ENV,
				...options.baseEnv,
				...request.env,
			};
			const res = await runManagedProcess({
				command: request.command,
				args: request.args ?? [],
				...(request.cancelGraceMs === undefined ? {} : { cancelGraceMs: request.cancelGraceMs }),
				cwd: realCwd,
				env,
				timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				maxOutputBytes: request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
				...(request.onOutputChunk === undefined ? {} : { onOutputChunk: request.onOutputChunk }),
				...(request.signal === undefined ? {} : { signal: request.signal }),
			});
			return {
				exitCode: res.exitCode,
				signal: res.signal,
				stdout: res.stdout,
				stderr: res.stderr,
				truncated: res.stdoutTruncated || res.stderrTruncated,
				timedOut: res.timedOut,
				...(res.cancelled ? { cancelled: true } : {}),
				durationMs: Math.max(0, Date.now() - startedAt),
				backend: "direct",
			};
		},
	};
}

/**
 * OS-isolated Bubblewrap process executor built on buildScratchBubblewrapArgv (--unshare-all,
 * --new-session, --die-with-parent, --clearenv, --proc, --dev, --tmpfs /tmp, minimal /etc allowlist).
 * Caches its fail-closed probe result and throws SandboxUnavailableError when bwrap cannot run.
 */
export function createBwrapProcessExecutor(
	options: {
		readonly bwrapPath?: string | undefined;
		readonly confineRoot?: string | undefined;
	} = {},
): ProcessExecutor {
	let cachedProbe:
		| { readonly available: boolean; readonly reason?: string | undefined }
		| undefined;
	let resolvedBwrap: string | undefined;

	const runProbe = async (): Promise<{
		readonly available: boolean;
		readonly reason?: string | undefined;
	}> => {
		if (cachedProbe !== undefined) return cachedProbe;
		const bwrap = options.bwrapPath ?? (await resolveExecutable("bwrap", COMMAND_PATH_DIRS));
		if (bwrap === undefined) {
			cachedProbe = { available: false, reason: "bwrap executable not found on PATH" };
			return cachedProbe;
		}
		try {
			await access(bwrap, constants.X_OK);
		} catch {
			cachedProbe = { available: false, reason: `bwrap is not executable: ${bwrap}` };
			return cachedProbe;
		}
		let probeRes: { readonly ok: boolean; readonly reason?: string | undefined };
		try {
			const trueBin = (await resolveExecutable("true", COMMAND_PATH_DIRS)) ?? "/bin/true";
			const probe = await runManagedProcess({
				command: bwrap,
				args: ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--", trueBin],
				cwd: "/",
				env: SCRUBBED_COMMAND_ENV,
				timeoutMs: 5_000,
				maxOutputBytes: 8 * 1024,
			});
			probeRes =
				probe.exitCode === 0
					? { ok: true }
					: {
							ok: false,
							reason: probe.stderr.trim() || "bwrap namespace probe (--unshare-all) failed",
						};
		} catch (error) {
			probeRes = { ok: false, reason: error instanceof Error ? error.message : String(error) };
		}
		if (!probeRes.ok) {
			cachedProbe = {
				available: false,
				...(probeRes.reason !== undefined ? { reason: probeRes.reason } : {}),
			};
			return cachedProbe;
		}
		resolvedBwrap = bwrap;
		cachedProbe = { available: true };
		return cachedProbe;
	};

	return {
		backend: "bwrap",
		isolated: true,
		probe: runProbe,
		async exec(request: ProcessExecRequest): Promise<ProcessExecResult> {
			assertSafeCommandName(request.command);
			const probeRes = await runProbe();
			if (!probeRes.available || resolvedBwrap === undefined) {
				throw new SandboxUnavailableError(probeRes.reason ?? "bubblewrap unavailable", {
					code: "bwrap_missing",
				});
			}
			const realCwd = await validateCwd(request.cwd, request.confineRoot ?? options.confineRoot);
			const startedAt = Date.now();
			const commandPath = await resolveCommandPath(request.command);
			const baseArgv = buildScratchBubblewrapArgv({
				args: request.args ?? [],
				commandPath,
				cwd: realCwd,
				env: { ...SCRUBBED_COMMAND_ENV, ...request.env },
			});
			// Apply writableCwd, readOnlyMounts overlays (e.g. read-only inputs/), and network flag
			const separatorIndex = baseArgv.indexOf("--");
			const prefix = separatorIndex >= 0 ? baseArgv.slice(0, separatorIndex) : [...baseArgv];
			const suffix = separatorIndex >= 0 ? baseArgv.slice(separatorIndex) : [];
			if (request.writableCwd === false) {
				const bindIdx = prefix.lastIndexOf("--bind");
				if (bindIdx >= 0 && prefix[bindIdx + 1] === realCwd) {
					prefix[bindIdx] = "--ro-bind";
				}
			}
			if (request.network === "outbound") {
				prefix.splice(1, 0, "--share-net");
			}
			for (const mount of request.readOnlyMounts ?? []) {
				const chdirIdx = prefix.lastIndexOf("--chdir");
				const insertAt = chdirIdx >= 0 ? chdirIdx : prefix.length;
				prefix.splice(insertAt, 0, "--ro-bind", mount.hostPath, mount.mountPath);
			}
			const argv = [...prefix, ...suffix];
			const res = await runManagedProcess({
				command: resolvedBwrap,
				args: argv,
				...(request.cancelGraceMs === undefined ? {} : { cancelGraceMs: request.cancelGraceMs }),
				cwd: realCwd,
				env: SCRUBBED_COMMAND_ENV,
				timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				maxOutputBytes: request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
				...(request.onOutputChunk === undefined ? {} : { onOutputChunk: request.onOutputChunk }),
				...(request.signal === undefined ? {} : { signal: request.signal }),
			});
			return {
				exitCode: res.exitCode,
				signal: res.signal,
				stdout: res.stdout,
				stderr: res.stderr,
				truncated: res.stdoutTruncated || res.stderrTruncated,
				timedOut: res.timedOut,
				...(res.cancelled ? { cancelled: true } : {}),
				durationMs: Math.max(0, Date.now() - startedAt),
				backend: "bwrap",
			};
		},
	};
}
