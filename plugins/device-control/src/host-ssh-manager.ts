import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	deriveSshHostId,
	sshConnectInputSchema,
	sshDisconnectInputSchema,
	sshSavedHostSchema,
	sshWaydroidActionInputSchema,
	type DeviceHostCommandPayload,
	type DeviceSshAgentManageResult,
	type DeviceTargetDescriptor,
	type SshConnectionState,
	type SshConnectResult,
	type SshDisconnectResult,
	type SshHostStatus,
	type SshSavedHost,
	type SshTrackedHostEntry,
	type SshWaydroidActionResult,
	type WaydroidContainerStatus,
} from "@tsukaima/contracts";
import {
	AndroidAdbDriver,
	EdgeAutopilotEngine,
	EdgeWatcherEngine,
	executeMicroMacro,
	LinuxDesktopDriver,
	SshCommandRunner,
	SshKeyManager,
	type CommandRunner,
	type DeviceDriver,
} from "@tsukaima/device-node";
import type { PluginContext } from "@tsukaima/sdk";
import { z } from "zod";
import type { DeviceControlConfig } from "./config.ts";
import type { DeviceControlPathsBinding } from "./host-adb-manager.ts";
import {
	DEVICE_CONTROL_PATHS_BINDING,
	DEVICE_CONTROL_PLUGIN_ID,
	HOST_SSH_NODE_PREFIX,
} from "./manifest.ts";
import { executeSshAgentManage, resolveSshAgentHostId } from "./host-ssh-agent-bootstrap.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

const SAVED_SSH_HOSTS_STORAGE_KEY = "ssh.savedHosts";
const savedHostsArraySchema = z.array(sshSavedHostSchema);

export interface HostSshManagerOptions {
	readonly controlDir?: string;
	readonly fetchImpl?: typeof fetch;
	readonly runner?: CommandRunner;
	readonly sshBin?: string;
	readonly sshHomeDir?: string;
	readonly sshKeygenBin?: string;
	readonly version?: string;
}

export function resolveHostSshHomeDir(context: PluginContext, explicitDir?: string): string {
	if (explicitDir !== undefined && explicitDir.trim().length > 0) {
		return resolve(explicitDir.trim());
	}
	const binding = context.dependencies?.get<DeviceControlPathsBinding>(
		DEVICE_CONTROL_PATHS_BINDING,
	);
	if (binding?.sshHomeDir !== undefined && binding.sshHomeDir.trim().length > 0) {
		return resolve(binding.sshHomeDir.trim());
	}
	const envDataDir = process.env.TSUKAIMA_DATA_DIR?.trim();
	if (envDataDir !== undefined && envDataDir.length > 0) {
		return resolve(envDataDir, "device-control", "ssh");
	}
	return join(homedir(), ".tsukaima", "device-control", "ssh");
}

interface ManagedSshHostRuntime {
	readonly adbDriver: AndroidAdbDriver;
	androidTargets: string[];
	readonly autopilot: EdgeAutopilotEngine;
	connected: boolean;
	desktopDisplay?: string | undefined;
	desktopSession?: "wayland" | "x11" | "headless" | undefined;
	readonly driverByTarget: Map<string, DeviceDriver>;
	host: SshSavedHost;
	readonly linuxDriver: LinuxDesktopDriver;
	linuxTargetId?: string | undefined;
	readonly nodeId: string;
	remoteHostname?: string | undefined;
	saved: boolean;
	readonly sshRunner: SshCommandRunner;
	state: SshConnectionState;
	readonly watchers: EdgeWatcherEngine;
	waydroid?: WaydroidContainerStatus | undefined;
}

export class HostSshManager {
	private readonly context: PluginContext;
	private currentConfig: DeviceControlConfig;
	private readonly gateway: DeviceGatewayService;
	public readonly keyManager: SshKeyManager;
	private lastReconcileAtMs: number | undefined;
	private readonly options: HostSshManagerOptions;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private reconcileInFlight: Promise<void> | undefined;
	private readonly runtimes = new Map<string, ManagedSshHostRuntime>();
	private readonly savedHosts = new Map<string, SshSavedHost>();
	private started = false;
	private readonly version: string;

