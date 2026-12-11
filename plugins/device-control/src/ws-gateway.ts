import { randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import {
	deviceActResultSchema,
	deviceNodeEnvelopeSchema,
	deviceObservationResultSchema,
	type DeviceActRequest,
	type DeviceActResult,
	type DeviceAutopilotRequest,
	type DeviceHostCommandPayload,
	type DeviceHostEnvelope,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceTargetDescriptor,
	type DeviceUiNode,
	type DeviceWatcherSpec,
} from "@tsukaima/contracts";
import type { PluginLogger } from "@tsukaima/sdk";
import type {
	ConnectedDeviceNodeSummary,
	DeviceControlConfig,
	DeviceControlSnapshot,
	DeviceEventRecord,
} from "./config.ts";
import { isDeviceAccessAllowed } from "./ws-auth.ts";
import {
	applyDeviceNodeEvent,
	type ConnectedNodeSession,
	type GatewaySocketData,
	type PendingGatewayRpc,
} from "./ws-gateway-events.ts";

const HEARTBEAT_INTERVAL_MS = 10_000;

export class DeviceGatewayService {
	private currentConfig: DeviceControlConfig;
	private readonly events: DeviceEventRecord[] = [];
	private readonly latestUiNodes = new Map<string, readonly DeviceUiNode[]>();
	private readonly logger: PluginLogger;
	private readonly nodes = new Map<string, ConnectedNodeSession>();
	private readonly onStateChange: (() => void) | undefined;
	private readonly pending = new Map<string, PendingGatewayRpc>();
	private server: ReturnType<typeof Bun.serve<GatewaySocketData>> | undefined;
	private readonly sockets = new Set<ServerWebSocket<GatewaySocketData>>();
	private readonly watchers = new Map<string, DeviceWatcherSpec>();

	public constructor(
		logger: PluginLogger,
		config: DeviceControlConfig,
		onStateChange?: () => void,
	) {
		this.logger = logger;
		this.currentConfig = config;
		this.onStateChange = onStateChange;
	}

	public get config(): DeviceControlConfig {
		return this.currentConfig;
	}

	public get port(): number | undefined {
		return this.server?.port;
	}

	public get listenEndpoint(): string | null {
		if (this.server?.port === undefined) return null;
		return `ws://${this.currentConfig.listenHost}:${this.server.port}${this.currentConfig.wsPath}`;
	}

	public async start(): Promise<void> {
		const shouldListen =
			this.currentConfig.enabled &&
			(this.currentConfig.listenPort > 0 || this.currentConfig.autoListenEphemeral);
		if (!shouldListen) {
			await this.stop();
			return;
		}
		if (this.server !== undefined) return;
		const cfg = this.currentConfig;
		this.server = Bun.serve<GatewaySocketData>({
			fetch: (request, bunServer) => {
				const url = new URL(request.url);
				const remoteAddress =
					request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
					bunServer.requestIP(request)?.address;
				if (url.pathname !== this.currentConfig.wsPath) {
					return new Response("Not found", { status: 404 });
				}
				if (!isDeviceAccessAllowed(request.headers, url, this.currentConfig.authToken)) {
					this.logger.warn("device-node WS connection rejected", {
						hasAuthorizationHeader: request.headers.has("authorization"),
						hasQueryToken: url.searchParams.has("access_token"),
						reason: "unauthorized",
						...(remoteAddress === undefined ? {} : { remoteAddress }),
					});
					return new Response("Unauthorized", { status: 401 });
				}
				const data: GatewaySocketData = {
					nodeId: undefined,
					...(remoteAddress === undefined ? {} : { remoteAddress }),
				};
				if (bunServer.upgrade(request, { data })) return undefined;
				return new Response("Upgrade required", { status: 426 });
			},
			hostname: cfg.listenHost,
			port: cfg.listenPort,
			websocket: {
				close: (socket) => {
					this.sockets.delete(socket);
					const nodeId = socket.data.nodeId;
					if (nodeId !== undefined) this.detachNode(nodeId, socket);
				},
				message: (socket, rawMessage) => {
					this.handleMessage(socket, String(rawMessage));
				},
				open: (socket) => {
					this.sockets.add(socket);
				},
			},
		});
		this.logger.info("device-control reverse WS gateway listening", {
			endpoint: this.listenEndpoint,
		});
		this.onStateChange?.();
	}

	public async configure(next: DeviceControlConfig): Promise<void> {
		const restartNeeded =
			this.currentConfig.enabled !== next.enabled ||
			this.currentConfig.listenHost !== next.listenHost ||
			this.currentConfig.listenPort !== next.listenPort ||
			this.currentConfig.autoListenEphemeral !== next.autoListenEphemeral ||
			this.currentConfig.wsPath !== next.wsPath;
		this.currentConfig = next;
		if (restartNeeded) {
			await this.stop();
			await this.start();
		} else {
			this.onStateChange?.();
		}
	}

	public async stop(): Promise<void> {
		for (const [id, rpc] of this.pending) {
			clearTimeout(rpc.timer);
			rpc.reject(new Error("device-control gateway stopped"));
			this.pending.delete(id);
		}
		for (const socket of this.sockets) {
			try {
				socket.close();
			} catch {}
		}
		this.sockets.clear();
		this.nodes.clear();
		this.latestUiNodes.clear();
		this.server?.stop(true);
		this.server = undefined;
		this.onStateChange?.();
	}

	public listTargets(): readonly DeviceTargetDescriptor[] {
		const out: DeviceTargetDescriptor[] = [];
		for (const session of this.nodes.values()) {
			for (const target of session.targets.values()) {
				out.push({ ...target, nodeId: session.nodeId });
			}
		}
		return out;
	}

	public findTarget(targetId: string): {
		readonly nodeId: string;
		readonly target: DeviceTargetDescriptor;
	} | null {
		for (const session of this.nodes.values()) {
			const target = session.targets.get(targetId);
			if (target !== undefined) {
				return { nodeId: session.nodeId, target: { ...target, nodeId: session.nodeId } };
			}
		}
		return null;
	}

	public cachedUiNodes(targetId: string): readonly DeviceUiNode[] | undefined {
		return this.latestUiNodes.get(targetId);
	}

	public snapshot(): DeviceControlSnapshot {
		const nodes: ConnectedDeviceNodeSummary[] = [...this.nodes.values()].map((session) => ({
			connectedAtMs: session.connectedAtMs,
			...(session.hostname === undefined ? {} : { hostname: session.hostname }),
			lastHeartbeatMs: session.lastHeartbeatMs,
			nodeId: session.nodeId,
			nodeName: session.nodeName,
			...(session.remoteAddress === undefined ? {} : { remoteAddress: session.remoteAddress }),
			targets: [...session.targets.values()].map((t) => ({ ...t, nodeId: session.nodeId })),
			version: session.version,
		}));
		let activeAutopilots = 0;
		for (const node of nodes) {
			for (const target of node.targets) {
				if (target.autopilot?.active === true) activeAutopilots += 1;
			}
		}
		return {
			activeAutopilots,
			enabled: this.currentConfig.enabled,
			events: [...this.events],
			listenEndpoint: this.listenEndpoint,
			listening: this.server !== undefined,
			nodes,
			watchers: [...this.watchers.values()],
		};
	}

	public recentEvents(limit = 8): readonly DeviceEventRecord[] {
		return this.events.slice(-limit);
	}

	public async observe(
		options: DeviceObserveOptions,
		signal?: AbortSignal,
	): Promise<DeviceObservationResult> {
		const located = this.findTarget(options.targetId);
		if (located === null) throw new Error(`target_not_found:${options.targetId}`);
		const raw = await this.sendCommand(located.nodeId, { command: "observe", options }, signal);
		const parsed = deviceObservationResultSchema.parse(raw);
		if (parsed.uiNodes !== undefined) {
			this.latestUiNodes.set(parsed.targetId, parsed.uiNodes);
		}
		if (parsed.activeApp !== undefined) {
			const session = this.nodes.get(located.nodeId);
			const existing = session?.targets.get(parsed.targetId);
			if (session !== undefined && existing !== undefined) {
				session.targets.set(parsed.targetId, { ...existing, activeApp: parsed.activeApp });
			}
		}
		return parsed;
	}

	public async act(request: DeviceActRequest, signal?: AbortSignal): Promise<DeviceActResult> {
		const located = this.findTarget(request.targetId);
		if (located === null) throw new Error(`target_not_found:${request.targetId}`);
		const raw = await this.sendCommand(located.nodeId, { command: "act", request }, signal);
		const parsed = deviceActResultSchema.parse(raw);
		if (parsed.observation?.uiNodes !== undefined) {
			this.latestUiNodes.set(parsed.targetId, parsed.observation.uiNodes);
		}
		return parsed;
	}

	public async upsertWatcher(
		watcher: DeviceWatcherSpec,
		signal?: AbortSignal,
	): Promise<DeviceWatcherSpec> {
		const located = this.findTarget(watcher.targetId);
		if (located === null) throw new Error(`target_not_found:${watcher.targetId}`);
		await this.sendCommand(located.nodeId, { command: "watch.upsert", watcher }, signal);
		this.watchers.set(watcher.watcherId, watcher);
		this.onStateChange?.();
		return watcher;
	}

	public async removeWatcher(watcherId: string, signal?: AbortSignal): Promise<boolean> {
		const existing = this.watchers.get(watcherId);
		if (existing === undefined) return false;
		this.watchers.delete(watcherId);
		const located = this.findTarget(existing.targetId);
		if (located !== null) {
			await this.sendCommand(located.nodeId, { command: "watch.remove", watcherId }, signal).catch(
				() => undefined,
			);
		}
		this.onStateChange?.();
		return true;
	}

	public listWatchers(conversationId?: string): readonly DeviceWatcherSpec[] {
		const all = [...this.watchers.values()];
		if (conversationId === undefined) return all;
		return all.filter(
			(item) => item.conversationId === undefined || item.conversationId === conversationId,
		);
	}

	public async autopilot(request: DeviceAutopilotRequest, signal?: AbortSignal): Promise<unknown> {
		if (request.action === "emergency_stop") {
			return await this.emergencyStop(request.targetId, false);
		}
		if (request.targetId === undefined) throw new Error("target_id_required");
		const located = this.findTarget(request.targetId);
		if (located === null) throw new Error(`target_not_found:${request.targetId}`);
		return await this.sendCommand(located.nodeId, { command: "autopilot", request }, signal);
	}

	public async emergencyStop(
		targetId?: string,
		clearWatchers = false,
	): Promise<{ readonly nodesNotified: number }> {
		if (clearWatchers) this.watchers.clear();
		const targetNodes =
			targetId === undefined
				? [...this.nodes.keys()]
				: [this.findTarget(targetId)?.nodeId].filter((id): id is string => id !== undefined);
		await Promise.all(
			targetNodes.map(async (nodeId) => {
				const session = this.nodes.get(nodeId);
				if (session !== undefined) {
					for (const [tid, descriptor] of session.targets) {
						if (targetId === undefined || tid === targetId) {
							session.targets.set(tid, { ...descriptor, autopilot: { active: false } });
						}
					}
				}
				await this.sendCommand(nodeId, {
					clearWatchers,
					command: "emergency_stop",
					...(targetId === undefined ? {} : { targetId }),
				}).catch(() => undefined);
			}),
		);
		this.onStateChange?.();
		return { nodesNotified: targetNodes.length };
	}

	public disconnectNode(nodeId: string): boolean {
		const session = this.nodes.get(nodeId);
		if (session === undefined) return false;
		this.detachNode(nodeId, session.socket);
		try {
			session.socket.close();
		} catch {}
		return true;
	}

	private sendEnvelope(
		socket: ServerWebSocket<GatewaySocketData>,
		envelope: DeviceHostEnvelope,
	): void {
		if (socket.readyState === 1) socket.send(JSON.stringify(envelope));
	}

	private sendCommand(
		nodeId: string,
		payload: DeviceHostCommandPayload,
		signal?: AbortSignal,
	): Promise<unknown> {
		const session = this.nodes.get(nodeId);
		if (session === undefined) return Promise.reject(new Error(`node_offline:${nodeId}`));
		const requestId = randomUUID();
		return new Promise<unknown>((resolve, reject) => {
			const onAbort = () => {
				const active = this.pending.get(requestId);
				if (active === undefined) return;
				clearTimeout(active.timer);
				this.pending.delete(requestId);
				reject(new Error("command_aborted"));
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				this.pending.delete(requestId);
				reject(new Error(`command_timeout:${payload.command}`));
			}, this.currentConfig.commandTimeoutMs);
			if (signal?.aborted === true) {
				clearTimeout(timer);
				reject(new Error("command_aborted"));
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(requestId, {
				nodeId,
				reject: (err) => {
					signal?.removeEventListener("abort", onAbort);
					reject(err);
				},
				resolve: (res) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(res);
				},
				timer,
			});
			this.sendEnvelope(session.socket, { payload, requestId, type: "host.command" });
		});
	}

	private handleMessage(socket: ServerWebSocket<GatewaySocketData>, raw: string): void {
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(raw);
		} catch {
			return;
		}
		const checked = deviceNodeEnvelopeSchema.safeParse(parsedJson);
		if (!checked.success) return;
		const envelope = checked.data;
		switch (envelope.type) {
			case "node.hello": {
				const now = Date.now();
				const previous = this.nodes.get(envelope.nodeId);
				if (previous !== undefined && previous.socket !== socket) {
					try {
						previous.socket.close();
					} catch {}
				}
				socket.data.nodeId = envelope.nodeId;
				const targets = new Map(envelope.targets.map((t) => [t.targetId, t]));
				this.nodes.set(envelope.nodeId, {
					connectedAtMs: now,
					...(envelope.hostname === undefined ? {} : { hostname: envelope.hostname }),
					lastHeartbeatMs: now,
					nodeId: envelope.nodeId,
					nodeName: envelope.nodeName,
					...(socket.data.remoteAddress === undefined
						? {}
						: { remoteAddress: socket.data.remoteAddress }),
					socket,
					targets,
					version: envelope.version,
				});
				this.sendEnvelope(socket, {
					acceptedAtMs: now,
					heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
					nodeId: envelope.nodeId,
					type: "host.welcome",
				});
				for (const watcher of this.watchers.values()) {
					if (targets.has(watcher.targetId)) {
						this.sendEnvelope(socket, {
							payload: { command: "watch.upsert", watcher },
							requestId: randomUUID(),
							type: "host.command",
						});
					}
				}
				this.onStateChange?.();
				break;
			}
			case "node.heartbeat": {
				const session = this.nodes.get(envelope.nodeId);
				if (session === undefined || session.socket !== socket) return;
				session.lastHeartbeatMs = Date.now();
				if (envelope.targets !== undefined) {
					session.targets = new Map(envelope.targets.map((t) => [t.targetId, t]));
				}
				this.onStateChange?.();
				break;
			}
			case "node.result": {
				const pending = this.pending.get(envelope.requestId);
				if (pending === undefined) return;
				clearTimeout(pending.timer);
				this.pending.delete(envelope.requestId);
				if (envelope.ok) pending.resolve(envelope.payload);
				else pending.reject(new Error(envelope.error ?? "edge_command_failed"));
				break;
			}
			case "node.event": {
				const session = this.nodes.get(envelope.nodeId);
				if (session === undefined || session.socket !== socket) return;
				applyDeviceNodeEvent({
					events: this.events,
					payload: envelope.payload,
					removeOnceWatcher: (watcherId) => {
						if (this.watchers.get(watcherId)?.once === true) {
							this.watchers.delete(watcherId);
						}
					},
					session,
					yieldCooldownMs: this.currentConfig.yieldCooldownMs,
				});
				this.onStateChange?.();
				break;
			}
		}
	}

	private detachNode(nodeId: string, socket: ServerWebSocket<GatewaySocketData>): void {
		const session = this.nodes.get(nodeId);
		if (session === undefined || session.socket !== socket) return;
		for (const targetId of session.targets.keys()) this.latestUiNodes.delete(targetId);
		this.nodes.delete(nodeId);
		for (const [reqId, pending] of this.pending) {
			if (pending.nodeId === nodeId) {
				clearTimeout(pending.timer);
				pending.reject(new Error(`node_disconnected:${nodeId}`));
				this.pending.delete(reqId);
			}
		}
		this.onStateChange?.();
	}
}
