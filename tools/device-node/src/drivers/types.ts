import type {
	DeviceActionStep,
	DeviceObservationResult,
	DeviceObserveOptions,
	DeviceTargetDescriptor,
	DeviceUiNode,
} from "@tsukaima/contracts";

export interface ExecCommandOptions {
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly stdin?: string;
	readonly timeoutMs?: number;
}

export interface ExecCommandResult {
	readonly exitCode: number;
	readonly stderr: string;
	readonly stdout: Uint8Array;
}

export interface PersistentCommandProcess {
	readonly exited: Promise<number>;
	readonly stderr: ReadableStream<Uint8Array>;
	readonly stdin: {
		end(): unknown;
		write(data: Uint8Array): number | Promise<number>;
	};
	readonly stdout: ReadableStream<Uint8Array>;
	kill(): void;
}

export interface CommandRunner {
	spawn?(command: readonly string[], options?: ExecCommandOptions): PersistentCommandProcess;
	run(command: readonly string[], options?: ExecCommandOptions): Promise<ExecCommandResult>;
}

export type AccessibilityActionStep = Extract<DeviceActionStep, { kind: "a11y" }>;

export interface DeviceDriver {
	close?(): Promise<void>;
	detectHumanActivity?(targetId: string): Promise<string | undefined>;
	executeAccessibilityAction?(
		targetId: string,
		step: AccessibilityActionStep,
		node: DeviceUiNode,
	): Promise<void>;
	executePrimitive(targetId: string, step: DeviceActionStep): Promise<void>;
	readonly id: string;
	listTargets(): Promise<readonly DeviceTargetDescriptor[]>;
	observe(options: DeviceObserveOptions): Promise<DeviceObservationResult>;
	releaseAllInputs?(targetId?: string): Promise<void>;
}

export function createBunCommandRunner(): CommandRunner {
	return {
		spawn(command, options) {
			return Bun.spawn([...command], {
				env: { ...process.env, ...options?.env },
				stderr: "pipe",
				stdin: "pipe",
				stdout: "pipe",
			});
		},
		async run(command, options) {
			const [bin, ...args] = command;
			if (bin === undefined) {
				return { exitCode: 127, stderr: "empty command", stdout: new Uint8Array() };
			}
			try {
				const spawnEnv =
					options?.env === undefined ? undefined : { ...process.env, ...options.env };
				const proc = Bun.spawn([bin, ...args], {
					...(spawnEnv === undefined ? {} : { env: spawnEnv }),
					stderr: "pipe",
					stdin: options?.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
					stdout: "pipe",
				});
				const timeoutMs = options?.timeoutMs ?? 10_000;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timedOut = new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => {
						try {
							proc.kill();
						} catch {}
						resolve("timeout");
					}, timeoutMs);
				});
				const settled = await Promise.race([
					Promise.all([
						new Response(proc.stdout).arrayBuffer(),
						new Response(proc.stderr).text(),
						proc.exited,
					]),
					timedOut,
				]);
				if (timer !== undefined) clearTimeout(timer);
				if (settled === "timeout") {
					return {
						exitCode: 124,
						stderr: `command timed out after ${timeoutMs}ms: ${command.join(" ")}`,
						stdout: new Uint8Array(),
					};
				}
				const [stdoutBuf, stderr, exitCode] = settled;
				return {
					exitCode,
					stderr,
					stdout: new Uint8Array(stdoutBuf),
				};
			} catch (error) {
				return {
					exitCode: 127,
					stderr: error instanceof Error ? error.message : String(error),
					stdout: new Uint8Array(),
				};
			}
		},
	};
}

export function decodeUtf8(bytes: Uint8Array): string {
	return new TextDecoder().decode(bytes);
}
