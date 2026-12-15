import { homedir, hostname as osHostname } from "node:os";
import { join, resolve } from "node:path";
import {
	adbConnectInputSchema,
	adbDisconnectInputSchema,
	adbPairInputSchema,
	adbSavedEndpointSchema,
	type AdbConnectResult,
	type AdbDisconnectResult,
	type AdbHostStatus,
	type AdbPairResult,
	type AdbSavedEndpoint,
	type DeviceHostCommandPayload,
	type DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import {
	AdbCliController,
	AndroidAdbDriver,
	EdgeAutopilotEngine,
	EdgeWatcherEngine,
	executeMicroMacro,
	type CommandRunner,
} from "@tsukaima/device-node";
import type { PluginContext } from "@tsukaima/sdk";
import { z } from "zod";
import type { DeviceControlConfig } from "./config.ts";
import {
	DEVICE_CONTROL_PATHS_BINDING,
	DEVICE_CONTROL_PLUGIN_ID,
	HOST_ADB_NODE_ID,
} from "./manifest.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

const SAVED_ENDPOINTS_STORAGE_KEY = "adb.savedEndpoints";
const savedEndpointsArraySchema = z.array(adbSavedEndpointSchema);

export interface DeviceControlPathsBinding {
	readonly adbHomeDir?: string;
	readonly sshHomeDir?: string;
}

export interface HostAdbManagerOptions {
	readonly adbBin?: string;
	readonly adbHomeDir?: string;
	readonly fetchImpl?: typeof fetch;
	readonly runner?: CommandRunner;
	readonly version?: string;
}

export function resolveHostAdbHomeDir(context: PluginContext, explicitDir?: string): string {
	if (explicitDir !== undefined && explicitDir.trim().length > 0) {
		return resolve(explicitDir.trim());
	}
	const binding = context.dependencies?.get<DeviceControlPathsBinding>(
		DEVICE_CONTROL_PATHS_BINDING,
	);
	if (binding?.adbHomeDir !== undefined && binding.adbHomeDir.trim().length > 0) {
		return resolve(binding.adbHomeDir.trim());
	}
	const envDataDir = process.env.TSUKAIMA_DATA_DIR?.trim();
	if (envDataDir !== undefined && envDataDir.length > 0) {
		return resolve(envDataDir, "device-control", "adb");
	}
	return join(homedir(), ".tsukaima", "device-control", "adb");
}

export class HostAdbManager {
	private readonly autopilot: EdgeAutopilotEngine;
	public readonly cli: AdbCliController;
	private readonly context: PluginContext;
	private currentConfig: DeviceControlConfig;
	public readonly driver: AndroidAdbDriver;
	private readonly gateway: DeviceGatewayService;
	private lastReconcileAtMs: number | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private reconcileInFlight: Promise<void> | undefined;
	private readonly savedEndpoints = new Map<string, AdbSavedEndpoint>();
	private started = false;
	private readonly targetIds = new Set<string>();
	private readonly version: string;
	private readonly watchers: EdgeWatcherEngine;

	public constructor(
		context: PluginContext,
		gateway: DeviceGatewayService,
		config: DeviceControlConfig,
		options: HostAdbManagerOptions = {},
	) {
		this.context = context;
		this.gateway = gateway;
		this.currentConfig = config;
		this.version = options.version ?? "0.49.0";

		const adbHomeDir = resolveHostAdbHomeDir(context, options.adbHomeDir);
		this.cli = new AdbCliController({
			...(options.adbBin === undefined ? {} : { adbBin: options.adbBin }),
			adbHomeDir,
			...(options.runner === undefined ? {} : { runner: options.runner }),
		});
		this.driver = new AndroidAdbDriver({ cli: this.cli });

		const resolveDriver = (targetId: string) =>
			this.targetIds.has(targetId) ? this.driver : undefined;

		this.watchers = new EdgeWatcherEngine({
			onTrigger: (spec, detail) => {
				this.gateway.emitLocalNodeEvent(HOST_ADB_NODE_ID, {
					detail,
					event: "watcher.triggered",
					occurredAtMs: Date.now(),
					targetId: spec.targetId,
					watcherId: spec.watcherId,
				});
			},
			resolveDriver,
		});

		this.autopilot = new EdgeAutopilotEngine({
			...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
			onHumanIntervened: (targetId, reason) => {
				this.gateway.emitLocalNodeEvent(HOST_ADB_NODE_ID, {
					cooldownMs: this.currentConfig.yieldCooldownMs,
					event: "human.intervened",
					occurredAtMs: Date.now(),
					reason,
					targetId,
				});
			},
			onStatusChange: (targetId, state, reason) => {
				this.gateway.emitLocalNodeEvent(HOST_ADB_NODE_ID, {
					autopilot: state,
					event: "autopilot.status",
					occurredAtMs: Date.now(),
					...(reason === undefined ? {} : { reason }),
					targetId,
				});
			},
			resolveDriver,
		});

		this.gateway.registerLocalRefreshHook(HOST_ADB_NODE_ID, async () => {
			if (this.isEnabled) await this.reconcile();
		});
	}

	public get isEnabled(): boolean {
		return this.currentConfig.enabled && this.currentConfig.hostAdbEnabled;
	}

	public async start(): Promise<void> {
		await this.loadSavedEndpoints();
		if (!this.isEnabled) {
			await this.stop();
			return;
		}
		if (this.started) return;
		this.started = true;
		this.schedulePoll();
		// Reconnect remembered wireless/emulator endpoints immediately on boot without spawning
		// background adb daemons during ephemeral tests that have zero saved endpoints.
		if (this.savedEndpoints.size > 0) {
			await this.reconcile();
		}
	}

	public async configure(next: DeviceControlConfig): Promise<void> {
		const wasEnabled = this.isEnabled;
		const prevInterval = this.currentConfig.hostAdbPollIntervalMs;
		this.currentConfig = next;
		if (!this.isEnabled) {
			if (wasEnabled) await this.stop();
			return;
		}
		if (!wasEnabled || !this.started) {
			await this.start();
			return;
		}
		if (prevInterval !== next.hostAdbPollIntervalMs) {
			this.schedulePoll();
		}
	}

	public async stop(): Promise<void> {
		this.started = false;
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.watchers.clear();
		await this.autopilot.emergencyStopAll();
		this.targetIds.clear();
		this.gateway.unmountLocalNode(HOST_ADB_NODE_ID);
	}

	public async reconcile(): Promise<void> {
		if (!this.isEnabled) return;
		if (this.reconcileInFlight !== undefined) {
			await this.reconcileInFlight;
			return;
		}
		const run = (async () => {
			try {
				if (this.savedEndpoints.size > 0) {
					await this.reconnectSavedIfNeeded();
				}
				const targets = await this.driver.listTargets();
				this.lastReconcileAtMs = Date.now();
				this.syncMountedTargets(targets);
			} catch (error) {
				this.context.logger.debug("host-adb reconcile skipped", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
		this.reconcileInFlight = run;
		try {
			await run;
		} finally {
			if (this.reconcileInFlight === run) this.reconcileInFlight = undefined;
		}
	}

	public async status(): Promise<AdbHostStatus> {
		if (!this.isEnabled) {
			return {
				available: false,
				devices: [],
				enabled: false,
				keyDir: this.cli.keyDir,
				keyPersisted: this.cli.isKeyPersisted(),
				...(this.lastReconcileAtMs === undefined
					? {}
					: { lastReconcileAtMs: this.lastReconcileAtMs }),
				mdnsAvailable: false,
				mdnsServices: [],
				savedEndpoints: this.listSavedEndpoints(),
			};
		}
		await this.reconcile();
		const probed = await this.cli.probe();
		const devices = probed.devices.map((dev) => ({
			...dev,
			...(this.savedEndpoints.has(dev.serial) ? { saved: true } : {}),
		}));
		return {
			...(probed.adbVersion === undefined ? {} : { adbVersion: probed.adbVersion }),
			available: probed.available,
			devices,
			enabled: true,
			...(probed.error === undefined ? {} : { error: probed.error }),
			keyDir: probed.keyDir,
			keyPersisted: probed.keyPersisted,
			...(this.lastReconcileAtMs === undefined
				? {}
				: { lastReconcileAtMs: this.lastReconcileAtMs }),
			mdnsAvailable: probed.mdnsAvailable,
			mdnsServices: [...probed.mdnsServices],
			savedEndpoints: this.listSavedEndpoints(),
		};
	}

	public async pair(rawInput: unknown): Promise<AdbPairResult> {
		this.assertEnabled();
		const input = adbPairInputSchema.parse(rawInput ?? {});
		const pairedRes = await this.cli.pair(input.endpoint, input.pairingCode);
		await this.audit("adb.pair", pairedRes.paired ? "ok" : "failed", pairedRes.endpoint);

		let connected: boolean | undefined;
		let connectMessage: string | undefined;
		if (pairedRes.paired && input.connectEndpoint !== undefined) {
			const conn = await this.cli.connect(input.connectEndpoint);
			connected = conn.connected;
			connectMessage = conn.message;
			if (conn.connected && input.remember) {
				await this.upsertSavedEndpoint(conn.endpoint, input.label, undefined);
			}
			await this.audit("adb.connect", conn.connected ? "ok" : "failed", conn.endpoint);
		}

		const nextStatus = await this.status();
		return {
			...(connectMessage === undefined ? {} : { connectMessage }),
			...(connected === undefined ? {} : { connected }),
			message: pairedRes.message,
			paired: pairedRes.paired,
			status: nextStatus,
		};
	}

	public async connect(rawInput: unknown): Promise<AdbConnectResult> {
		this.assertEnabled();
		const input = adbConnectInputSchema.parse(rawInput ?? {});
		const conn = await this.cli.connect(input.endpoint);
		if (input.remember) {
			await this.upsertSavedEndpoint(
				conn.endpoint,
				input.label,
				conn.connected ? undefined : conn.message,
			);
		}
		await this.audit("adb.connect", conn.connected ? "ok" : "failed", conn.endpoint);
		const nextStatus = await this.status();
		return {
			connected: conn.connected,
			endpoint: conn.endpoint,
			message: conn.message,
			status: nextStatus,
		};
	}

	public async disconnect(rawInput: unknown): Promise<AdbDisconnectResult> {
		this.assertEnabled();
		const input = adbDisconnectInputSchema.parse(rawInput ?? {});
		const disc = await this.cli.disconnect(input.endpoint);
		if (input.forget && this.savedEndpoints.delete(disc.endpoint)) {
			await this.persistSavedEndpoints();
		}
		await this.audit("adb.disconnect", disc.disconnected ? "ok" : "failed", disc.endpoint);
		const nextStatus = await this.status();
		return {
			disconnected: disc.disconnected,
			endpoint: disc.endpoint,
			message: disc.message,
			status: nextStatus,
		};
	}

	private assertEnabled(): void {
		if (!this.isEnabled) {
			throw new Error("Built-in Host ADB is disabled in device-control plugin settings");
		}
	}

	private schedulePoll(): void {
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (!this.isEnabled) return;
		this.pollTimer = setInterval(() => {
			void this.reconcile();
		}, this.currentConfig.hostAdbPollIntervalMs);
		this.pollTimer.unref?.();
	}

	private listSavedEndpoints(): AdbSavedEndpoint[] {
		return Array.from(this.savedEndpoints.values()).toSorted((a, b) => a.addedAtMs - b.addedAtMs);
	}

	private async reconnectSavedIfNeeded(): Promise<void> {
		const res = await this.cli.run(["devices", "-l"], { timeoutMs: 4_000 });
		if (res.exitCode !== 0) return;
		const out = new TextDecoder().decode(res.stdout);
		let dirty = false;
		for (const [endpoint, saved] of Array.from(this.savedEndpoints.entries())) {
			const escaped = endpoint.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
			const onlineMatch = new RegExp(`^\\s*${escaped}\\s+device\\b`, "mu").test(out);
			if (onlineMatch) {
				if (saved.lastError !== undefined) {
					const { lastError: _dropped, ...clean } = saved;
					this.savedEndpoints.set(endpoint, { ...clean, lastConnectedAtMs: Date.now() });
					dirty = true;
				}
				continue;
			}
			// If offline or missing (but not waiting on user 'unauthorized' prompt), heal automatically.
			const unauthorized = new RegExp(`^\\s*${escaped}\\s+unauthorized\\b`, "mu").test(out);
			if (unauthorized) continue;

			const attempt = await this.cli.connect(endpoint);
			if (attempt.connected) {
				const { lastError: _oldErr, ...rest } = saved;
				this.savedEndpoints.set(endpoint, { ...rest, lastConnectedAtMs: Date.now() });
				dirty = true;
			} else if (saved.lastError !== attempt.message) {
				this.savedEndpoints.set(endpoint, { ...saved, lastError: attempt.message });
				dirty = true;
			}
		}
		if (dirty) await this.persistSavedEndpoints();
	}

	private syncMountedTargets(rawTargets: readonly DeviceTargetDescriptor[]): void {
		this.targetIds.clear();
		const decorated: DeviceTargetDescriptor[] = [];
		for (const target of rawTargets) {
			this.targetIds.add(target.targetId);
			const serial = target.targetId.startsWith("android:")
				? target.targetId.slice("android:".length)
				: target.targetId;
			const saved = this.savedEndpoints.get(serial);
			const auto = this.autopilot.status(target.targetId);
			decorated.push({
				...target,
				...(auto.active ? { autopilot: auto } : {}),
				...(saved?.label !== undefined ? { label: `${saved.label} (${serial})` } : {}),
			});
		}
		if (decorated.length === 0) {
			this.gateway.unmountLocalNode(HOST_ADB_NODE_ID);
			return;
		}
		this.gateway.mountLocalNode({
			handler: (payload) => this.executeLocalCommand(payload),
			hostname: osHostname(),
			nodeId: HOST_ADB_NODE_ID,
			nodeName: "Built-in Host ADB",
			targets: decorated,
			version: this.version,
		});
	}

	private async executeLocalCommand(commandPayload: DeviceHostCommandPayload): Promise<unknown> {
		switch (commandPayload.command) {
			case "observe":
				return await this.driver.observe(commandPayload.options);
			case "act":
				return await executeMicroMacro({
					driver: this.driver,
					onHumanIntervened: (reason) => {
						this.gateway.emitLocalNodeEvent(HOST_ADB_NODE_ID, {
							cooldownMs: this.currentConfig.yieldCooldownMs,
							event: "human.intervened",
							occurredAtMs: Date.now(),
							reason,
							targetId: commandPayload.request.targetId,
						});
					},
					request: commandPayload.request,
				});
			case "watch.upsert":
				this.watchers.upsert(commandPayload.watcher);
				return { ok: true, watcherId: commandPayload.watcher.watcherId };
			case "watch.remove":
				return { removed: this.watchers.remove(commandPayload.watcherId) };
			case "action_policy":
			case "autopilot": {
				const req = commandPayload.request;
				if (req.action === "emergency_stop") {
					await this.autopilot.emergencyStopAll(req.targetId);
					return { active: false };
				}
				if (req.targetId === undefined) throw new Error("target_id_required");
				if (req.action === "status") return this.autopilot.status(req.targetId);
				if (req.action === "stop")
					return await this.autopilot.stop(req.targetId, "stopped", req.executionId);
				return this.autopilot.start(req);
			}
			case "emergency_stop":
				if (commandPayload.clearWatchers === true) {
					this.watchers.clear(commandPayload.targetId);
				}
				await this.autopilot.emergencyStopAll(commandPayload.targetId);
				return { ok: true };
		}
	}

	private async upsertSavedEndpoint(
		endpoint: string,
		label: string | undefined,
		lastError: string | undefined,
	): Promise<void> {
		const existing = this.savedEndpoints.get(endpoint);
		const now = Date.now();
		const effectiveLabel = label?.trim() || existing?.label;
		this.savedEndpoints.set(endpoint, {
			addedAtMs: existing?.addedAtMs ?? now,
			endpoint,
			...(effectiveLabel === undefined ? {} : { label: effectiveLabel }),
			...(lastError === undefined
				? { lastConnectedAtMs: now }
				: existing?.lastConnectedAtMs === undefined
					? { lastError }
					: { lastConnectedAtMs: existing.lastConnectedAtMs, lastError }),
		});
		await this.persistSavedEndpoints();
	}

	private async loadSavedEndpoints(): Promise<void> {
		const store = this.context.storage?.global;
		if (store === undefined) return;
		try {
			const raw = await store.get<unknown>(SAVED_ENDPOINTS_STORAGE_KEY);
			const parsed = savedEndpointsArraySchema.safeParse(raw);
			if (!parsed.success) return;
			this.savedEndpoints.clear();
			for (const entry of parsed.data) {
				this.savedEndpoints.set(entry.endpoint, entry);
			}
		} catch {}
	}

	private async persistSavedEndpoints(): Promise<void> {
		const store = this.context.storage?.global;
		if (store === undefined) return;
		try {
			await store.set(SAVED_ENDPOINTS_STORAGE_KEY, this.listSavedEndpoints());
		} catch {}
	}

	private async audit(
		action: string,
		result: "ok" | "denied" | "failed",
		targetId: string,
	): Promise<void> {
		try {
			await this.context.audit?.record({
				action: `${DEVICE_CONTROL_PLUGIN_ID}.${action}`,
				actorId: "webui-admin",
				actorKind: "user",
				result,
				targetId,
				targetKind: "device",
			});
		} catch {}
	}
}