	public constructor(
		context: PluginContext,
		gateway: DeviceGatewayService,
		config: DeviceControlConfig,
		options: HostSshManagerOptions = {},
	) {
		this.context = context;
		this.gateway = gateway;
		this.currentConfig = config;
		this.options = options;
		this.version = options.version ?? "0.49.5";

		const sshHomeDir = resolveHostSshHomeDir(context, options.sshHomeDir);
		this.keyManager = new SshKeyManager({
			...(options.runner === undefined ? {} : { runner: options.runner }),
			...(options.sshBin === undefined ? {} : { sshBin: options.sshBin }),
			sshHomeDir,
			...(options.sshKeygenBin === undefined ? {} : { sshKeygenBin: options.sshKeygenBin }),
		});

		this.gateway.registerLocalRefreshHook("host-ssh", async () => {
			if (this.isEnabled && (this.savedHosts.size > 0 || this.runtimes.size > 0)) {
				await this.reconcileAll();
			}
		});
	}

	public get isEnabled(): boolean {
		return this.currentConfig.enabled && this.currentConfig.hostSshEnabled;
	}

	public async start(): Promise<void> {
		await this.loadSavedHosts();
		if (!this.isEnabled) {
			await this.stop();
			return;
		}
		if (this.started) return;
		this.started = true;
		for (const host of this.savedHosts.values()) {
			this.ensureRuntime(host, true);
		}
		this.schedulePoll();
		if (this.savedHosts.size > 0) {
			await this.reconcileAll();
		}
	}

	public async configure(next: DeviceControlConfig): Promise<void> {
		const prevEnabled = this.isEnabled;
		const prevInterval = this.currentConfig.hostSshPollIntervalMs;
		this.currentConfig = next;
		if (!this.isEnabled) {
			await this.stop();
			return;
		}
		if (!prevEnabled) {
			await this.start();
			return;
		}
		if (prevInterval !== next.hostSshPollIntervalMs) {
			this.schedulePoll();
		}
	}

	public async stop(): Promise<void> {
		this.started = false;
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		for (const rt of this.runtimes.values()) {
			await this.teardownRuntime(rt, true);
		}
		this.runtimes.clear();
	}

	private schedulePoll(): void {
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (!this.started || !this.isEnabled) return;
		this.pollTimer = setInterval(() => {
			if (this.savedHosts.size > 0 || this.runtimes.size > 0) {
				void this.reconcileAll().catch(() => undefined);
			}
		}, this.currentConfig.hostSshPollIntervalMs);
		this.pollTimer.unref?.();
	}

	private ensureRuntime(host: SshSavedHost, saved: boolean): ManagedSshHostRuntime {
		const existing = this.runtimes.get(host.hostId);
		if (
			existing !== undefined &&
			existing.host.endpoint === host.endpoint &&
			existing.host.username === host.username &&
			existing.host.hostKeyPolicy === host.hostKeyPolicy
		) {
			existing.host = host;
			existing.saved = saved;
			return existing;
		}
		if (existing !== undefined) {
			void this.teardownRuntime(existing, true).catch(() => undefined);
		}

		const nodeId = `${HOST_SSH_NODE_PREFIX}${host.hostId}`;
		const sshRunner = new SshCommandRunner({
			...(this.options.controlDir === undefined ? {} : { controlDir: this.options.controlDir }),
			endpoint: host.endpoint,
			hostKeyPolicy: host.hostKeyPolicy,
			keyManager: this.keyManager,
			...(this.options.runner === undefined ? {} : { runner: this.options.runner }),
			username: host.username,
		});
		const hostTitle = host.label ?? host.hostId;
		const linuxTargetId = `linux:${host.hostId}`;
		const linuxDriver = new LinuxDesktopDriver({
			allowHeadlessTarget: true,
			hostLabel: hostTitle,
			includeShellCapability: true,
			remote: true,
			runner: sshRunner,
			targetId: linuxTargetId,
		});
		const adbDriver = new AndroidAdbDriver({
			labelPrefix: `Waydroid/ADB @ ${hostTitle}`,
			runner: sshRunner,
			targetIdPrefix: `android:${host.hostId}:`,
		});

		const driverByTarget = new Map<string, DeviceDriver>();
		const resolveDriver = (targetId: string) => driverByTarget.get(targetId);

		const watchers = new EdgeWatcherEngine({
			onTrigger: (spec, detail) => {
				this.gateway.emitLocalNodeEvent(nodeId, {
					detail,
					event: "watcher.triggered",
					occurredAtMs: Date.now(),
					targetId: spec.targetId,
					watcherId: spec.watcherId,
				});
			},
			resolveDriver,
		});

		const autopilot = new EdgeAutopilotEngine({
			...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
			onHumanIntervened: (targetId, reason) => {
				this.gateway.emitLocalNodeEvent(nodeId, {
					cooldownMs: this.currentConfig.yieldCooldownMs,
					event: "human.intervened",
					occurredAtMs: Date.now(),
					reason,
					targetId,
				});
			},
			onStatusChange: (targetId, state, reason) => {
				this.gateway.emitLocalNodeEvent(nodeId, {
					autopilot: state,
					event: "autopilot.status",
					occurredAtMs: Date.now(),
					...(reason === undefined ? {} : { reason }),
					targetId,
				});
			},
			resolveDriver,
		});

		const rt: ManagedSshHostRuntime = {
			adbDriver,
			androidTargets: [],
			autopilot,
			connected: false,
			driverByTarget,
			host,
			linuxDriver,
			nodeId,
			saved,
			sshRunner,
			state: "disconnected",
			watchers,
		};
		this.runtimes.set(host.hostId, rt);
		return rt;
	}

