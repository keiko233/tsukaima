import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	adbEndpointSchema,
	adbPairingCodeSchema,
	parseAdbEndpointParts,
	type AdbDeviceConnectionState,
	type AdbDeviceEntry,
	type AdbMdnsService,
} from "@tsukaima/contracts";
import {
	createBunCommandRunner,
	decodeUtf8,
	type CommandRunner,
	type ExecCommandOptions,
	type ExecCommandResult,
} from "./types.ts";

export function resolveAdbKeyPaths(adbHomeDir?: string): {
	readonly env: Readonly<Record<string, string>> | undefined;
	readonly homeDir: string;
	readonly keyDir: string;
	readonly privateKeyPath: string;
} {
	const homeDir =
		adbHomeDir !== undefined && adbHomeDir.trim().length > 0
			? resolve(adbHomeDir.trim())
			: homedir();
	const keyDir = join(homeDir, ".android");
	const privateKeyPath = join(keyDir, "adbkey");
	const env =
		adbHomeDir !== undefined && adbHomeDir.trim().length > 0
			? {
					ADB_VENDOR_KEYS: keyDir,
					ANDROID_SDK_HOME: homeDir,
					HOME: homeDir,
				}
			: undefined;
	return { env, homeDir, keyDir, privateKeyPath };
}

export function parseAdbVersion(output: string): string | undefined {
	const versionMatch = /Android Debug Bridge version\s+([^\r\n]+)/iu.exec(output);
	if (versionMatch?.[1] === undefined) return undefined;
	const releaseMatch = /^\s*Version\s+([^\r\n]+)/imu.exec(output);
	const base = versionMatch[1].trim();
	const release = releaseMatch?.[1]?.trim();
	return release !== undefined && release.length > 0 ? `${base} (${release})` : base;
}

function normalizeDeviceState(raw: string): AdbDeviceConnectionState {
	switch (raw.toLowerCase()) {
		case "device":
			return "device";
		case "unauthorized":
			return "unauthorized";
		case "offline":
			return "offline";
		case "connecting":
			return "connecting";
		case "authorizing":
			return "authorizing";
		case "no":
		case "no_permissions":
			return "no-permissions";
		default:
			return "unknown";
	}
}

export function parseAdbDevicesDetailed(output: string): readonly AdbDeviceEntry[] {
	const results: AdbDeviceEntry[] = [];
	for (const rawLine of output.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("List of devices") || line.startsWith("* daemon ")) {
			continue;
		}
		const parts = line.split(/\s+/u);
		const serial = parts[0];
		const rawState = parts[1];
		if (serial === undefined || rawState === undefined) continue;
		const state =
			rawState === "no" && parts[2]?.startsWith("permissions")
				? "no-permissions"
				: normalizeDeviceState(rawState);
		const modelToken = parts.find((part) => part.startsWith("model:"));
		const productToken = parts.find((part) => part.startsWith("product:"));
		const transportToken = parts.find((part) => part.startsWith("transport_id:"));
		const model = modelToken?.slice("model:".length).replaceAll("_", " ");
		const product = productToken?.slice("product:".length);
		const transportId = transportToken?.slice("transport_id:".length);
		results.push({
			...(model === undefined || model.length === 0 ? {} : { model }),
			...(product === undefined || product.length === 0 ? {} : { product }),
			serial,
			state,
			...(transportId === undefined || transportId.length === 0 ? {} : { transportId }),
		});
	}
	return results;
}

