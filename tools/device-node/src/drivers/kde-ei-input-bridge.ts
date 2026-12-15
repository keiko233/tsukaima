import { readFile } from "node:fs/promises";
import { hasSessionTool, type DiscoveredLinuxSession } from "./linux-session.ts";
import type { PersistentCommandProcess } from "./types.ts";

export interface KdeEiInputBackend {
	execute(command: readonly string[]): Promise<void>;
	close(): void;
}

interface PendingAction {
	readonly reject: (error: Error) => void;
	readonly resolve: () => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

export function createKdeEiInputBackend(
	session: DiscoveredLinuxSession,
	spawn: (command: readonly string[]) => PersistentCommandProcess,
): KdeEiInputBackend | undefined {
	if (session.compositor !== "kde" || !hasSessionTool(session, "kde_eis")) return undefined;
	return new KdeEiInputBridge(spawn);
}

export class KdeEiInputBridge implements KdeEiInputBackend {
	private process: PersistentCommandProcess | undefined;
	private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	private writer: PersistentCommandProcess["stdin"] | undefined;
	private remaining = "";
	private stderr = "";
	private pending: PendingAction | undefined;
	private starting: Promise<void> | undefined;
	private script: Promise<string> | undefined;
	private disabled = false;
	private operation: Promise<void> = Promise.resolve();

	public constructor(
		private readonly spawnProcess: (command: readonly string[]) => PersistentCommandProcess,
	) {}

	public async execute(command: readonly string[]): Promise<void> {
		if (this.disabled) throw new Error("KDE EIS input is disabled");
		const execute = this.operation.then(async () => {
			await this.start();
			try {
				await this.send(command);
			} catch (error) {
				this.close();
				throw new Error(
					`linux_input_failed(${command[0] ?? "unknown"}) via KDE EIS: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
		});
		this.operation = execute.catch(() => undefined);
		try {
			await execute;
		} catch (error) {
			this.disabled = true;
			throw error;
		}
	}

	private async start(): Promise<void> {
		if (this.process !== undefined) return;
		if (this.starting !== undefined) return await this.starting;
		this.starting = this.startProcess().finally(() => {
			this.starting = undefined;
		});
		return await this.starting;
	}

	private async startProcess(): Promise<void> {
		this.script ??= readFile(new URL("kde-ei-input.py", import.meta.url), "utf8");
		const script = await this.script;
		this.process = this.spawnProcess(["python3", "-c", script]);
		const process = this.process;
		this.reader = this.process.stdout.getReader() as ReadableStreamDefaultReader<Uint8Array>;
		this.writer = this.process.stdin;
		void new globalThis.Response(process.stderr).text().then((text) => {
			this.stderr = text.slice(-2_000);
		});
		try {
			const ready = await this.readLine(3_000);
			if (ready !== "READY") throw new Error("KDE EIS input did not initialize");
		} catch (error) {
			this.close();
			throw error;
		}
		void this.readResponses();
		void process.exited.then((code) => {
			if (this.process === process) {
				this.failPending(`KDE EIS input process exited (${code})${this.stderrDetail()}`);
				this.process = undefined;
			}
		});
	}

	private async readLine(timeoutMs?: number): Promise<string> {
		while (!this.remaining.includes("\n")) {
			const reader = this.reader;
			if (reader === undefined) throw new Error("KDE EIS input stream is closed");
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const timeout = new Promise<never>((_, reject) => {
					if (timeoutMs !== undefined) {
						timer = setTimeout(() => reject(new Error("KDE EIS response timed out")), timeoutMs);
					}
				});
				const next = await Promise.race([reader.read(), timeout]);
				if (next.done) throw new Error("KDE EIS input stream is closed");
				this.remaining += new TextDecoder().decode(next.value, { stream: true });
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		}
		const end = this.remaining.indexOf("\n");
		const line = this.remaining.slice(0, end);
		this.remaining = this.remaining.slice(end + 1);
		return line;
	}

	private async send(command: readonly string[]): Promise<void> {
		if (this.process === undefined || this.pending !== undefined || this.writer === undefined) {
			throw new Error("KDE EIS input is unavailable or busy");
		}
		const commandText = command.join(" ");
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("KDE EIS action timed out")), 12_000);
			this.pending = { reject, resolve, timer };
			try {
				void Promise.resolve(
					this.writer?.write(new TextEncoder().encode(`${commandText}\n`)),
				).catch(reject);
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private async readResponses(): Promise<void> {
		try {
			while (this.process !== undefined) {
				const line = await this.readLine();
				if (line !== "OK") throw new Error(line);
				const pending = this.pending;
				this.pending = undefined;
				if (pending !== undefined) {
					clearTimeout(pending.timer);
					pending.resolve();
				}
			}
		} catch (error) {
			this.failPending(error instanceof Error ? error.message : String(error));
		}
	}

	private failPending(message: string): void {
		const pending = this.pending;
		this.pending = undefined;
		if (pending !== undefined) {
			clearTimeout(pending.timer);
			pending.reject(new Error(message));
		}
	}

	private stderrDetail(): string {
		const detail = this.stderr.trim().split(/\r?\n/u).at(-1);
		return detail === undefined || detail.length === 0 ? "" : `: ${detail}`;
	}

	public close(): void {
		this.failPending("KDE EIS input closed");
		const process = this.process;
		this.process = undefined;
		this.writer = undefined;
		if (process !== undefined) {
			try {
				void Promise.resolve(process.stdin.write(new TextEncoder().encode("release\n"))).then(() =>
					process.stdin.end(),
				);
			} catch {}
			setTimeout(() => process.kill(), 500).unref();
		}
		void this.reader?.releaseLock();
		this.reader = undefined;
		this.remaining = "";
	}
}