	private async teardownRuntime(rt: ManagedSshHostRuntime, closeSshMaster: boolean): Promise<void> {
		rt.watchers.clear();
		await rt.autopilot.emergencyStopAll();
		await rt.linuxDriver.releaseAllInputs().catch(() => undefined);
		await rt.linuxDriver.close().catch(() => undefined);
		rt.driverByTarget.clear();
		rt.connected = false;
		rt.state = "disconnected";
		this.gateway.unmountLocalNode(rt.nodeId);
		if (closeSshMaster) {
			await rt.sshRunner.closeMaster();
		}
	}

	public async reconcileAll(): Promise<void> {
		if (this.reconcileInFlight !== undefined) {
			return await this.reconcileInFlight;
		}
		const run = this.doReconcileAll().finally(() => {
			this.reconcileInFlight = undefined;
		});
		this.reconcileInFlight = run;
		return await run;
	}

	private async doReconcileAll(): Promise<void> {
		if (!this.isEnabled) return;
		for (const host of this.savedHosts.values()) {
			this.ensureRuntime(host, true);
		}
		await Promise.allSettled(Array.from(this.runtimes.values(), (rt) => this.reconcileRuntime(rt)));
		this.lastReconcileAtMs = Date.now();
	}

	private async reconcileRuntime(rt: ManagedSshHostRuntime): Promise<boolean> {
		const wasConnected = rt.connected;
		const prevError = rt.host.lastError;
		const conn = await rt.sshRunner.probeConnection();
		if (!conn.connected) {
			rt.connected = false;
			rt.state = conn.state;
			rt.host = {
				...rt.host,
				...(conn.error === undefined ? {} : { lastError: conn.error }),
			};
			if (rt.saved && prevError !== rt.host.lastError) {
				this.savedHosts.set(rt.host.hostId, rt.host);
				await this.persistSavedHosts();
			}
			await this.teardownRuntime(rt, false);
			rt.state = conn.state;
			return false;
		}

		const [linuxTargets, waydroidStatus] = await Promise.all([
			rt.linuxDriver.listTargets(),
			rt.host.discoverWaydroid ? rt.sshRunner.probeWaydroid(true) : Promise.resolve(undefined),
		]);
		const androidTargets = rt.host.discoverWaydroid ? await rt.adbDriver.listTargets() : [];

		rt.driverByTarget.clear();
		const mergedTargets: DeviceTargetDescriptor[] = [];
		for (const t of linuxTargets) {
			rt.driverByTarget.set(t.targetId, rt.linuxDriver);
			const ap = rt.autopilot.status(t.targetId);
			mergedTargets.push({ ...t, ...(ap.active ? { autopilot: ap } : {}) });
		}
		for (const t of androidTargets) {
			rt.driverByTarget.set(t.targetId, rt.adbDriver);
			const ap = rt.autopilot.status(t.targetId);
			mergedTargets.push({ ...t, ...(ap.active ? { autopilot: ap } : {}) });
		}

		const now = Date.now();
		const sessionInfo = rt.linuxDriver.currentSession;
		rt.connected = true;
		rt.state = "connected";
		rt.remoteHostname = conn.remoteHostname;
		rt.desktopSession = sessionInfo?.kind;
		rt.desktopDisplay = sessionInfo?.display;
		rt.linuxTargetId = linuxTargets[0]?.targetId;
		rt.androidTargets = androidTargets.map((t) => t.targetId);
		rt.waydroid = waydroidStatus;
		const shouldPersistConnected =
			!wasConnected || rt.host.lastConnectedAtMs === undefined || prevError !== undefined;
		if (shouldPersistConnected) {
			const { lastError: _cleared, ...cleanHost } = rt.host;
			rt.host = {
				...cleanHost,
				lastConnectedAtMs: now,
			};
			if (rt.saved) {
				this.savedHosts.set(rt.host.hostId, rt.host);
				await this.persistSavedHosts();
			}
		}

		const title = rt.host.label ?? rt.host.hostId;
		this.gateway.mountLocalNode({
			handler: (payload) => this.executeCommand(rt, payload),
			hostname: conn.remoteHostname ?? rt.sshRunner.bareHost,
			nodeId: rt.nodeId,
			nodeName: `Built-in Linux SSH (${title})`,
			targets: mergedTargets,
			version: this.version,
		});
		return true;
	}