export function parseAdbMdnsServices(output: string): readonly AdbMdnsService[] {
	const results: AdbMdnsService[] = [];
	const seen = new Set<string>();
	for (const rawLine of output.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (
			line.length === 0 ||
			line.startsWith("List of discovered") ||
			line.startsWith("* daemon ")
		) {
			continue;
		}
		const parts = line.split(/\s+/u);
		if (parts.length < 3) continue;
		const serviceName = parts[0]!;
		const serviceType = parts[1]!;
		const rawEndpoint = parts[parts.length - 1]!;
		const parsedEndpoint = parseAdbEndpointParts(rawEndpoint);
		if (parsedEndpoint === null) continue;
		const lowerType = serviceType.toLowerCase();
		const kind: "pairing" | "connect" | null = lowerType.includes("pairing")
			? "pairing"
			: lowerType.includes("adb")
				? "connect"
				: null;
		if (kind === null) continue;
		const dedupeKey = `${kind}:${parsedEndpoint.normalized}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		results.push({
			endpoint: parsedEndpoint.normalized,
			kind,
			serviceName,
			serviceType,
		});
	}
	return results;
}

function summarizeCliOutput(res: ExecCommandResult): string {
	const combined = `${decodeUtf8(res.stdout)}\n${res.stderr}`
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("* daemon "))
		.join(" ");
	return combined.length > 0 ? combined.slice(0, 320) : `adb exited with code ${res.exitCode}`;
}

export interface AdbCliControllerOptions {
	readonly adbBin?: string;
	readonly adbHomeDir?: string;
	readonly runner?: CommandRunner;
}

export class AdbCliController {
	public readonly adbBin: string;
	private dirPrepared = false;
	private readonly keyPaths: ReturnType<typeof resolveAdbKeyPaths>;
	private readonly runner: CommandRunner;

	public constructor(options: AdbCliControllerOptions = {}) {
		this.adbBin = options.adbBin ?? "adb";
		this.runner = options.runner ?? createBunCommandRunner();
		this.keyPaths = resolveAdbKeyPaths(options.adbHomeDir);
	}

	public get keyDir(): string {
		return this.keyPaths.keyDir;
	}

	public isKeyPersisted(): boolean {
		return existsSync(this.keyPaths.privateKeyPath);
	}

	public async ensureKeyDir(): Promise<void> {
		if (this.dirPrepared || this.keyPaths.env === undefined) return;
		await mkdir(this.keyPaths.keyDir, { mode: 0o700, recursive: true });
		this.dirPrepared = true;
	}

	public async run(
		args: readonly string[],
		options?: Omit<ExecCommandOptions, "env">,
	): Promise<ExecCommandResult> {
		await this.ensureKeyDir();
		return await this.runner.run([this.adbBin, ...args], {
			...options,
			...(this.keyPaths.env === undefined ? {} : { env: this.keyPaths.env }),
		});
	}

	public async probe(): Promise<{
		readonly adbVersion?: string;
		readonly available: boolean;
		readonly devices: readonly AdbDeviceEntry[];
		readonly error?: string;
		readonly keyDir: string;
		readonly keyPersisted: boolean;
		readonly mdnsAvailable: boolean;
		readonly mdnsServices: readonly AdbMdnsService[];
	}> {
		const versionRes = await this.run(["version"], { timeoutMs: 4_000 });
		if (versionRes.exitCode !== 0) {
			return {
				available: false,
				devices: [],
				error: summarizeCliOutput(versionRes),
				keyDir: this.keyDir,
				keyPersisted: this.isKeyPersisted(),
				mdnsAvailable: false,
				mdnsServices: [],
			};
		}
		const adbVersion = parseAdbVersion(decodeUtf8(versionRes.stdout));
		const [devicesRes, mdnsCheckRes, mdnsListRes] = await Promise.all([
			this.run(["devices", "-l"], { timeoutMs: 5_000 }),
			this.run(["mdns", "check"], { timeoutMs: 3_000 }),
			this.run(["mdns", "services"], { timeoutMs: 3_500 }),
		]);
		const devices =
			devicesRes.exitCode === 0 ? parseAdbDevicesDetailed(decodeUtf8(devicesRes.stdout)) : [];
		const mdnsCheckOut = decodeUtf8(mdnsCheckRes.stdout).toLowerCase();
		const mdnsAvailable =
			mdnsCheckRes.exitCode === 0 &&
			(mdnsCheckOut.includes("mdns daemon version") || !mdnsCheckOut.includes("error"));
		const mdnsServices =
			mdnsListRes.exitCode === 0 ? parseAdbMdnsServices(decodeUtf8(mdnsListRes.stdout)) : [];

		return {
			...(adbVersion === undefined ? {} : { adbVersion }),
			available: true,
			devices,
			keyDir: this.keyDir,
			keyPersisted: this.isKeyPersisted(),
			mdnsAvailable,
			mdnsServices,
		};
	}

	public async pair(
		rawEndpoint: string,
		rawPairingCode: string,
	): Promise<{ readonly endpoint: string; readonly message: string; readonly paired: boolean }> {
		const endpoint = adbEndpointSchema.parse(rawEndpoint);
		const pairingCode = adbPairingCodeSchema.parse(rawPairingCode);
		const res = await this.run(["pair", endpoint, pairingCode], { timeoutMs: 15_000 });
		const message = summarizeCliOutput(res);
		const lower = message.toLowerCase();
		const paired =
			res.exitCode === 0 && lower.includes("successfully paired") && !lower.includes("failed:");
		return { endpoint, message, paired };
	}

	public async connect(
		rawEndpoint: string,
	): Promise<{ readonly connected: boolean; readonly endpoint: string; readonly message: string }> {
		const endpoint = adbEndpointSchema.parse(rawEndpoint);
		const res = await this.run(["connect", endpoint], { timeoutMs: 10_000 });
		const message = summarizeCliOutput(res);
		const lower = message.toLowerCase();
		// Note: `adb connect` exits 0 even on "failed to connect to ..." or "cannot connect to ...".
		const failed =
			res.exitCode !== 0 ||
			/\b(?:failed|cannot|unable|refused|bad port|no route|timed out|missing port)\b/iu.test(lower);
		const connected = !failed && /\bconnected to\b/iu.test(lower);
		return { connected, endpoint, message };
	}

	public async disconnect(rawEndpoint: string): Promise<{
		readonly disconnected: boolean;
		readonly endpoint: string;
		readonly message: string;
	}> {
		const endpoint = adbEndpointSchema.parse(rawEndpoint);
		const res = await this.run(["disconnect", endpoint], { timeoutMs: 6_000 });
		const message = summarizeCliOutput(res);
		const lower = message.toLowerCase();
		const disconnected =
			res.exitCode === 0 && (lower.includes("disconnected") || !lower.includes("error"));
		return { disconnected, endpoint, message };
	}
}
