import { hostname as osHostname } from "node:os";
import {
	DEVICE_EXEC_OUTPUT_MAX_CHARS,
	deviceHostEnvelopeSchema,
	type DeviceExecResult,
	type DeviceHostCommandPayload,
	type DeviceNodeEnvelope,
	type DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import { EdgeAutopilotEngine } from "./autopilot-loop.ts";
import {
	createBunCommandRunner,
	decodeUtf8,
	type CommandRunner,
	type DeviceDriver,
} from "./drivers/types.ts";
import { executeMicroMacro } from "./macro-runner.ts";
import { EdgeWatcherEngine } from "./watcher-engine.ts";

export interface DeviceNodeClientOptions {
	/** Append ?access_token=... only when a proxy strips Authorization headers (default: false). */
	readonly allowQueryTokenFallback?: boolean;
	readonly allowShellExec?: boolean;
	readonly authToken?: string;
	readonly defaultVlaBackendUrl?: string;
	readonly defaultVlaModel?: string;
	readonly drivers: readonly DeviceDriver[];
	readonly fetchImpl?: typeof fetch;
	readonly gatewayUrl: string;
	readonly nodeId: string;
	readonly nodeName?: string;
	readonly reconnectDelayMs?: number;
	readonly shellRunner?: CommandRunner;
	readonly version?: string;
	readonly yieldCooldownMs?: number;
}

export class DeviceNodeClient {
	private readonly autopilot: EdgeAutopilotEngine;
	private closed = false;
	private readonly driverByTarget = new Map<string, DeviceDriver>();
	private readonly drivers: readonly DeviceDriver[];
	private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	private readonly options: DeviceNodeClientOptions;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly shellRunner: CommandRunner;
	private socket: WebSocket | undefined;
	private readonly watchers: EdgeWatcherEngine;

	public constructor(options: DeviceNodeClientOptions) {
		this.options = options;
		this.drivers = options.drivers;
		this.shellRunner = options.shellRunner ?? createBunCommandRunner();
		const resolveDriver = (targetId: string) => this.driverByTarget.get(targetId);

		this.watchers = new EdgeWatcherEngine({
			onTrigger: (spec, detail) => {
				this.send({
					nodeId: this.options.nodeId,
					payload: {
						detail,
						event: "watcher.triggered",
						occurredAtMs: Date.now(),
						...(spec.goalId === undefined ? {} : { goalId: spec.goalId }),
						targetId: spec.targetId,
						watcherId: spec.watcherId,
					},
					type: "node.event",
				});
			},
			resolveDriver,
		});

		this.autopilot = new EdgeAutopilotEngine({
			...(options.defaultVlaBackendUrl === undefined
				? {}
				: { defaultBackendUrl: options.defaultVlaBackendUrl }),
			...(options.defaultVlaModel === undefined ? {} : { defaultModel: options.defaultVlaModel }),
			...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
			onHumanIntervened: (targetId, reason) => {
				this.emitHumanIntervention(targetId, reason);
			},
			onStatusChange: (targetId, state, reason) => {
				this.send({
					nodeId: this.options.nodeId,
					payload: {
						autopilot: state,
						event: "autopilot.status",
						occurredAtMs: Date.now(),
						...(reason === undefined ? {} : { reason }),
						targetId,
					},
					type: "node.event",
				});
			},
			resolveDriver,
		});
	}

	public async connect(): Promise<void> {
		this.closed = false;
		const targets = await this.discoverTargets();
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const url = new URL(this.options.gatewayUrl);
			const hasToken = this.options.authToken !== undefined && this.options.authToken.length > 0;
			if (hasToken && this.options.allowQueryTokenFallback === true) {
				url.searchParams.set("access_token", this.options.authToken!);
			}
			const wsInit = hasToken
				? ({
						headers: { Authorization: `Bearer ${this.options.authToken!}` },
					} as unknown as string[])
				: undefined;
			const ws = new WebSocket(url.toString(), wsInit);
			this.socket = ws;

			ws.addEventListener("open", () => {
				this.send({
					hostname: osHostname(),
					nodeId: this.options.nodeId,
					nodeName: this.options.nodeName ?? this.options.nodeId,
					targets,
					type: "node.hello",
					version: this.options.version ?? "0.49.5",
				});
			});

			ws.addEventListener("message", (event) => {
				const raw = typeof event.data === "string" ? event.data : String(event.data);
				let parsedJson: unknown;
				try {
					parsedJson = JSON.parse(raw);
				} catch {
					return;
				}
				const checked = deviceHostEnvelopeSchema.safeParse(parsedJson);
				if (!checked.success) return;
				const envelope = checked.data;
				if (envelope.type === "host.welcome") {
					this.startHeartbeat(envelope.heartbeatIntervalMs);
					if (!settled) {
						settled = true;
						resolve();
					}
					return;
				}
				if (envelope.type === "host.command") {
					void this.handleCommand(envelope.requestId, envelope.payload);
				}
			});

			ws.addEventListener("error", () => {
				if (!settled) {
					settled = true;
					reject(new Error("device-node websocket connection failed"));
				}
			});

			ws.addEventListener("close", () => {
				this.clearHeartbeat();
				if (!settled) {
					settled = true;
					reject(new Error("device-node websocket closed before welcome"));
					return;
				}
				if (!this.closed && (this.options.reconnectDelayMs ?? 0) > 0) {
					this.reconnectTimer = setTimeout(() => {
						void this.connect().catch(() => undefined);
					}, this.options.reconnectDelayMs);
				}
			});
		});
	}

	public async close(): Promise<void> {
		this.closed = true;
		if (this.reconnectTimer !== undefined) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		this.clearHeartbeat();
		this.watchers.clear();
		await this.autopilot.emergencyStopAll();
		try {
			this.socket?.close();
		} catch {}
		this.socket = undefined;
	}

	public async refreshTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		const targets = await this.discoverTargets();
		this.send({
			nodeId: this.options.nodeId,
			payload: {
				event: "targets.updated",
				occurredAtMs: Date.now(),
				targets: [...targets],
			},
			type: "node.event",
		});
		return targets;
	}

	private async discoverTargets(): Promise<DeviceTargetDescriptor[]> {
		this.driverByTarget.clear();
		const all: DeviceTargetDescriptor[] = [];
		for (const driver of this.drivers) {
			const list = await driver.listTargets();
			for (const target of list) {
				this.driverByTarget.set(target.targetId, driver);
				const autopilot = this.autopilot.status(target.targetId);
				all.push({
					...target,
					...(autopilot.active ? { autopilot } : {}),
				});
			}
		}
		return all;
	}

	private async handleCommand(
		requestId: string,
		commandPayload: DeviceHostCommandPayload,
	): Promise<void> {
		try {
			const result = await this.executeCommand(commandPayload);
			this.send({
				ok: true,
				payload: result,
				requestId,
				type: "node.result",
			});
		} catch (error) {
			this.send({
				error: error instanceof Error ? error.message : String(error),
				ok: false,
				requestId,
				type: "node.result",
			});
		}
	}

	private async executeCommand(commandPayload: DeviceHostCommandPayload): Promise<unknown> {
		switch (commandPayload.command) {
			case "observe": {
				const driver = await this.ensureDriver(commandPayload.options.targetId);
				return await driver.observe(commandPayload.options);
			}
			case "act": {
				const driver = await this.ensureDriver(commandPayload.request.targetId);
				return await executeMicroMacro({
					driver,
					onHumanIntervened: (reason) => {
						this.emitHumanIntervention(commandPayload.request.targetId, reason);
					},
					request: commandPayload.request,
				});
			}
			case "exec": {
				if (this.options.allowShellExec !== true) {
					throw new Error("remote_shell_disabled");
				}
				await this.ensureDriver(commandPayload.request.targetId);
				const req = commandPayload.request;
				const startedAt = Date.now();
				const body = req.background
					? `( ${req.command} ) >/dev/null 2>&1 </dev/null & printf '%s\\n' "$!"`
					: req.command;
				const fullScript =
					req.cwd === undefined ? body : `cd -- '${req.cwd.replaceAll("'", "'\\''")}' && ${body}`;
				const res = await this.shellRunner.run(["sh", "-lc", fullScript], {
					...(req.env === undefined ? {} : { env: req.env }),
					...(req.stdin === undefined ? {} : { stdin: req.stdin }),
					timeoutMs: req.timeoutMs,
				});
				const rawOut = decodeUtf8(res.stdout);
				const truncated =
					rawOut.length > DEVICE_EXEC_OUTPUT_MAX_CHARS ||
					res.stderr.length > DEVICE_EXEC_OUTPUT_MAX_CHARS;
				const out: DeviceExecResult = {
					durationMs: Math.max(0, Date.now() - startedAt),
					exitCode: res.exitCode,
					ok: res.exitCode === 0,
					stderr: res.stderr.slice(0, DEVICE_EXEC_OUTPUT_MAX_CHARS),
					stdout: rawOut.slice(0, DEVICE_EXEC_OUTPUT_MAX_CHARS),
					targetId: req.targetId,
					...(res.exitCode === 124 ? { timedOut: true } : {}),
					...(truncated ? { truncated: true } : {}),
				};
				return out;
			}
			case "watch.upsert": {
				await this.ensureDriver(commandPayload.watcher.targetId);
				this.watchers.upsert(commandPayload.watcher);
				return { ok: true, watcherId: commandPayload.watcher.watcherId };
			}
			case "watch.remove": {
				return { removed: this.watchers.remove(commandPayload.watcherId) };
			}
			case "action_policy":
			case "autopilot": {
				const req = commandPayload.request;
				if (req.action === "emergency_stop") {
					await this.autopilot.emergencyStopAll(req.targetId);
					return { active: false };
				}
				if (req.targetId === undefined) throw new Error("target_id_required");
				await this.ensureDriver(req.targetId);
				if (req.action === "status") return this.autopilot.status(req.targetId);
				if (req.action === "stop")
					return await this.autopilot.stop(req.targetId, "stopped", req.executionId);
				return this.autopilot.start(req);
			}
			case "emergency_stop": {
				if (commandPayload.clearWatchers === true) {
					this.watchers.clear(commandPayload.targetId);
				}
				await this.autopilot.emergencyStopAll(commandPayload.targetId);
				for (const driver of this.drivers) {
					await driver.releaseAllInputs?.(commandPayload.targetId);
				}
				return { ok: true };
			}
		}
	}

	private async ensureDriver(targetId: string): Promise<DeviceDriver> {
		let driver = this.driverByTarget.get(targetId);
		if (driver === undefined) {
			await this.discoverTargets();
			driver = this.driverByTarget.get(targetId);
		}
		if (driver === undefined) throw new Error(`target_not_found:${targetId}`);
		return driver;
	}

	private emitHumanIntervention(targetId: string, reason: string): void {
		this.send({
			nodeId: this.options.nodeId,
			payload: {
				cooldownMs: this.options.yieldCooldownMs ?? 3_000,
				event: "human.intervened",
				occurredAtMs: Date.now(),
				reason,
				targetId,
			},
			type: "node.event",
		});
	}

	private startHeartbeat(intervalMs: number): void {
		this.clearHeartbeat();
		this.heartbeatTimer = setInterval(() => {
			void this.discoverTargets().then((targets) => {
				this.send({
					nodeId: this.options.nodeId,
					sentAtMs: Date.now(),
					targets,
					type: "node.heartbeat",
				});
			});
		}, intervalMs);
	}

	private clearHeartbeat(): void {
		if (this.heartbeatTimer !== undefined) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
	}

	private send(envelope: DeviceNodeEnvelope): void {
		if (this.socket?.readyState === WebSocket.OPEN) {
			this.socket.send(JSON.stringify(envelope));
		}
	}
}