	private async executeCommand(
		rt: ManagedSshHostRuntime,
		payload: DeviceHostCommandPayload,
	): Promise<unknown> {
		switch (payload.command) {
			case "observe": {
				const driver = rt.driverByTarget.get(payload.options.targetId);
				if (driver === undefined) throw new Error(`target_not_found:${payload.options.targetId}`);
				return await driver.observe(payload.options);
			}
			case "act": {
				const driver = rt.driverByTarget.get(payload.request.targetId);
				if (driver === undefined) throw new Error(`target_not_found:${payload.request.targetId}`);
				return await executeMicroMacro({
					driver,
					onHumanIntervened: (reason) => {
						this.gateway.emitLocalNodeEvent(rt.nodeId, {
							cooldownMs: this.currentConfig.yieldCooldownMs,
							event: "human.intervened",
							occurredAtMs: Date.now(),
							reason,
							targetId: payload.request.targetId,
						});
					},
					request: payload.request,
				});
			}
			case "exec": {
				if (!this.currentConfig.allowRemoteShell) {
					throw new Error("remote_shell_disabled");
				}
				if (payload.request.targetId !== `linux:${rt.host.hostId}`) {
					throw new Error(`target_missing_shell_capability:${payload.request.targetId}`);
				}
				return await rt.sshRunner.execShell({
					background: payload.request.background,
					command: payload.request.command,
					...(payload.request.cwd === undefined ? {} : { cwd: payload.request.cwd }),
					...(payload.request.env === undefined ? {} : { env: payload.request.env }),
					...(payload.request.stdin === undefined ? {} : { stdin: payload.request.stdin }),
					targetId: payload.request.targetId,
					timeoutMs: payload.request.timeoutMs,
				});
			}
			case "watch.upsert": {
				if (!rt.driverByTarget.has(payload.watcher.targetId)) {
					throw new Error(`target_not_found:${payload.watcher.targetId}`);
				}
				rt.watchers.upsert(payload.watcher);
				return { ok: true, watcherId: payload.watcher.watcherId };
			}
			case "watch.remove":
				return { removed: rt.watchers.remove(payload.watcherId) };
			case "action_policy":
			case "autopilot": {
				const req = payload.request;
				if (req.action === "emergency_stop") {
					await rt.autopilot.emergencyStopAll(req.targetId);
					return { active: false };
				}
				if (req.targetId === undefined) throw new Error("target_id_required");
				if (!rt.driverByTarget.has(req.targetId)) {
					throw new Error(`target_not_found:${req.targetId}`);
				}
				if (req.action === "status") return rt.autopilot.status(req.targetId);
				if (req.action === "stop")
					return await rt.autopilot.stop(req.targetId, "stopped", req.executionId);
				return rt.autopilot.start(req);
			}
			case "emergency_stop":
				if (payload.clearWatchers === true) {
					rt.watchers.clear(payload.targetId);
				}
				await rt.autopilot.emergencyStopAll(payload.targetId);
				await rt.linuxDriver.releaseAllInputs(payload.targetId);
				return { ok: true };
		}
	}

	private buildTrackedHostsList(): SshTrackedHostEntry[] {
		const entries: SshTrackedHostEntry[] = [];
		const seen = new Set<string>();
		for (const rt of this.runtimes.values()) {
			seen.add(rt.host.hostId);
			entries.push({
				...rt.host,
				androidTargets: [...rt.androidTargets],
				connected: rt.connected,
				...(rt.desktopDisplay === undefined ? {} : { desktopDisplay: rt.desktopDisplay }),
				...(rt.desktopSession === undefined ? {} : { desktopSession: rt.desktopSession }),
				...(rt.linuxTargetId === undefined ? {} : { linuxTargetId: rt.linuxTargetId }),
				...(rt.remoteHostname === undefined ? {} : { remoteHostname: rt.remoteHostname }),
				saved: rt.saved,
				state: rt.state,
				...(rt.waydroid === undefined ? {} : { waydroid: rt.waydroid }),
			});
		}
		for (const saved of this.savedHosts.values()) {
			if (seen.has(saved.hostId)) continue;
			entries.push({
				...saved,
				androidTargets: [],
				connected: false,
				saved: true,
				state: "disconnected",
			});
		}
		return entries.toSorted((a, b) => a.addedAtMs - b.addedAtMs);
	}

	public async status(reconcileFirst = true): Promise<SshHostStatus> {
		const clientProbe = await this.keyManager.probeClient();
		if (reconcileFirst && this.isEnabled && clientProbe.available) {
			if (this.savedHosts.size > 0 || this.runtimes.size > 0) {
				await this.reconcileAll();
			}
		}
		return {
			allowRemoteShell: this.currentConfig.allowRemoteShell,
			available: clientProbe.available,
			enabled: this.isEnabled,
			...(clientProbe.error === undefined ? {} : { error: clientProbe.error }),
			hosts: this.buildTrackedHostsList(),
			keyDir: this.keyManager.homeDir,
			keyPersisted: clientProbe.keyPersisted,
			knownHostsPath: this.keyManager.knownHostsPath,
			...(this.lastReconcileAtMs === undefined
				? {}
				: { lastReconcileAtMs: this.lastReconcileAtMs }),
			...(clientProbe.publicKey === undefined ? {} : { publicKey: clientProbe.publicKey }),
			...(clientProbe.sshVersion === undefined ? {} : { sshVersion: clientProbe.sshVersion }),
		};
	}

	public async connect(rawInput: unknown): Promise<SshConnectResult> {
		if (!this.isEnabled) {
			throw new Error("Built-in Host Linux SSH bridge is disabled in plugin settings");
		}
		const input = sshConnectInputSchema.parse(rawInput);
		const hostId = input.hostId ?? deriveSshHostId(input.endpoint, input.username);
		const existing = this.savedHosts.get(hostId);
		const now = Date.now();
		const hostRecord: SshSavedHost = {
			addedAtMs: existing?.addedAtMs ?? now,
			discoverWaydroid: input.discoverWaydroid,
			endpoint: input.endpoint,
			hostId,
			hostKeyPolicy: input.hostKeyPolicy,
			...(input.label !== undefined
				? { label: input.label }
				: existing?.label !== undefined
					? { label: existing.label }
					: {}),
			username: input.username,
		};

		if (input.remember) {
			this.savedHosts.set(hostId, hostRecord);
			await this.persistSavedHosts();
		}
		const rt = this.ensureRuntime(hostRecord, input.remember || this.savedHosts.has(hostId));
		const connected = await this.reconcileRuntime(rt);
		this.lastReconcileAtMs = Date.now();
		await this.audit("ssh.connect", connected ? "ok" : "failed", hostId);

		const message = connected
			? `Connected to ${input.username}@${input.endpoint} (${rt.desktopSession ?? "linux"}${rt.androidTargets.length > 0 ? `, ${rt.androidTargets.length} Waydroid/ADB target(s)` : ""})`
			: (rt.host.lastError ?? `Failed to connect to ${input.username}@${input.endpoint}`);

		return {
			connected,
			endpoint: input.endpoint,
			hostId,
			message,
			status: await this.status(false),
			username: input.username,
		};
	}

	public async disconnect(rawInput: unknown): Promise<SshDisconnectResult> {
		const input = sshDisconnectInputSchema.parse(rawInput);
		const rt = this.runtimes.get(input.hostId);
		if (rt !== undefined) {
			await this.teardownRuntime(rt, true);
			if (input.forget || !rt.saved) {
				this.runtimes.delete(input.hostId);
			}
		}
		if (input.forget) {
			this.savedHosts.delete(input.hostId);
			await this.persistSavedHosts();
		}
		await this.audit("ssh.disconnect", "ok", input.hostId);
		return {
			disconnected: true,
			hostId: input.hostId,
			message: input.forget
				? `Disconnected and forgot Linux SSH host ${input.hostId}.`
				: `Disconnected Linux SSH host ${input.hostId}.`,
			status: await this.status(false),
		};
	}

	private requireEnabledRuntime(hostId: string): ManagedSshHostRuntime {
		if (!this.isEnabled)
			throw new Error("Built-in Host Linux SSH bridge is disabled in plugin settings");
		const saved = this.savedHosts.get(hostId);
		const rt = this.runtimes.get(hostId) ?? (saved ? this.ensureRuntime(saved, true) : undefined);
		if (rt === undefined) throw new Error(`Unknown Linux SSH host: ${hostId}`);
		return rt;
	}

	public async waydroid(rawInput: unknown): Promise<SshWaydroidActionResult> {
		const input = sshWaydroidActionInputSchema.parse(rawInput);
		const rt = this.requireEnabledRuntime(input.hostId);
		const outcome = await rt.sshRunner.manageWaydroid(input.action);
		await this.reconcileRuntime(rt);
		this.lastReconcileAtMs = Date.now();
		await this.audit("ssh.waydroid", outcome.ok ? "ok" : "failed", input.hostId);
		return {
			action: input.action,
			hostId: input.hostId,
			message: outcome.message,
			ok: outcome.ok,
			status: await this.status(false),
			waydroid: rt.waydroid ?? outcome.waydroid,
		};
	}

	public async manageNativeAgent(
		rawInput: unknown,
		ctx = this.context,
	): Promise<DeviceSshAgentManageResult> {
		const rt = this.requireEnabledRuntime(resolveSshAgentHostId(rawInput));
		const res = await executeSshAgentManage({
			context: ctx,
			gateway: this.gateway,
			hostId: rt.host.hostId,
			hostLabel: rt.host.label,
			rawInput,
			sshRunner: rt.sshRunner,
		});
		await this.audit("ssh.agent", res.ok ? "ok" : "failed", res.targetId);
		return res;
	}

	private async loadSavedHosts(): Promise<void> {
		const store = this.context.storage?.global;
		if (store === undefined) return;
		try {
			const raw = await store.get<unknown>(SAVED_SSH_HOSTS_STORAGE_KEY);
			const parsed = savedHostsArraySchema.safeParse(raw);
			if (!parsed.success) return;
			this.savedHosts.clear();
			for (const entry of parsed.data) {
				this.savedHosts.set(entry.hostId, entry);
			}
		} catch {}
	}

	private async persistSavedHosts(): Promise<void> {
		const store = this.context.storage?.global;
		if (store === undefined) return;
		try {
			await store.set(
				SAVED_SSH_HOSTS_STORAGE_KEY,
				Array.from(this.savedHosts.values()).toSorted((a, b) => a.addedAtMs - b.addedAtMs),
			);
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
