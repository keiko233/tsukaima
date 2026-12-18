import {
	deviceActResultSchema,
	deviceExecResultSchema,
	deviceObservationResultSchema,
	isTskbFrame,
	type ActionChunkResult,
	type DeviceActRequest,
	type DeviceActResult,
	type DeviceAutopilotRequest,
	type DeviceExecRequest,
	type DeviceExecResult,
	type DeviceHostCommandPayload,
	type DeviceHostEnvelope,
	type DeviceNodeEventPayload,
	type DeviceObservationResult,
	type DeviceObserveOptions,
	type DeviceStreamKeyframeCommand,
	type DeviceStreamStartCommand,
	type DeviceStreamStopCommand,
	type DeviceTargetDescriptor,
	type DeviceTargetFenceState,
	type DeviceUiNode,
	type DeviceWatcherSpec,
} from "@tsukaima/contracts";
import type { PluginIngressRegistry, PluginLogger } from "@tsukaima/sdk";
import { ActionTrailGateway } from "./action-trail.ts";
import type { DeviceControlConfig, DeviceControlSnapshot, DeviceEventRecord } from "./config.ts";
import {
	createGatewayFastPathState,
	executeDispatchActionChunk,
	executeFastPathObserve,
	executeSendFastInput,
	queryTargetFenceState,
	resolveNodeFenceState,
	stampNodeOperatorTakeover,
	type FastPathObserveInput,
	type NodeFenceState,
	type SendFastInputInput,
	type SendFastInputResult,
} from "./fast-path-gateway.ts";
import {
	DEVICE_CONTROL_INGRESS_SCOPE,
	DEVICE_HEALTH_INGRESS_SUBPATH,
	DEVICE_NODE_INGRESS_SUBPATH,
} from "./manifest.ts";
import {
	applyDeviceNodeEvent,
	applyManualHumanYieldLease,
	buildGatewaySnapshot,
	dispatchRemoteNodeCommand,
	handleNodeBinaryMessage,
	handleNodeTextMessage,
	hasMountedNodeChanged,
	invokeLocalNodeHandler,
	resolveNodeCapabilities,
	type BinaryMediaListener,
	type ConnectedNodeSession,
	type GatewayIngressSocket,
	type GatewaySocketData,
	type LocalNodeCommandHandler,
	type NodeCapabilities,
	type PendingGatewayRpc,
} from "./ws-gateway-events.ts";
import {
	buildMountedLocalSession,
	detachRemoteNodeSession,
	disconnectSessionsMatchingToken,
	rewriteActResultToExposedTarget,
	rewriteCommandPayloadToRawTarget,
	rewriteExecResultToExposedTarget,
	rewriteObservationToExposedTarget,
} from "./ws-gateway-target-routing.ts";
import { createConfigSync, HEARTBEAT_INTERVAL_MS } from "./ws-gateway-welcome.ts";

const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface LocalNodeMountSpec {
	readonly handler: LocalNodeCommandHandler;
	readonly hostname?: string;
	readonly nodeId: string;
	readonly nodeName: string;
	readonly targets: readonly DeviceTargetDescriptor[];
	readonly version: string;
}

export class DeviceGatewayService extends ActionTrailGateway {
	private readonly binaryMediaListeners = new Set<BinaryMediaListener>();
	private currentConfig: DeviceControlConfig;
	private disposeHttp: (() => void) | undefined;
	private disposeWs: (() => void) | undefined;
	private readonly events: DeviceEventRecord[] = [];
	private readonly fastPathState = createGatewayFastPathState();
	private readonly ingress: PluginIngressRegistry | undefined;
	private readonly latestUiNodes = new Map<string, readonly DeviceUiNode[]>();
	private readonly localRefreshHooks = new Map<string, () => Promise<void>>();
	private readonly logger: PluginLogger;
	private readonly nodes = new Map<string, ConnectedNodeSession>();
	private readonly configSync = createConfigSync(this.nodes, this.sendEnvelope.bind(this));
	private readonly deviceEventListeners = new Set<
		(nodeId: string, payload: DeviceNodeEventPayload) => void
	>();
	private readonly disconnectListeners = new Set<
		(nodeId: string, targetIds: readonly string[]) => void
	>();
	private readonly observationListeners = new Set<(obs: DeviceObservationResult) => void>();
	private readonly onStateChange: (() => void) | undefined;
	private readonly pending = new Map<string, PendingGatewayRpc>();
	private readonly sockets = new Set<GatewayIngressSocket>();
	private readonly watchers = new Map<string, DeviceWatcherSpec>();

	public constructor(
		logger: PluginLogger,
		config: DeviceControlConfig,
		ingress: PluginIngressRegistry | undefined,
		onStateChange?: () => void,
	) {
		super();
		this.logger = logger;
		this.currentConfig = config;
		this.ingress = ingress;
		this.onStateChange = onStateChange;
	}

	public get config(): DeviceControlConfig {
		return this.currentConfig;
	}
	public get listenEndpoint(): string | null {
		return !this.isListening || this.ingress === undefined
			? null
			: this.ingress.wsUrl(DEVICE_NODE_INGRESS_SUBPATH);
	}
	public get httpHealthEndpoint(): string | null {
		return !this.isListening || this.ingress === undefined
			? null
			: this.ingress.httpUrl(DEVICE_HEALTH_INGRESS_SUBPATH);
	}
	public get isListening(): boolean {
		return this.currentConfig.enabled && this.disposeWs !== undefined;
	}

	public onObservation(listener: (obs: DeviceObservationResult) => void): () => void {
		this.observationListeners.add(listener);
		return () => void this.observationListeners.delete(listener);
	}
	public onDeviceEvent(
		listener: (nodeId: string, payload: DeviceNodeEventPayload) => void,
	): () => void {
		this.deviceEventListeners.add(listener);
		return () => void this.deviceEventListeners.delete(listener);
	}
	public onNodeDisconnected(
		listener: (nodeId: string, targetIds: readonly string[]) => void,
	): () => void {
		this.disconnectListeners.add(listener);
		return () => void this.disconnectListeners.delete(listener);
	}
	public onBinaryMedia(listener: BinaryMediaListener): () => void {
		this.binaryMediaListeners.add(listener);
		return () => void this.binaryMediaListeners.delete(listener);
	}

	public getNodeCapabilities(targetId: string): NodeCapabilities | null {
		return resolveNodeCapabilities(this.nodes, targetId);
	}
	public getNodeFenceState(nodeId: string): NodeFenceState | null {
		return resolveNodeFenceState(this.nodes, nodeId);
	}
	public stampOperatorTakeover(nodeId: string) {
		return stampNodeOperatorTakeover(this.nodes, nodeId);
	}
	public fenceState(targetId: string): Promise<DeviceTargetFenceState> {
		return queryTargetFenceState(this, this.nodes, this.fastPathState, targetId);
	}
	public fastPathObserve(
		input: FastPathObserveInput,
		signal?: AbortSignal,
	): Promise<DeviceObservationResult> {
		return executeFastPathObserve(this, this.nodes, this.fastPathState, input, signal);
	}
	public dispatchActionChunk(
		targetId: string,
		chunk: unknown,
		signal?: AbortSignal,
	): Promise<ActionChunkResult> {
		return executeDispatchActionChunk(
			this,
			this.nodes,
			this.fastPathState,
			targetId,
			chunk,
			signal,
		);
	}
	public sendFastInput(input: SendFastInputInput | unknown): SendFastInputResult {
		return executeSendFastInput(this, this.nodes, this.fastPathState, input);
	}
	public sendNodeCommand(
		nodeId: string,
		payload: DeviceHostCommandPayload,
		signal?: AbortSignal,
	): Promise<unknown> {
		return this.sendCommand(nodeId, payload, signal);
	}

	public sendBinaryToNode(nodeId: string, packet: Uint8Array): boolean {
		const session = this.nodes.get(nodeId);
		if (session?.socket === undefined || session.binaryFrames !== true) return false;
		try {
			session.socket.send(packet);
			return true;
		} catch {
			return false;
		}
	}

	public sendStreamCommand(
		nodeId: string,
		payload: DeviceStreamStartCommand | DeviceStreamStopCommand | DeviceStreamKeyframeCommand,
		signal?: AbortSignal,
	): Promise<unknown> {
		return this.sendCommand(nodeId, payload, signal);
	}

	public async setHumanYieldLease(
		targetId: string,
		leaseMs: number,
		reason?: string,
		recordEvent = false,
	): Promise<{ readonly humanOverrideUntilMs?: number; readonly ok: boolean }> {
		const applied = applyManualHumanYieldLease({
			events: this.events,
			leaseMs,
			nodes: this.nodes,
			...(reason === undefined ? {} : { reason }),
			recordEvent,
			targetId,
		});
		if (applied === null) return { ok: false };
		if (applied.pausedAutopilot) {
			await this.autopilot({
				action: "stop",
				fps: 2,
				maxDurationMs: 60_000,
				targetId,
				yieldOnHumanInput: true,
			}).catch(() => undefined);
		}
		if (applied.stateChanged) this.onStateChange?.();
		return {
			...(applied.humanOverrideUntilMs === undefined
				? {}
				: { humanOverrideUntilMs: applied.humanOverrideUntilMs }),
			ok: true,
		};
	}

	public registerLocalRefreshHook(id: string, hook: (() => Promise<void>) | undefined): void {
		if (hook === undefined) this.localRefreshHooks.delete(id);
		else this.localRefreshHooks.set(id, hook);
	}

	public setLocalRefreshHook(hook: (() => Promise<void>) | undefined): void {
		this.registerLocalRefreshHook("default", hook);
	}

	public async refreshLocalProviders(): Promise<void> {
		if (!this.currentConfig.enabled || this.localRefreshHooks.size === 0) return;
		await Promise.allSettled(Array.from(this.localRefreshHooks.values(), (fn) => fn()));
	}

	public mountLocalNode(spec: LocalNodeMountSpec): void {
		const now = Date.now();
		const existing = this.nodes.get(spec.nodeId);
		const session = buildMountedLocalSession({ existing, nodes: this.nodes, now, spec });
		const changed = hasMountedNodeChanged(
			existing,
			{
				...(spec.hostname === undefined ? {} : { hostname: spec.hostname }),
				nodeName: spec.nodeName,
				targets: session.targets,
				version: spec.version,
			},
			now,
		);
		this.nodes.set(spec.nodeId, session);
		for (const watcher of this.watchers.values()) {
			if (session.targets.has(watcher.targetId)) {
				void spec
					.handler(rewriteCommandPayloadToRawTarget(session, { command: "watch.upsert", watcher }))
					.catch(() => undefined);
			}
		}
		if (changed) this.onStateChange?.();
	}

	public unmountLocalNode(nodeId: string): boolean {
		const existing = this.nodes.get(nodeId);
		if (existing === undefined || existing.builtin !== true) return false;
		for (const targetId of existing.targets.keys()) this.latestUiNodes.delete(targetId);
		this.nodes.delete(nodeId);
		this.onStateChange?.();
		return true;
	}

	public emitLocalNodeEvent(nodeId: string, payload: DeviceNodeEventPayload): void {
		const session = this.nodes.get(nodeId);
		if (session === undefined || session.builtin !== true) return;
		applyDeviceNodeEvent({
			events: this.events,
			nodes: this.nodes,
			payload,
			removeOnceWatcher: (watcherId) => {
				if (this.watchers.get(watcherId)?.once === true) this.watchers.delete(watcherId);
			},
			session,
			yieldCooldownMs: this.currentConfig.yieldCooldownMs,
		});
		this.onStateChange?.();
	}

	public async start(): Promise<void> {
		if (!this.currentConfig.enabled || this.ingress === undefined) {
			await this.stopIngressOnly();
			return;
		}
		if (this.disposeWs !== undefined) return;

		this.disposeHttp = this.ingress.registerHttp(DEVICE_HEALTH_INGRESS_SUBPATH, {
			auth: { mode: "scoped", scope: DEVICE_CONTROL_INGRESS_SCOPE },
			handler: (_request, info) => {
				const s = this.snapshot();
				return Response.json({
					activeAutopilots: s.activeAutopilots,
					allowRemoteShell: s.allowRemoteShell,
					connectedNodes: s.nodes.length,
					enabled: s.enabled,
					hostAdbEnabled: s.hostAdbEnabled,
					hostSshEnabled: s.hostSshEnabled,
					ok: true,
					principal: info.principal.actorId,
					targets: s.nodes.reduce((sum, node) => sum + node.targets.length, 0),
				});
			},
			methods: ["GET"],
		});

		this.disposeWs = this.ingress.registerWebSocket<GatewaySocketData>(
			DEVICE_NODE_INGRESS_SUBPATH,
			{
				auth: { mode: "scoped", scope: DEVICE_CONTROL_INGRESS_SCOPE },
				close: (socket) => {
					this.sockets.delete(socket);
					if (socket.state.nodeId !== undefined) this.detachNode(socket.state.nodeId, socket);
				},
				createInitialState: (principal) => ({ nodeId: undefined, principal }),
				maxPayloadBytes: MAX_WS_PAYLOAD_BYTES,
				message: (socket, rawMessage) => {
					if (rawMessage instanceof Uint8Array && isTskbFrame(rawMessage)) {
						handleNodeBinaryMessage({
							binaryMediaListeners: this.binaryMediaListeners,
							nodes: this.nodes,
							pending: this.pending,
							rawPacket: rawMessage,
							socket,
						});
						return;
					}
					handleNodeTextMessage({
						blockedAppPatterns: this.currentConfig.blockedAppPatterns,
						deviceEventListeners: this.deviceEventListeners,
						events: this.events,
						heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
						logger: this.logger,
						nodes: this.nodes,
						onStateChange: this.onStateChange,
						pending: this.pending,
						raw: typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage),
						sendEnvelope: (sock, env) => this.sendEnvelope(sock, env),
						socket,
						watchers: this.watchers,
						yieldCooldownMs: this.currentConfig.yieldCooldownMs,
					});
				},
				open: (socket) => void this.sockets.add(socket),
			},
		);

		this.logger.info("device-control mounted on host ingress", {
			healthEndpoint: this.httpHealthEndpoint,
			scope: DEVICE_CONTROL_INGRESS_SCOPE,
			wsEndpoint: this.listenEndpoint,
		});
		this.onStateChange?.();
	}

	public async configure(next: DeviceControlConfig): Promise<void> {
		const previous = this.currentConfig;
		this.currentConfig = next;
		if (previous.enabled !== next.enabled) await (!next.enabled ? this.stop() : this.start());
		else {
			this.configSync.sync(previous.blockedAppPatterns, next.blockedAppPatterns);
			this.onStateChange?.();
		}
	}

	public async stop(): Promise<void> {
		await this.stopIngressOnly();
		this.nodes.clear();
		this.latestUiNodes.clear();
		this.clearActionTrails();
		this.fastPathState.cachedCandidates.clear();
		this.fastPathState.frameSeqByTarget.clear();
		this.onStateChange?.();
	}

	private async stopIngressOnly(): Promise<void> {
		for (const [id, rpc] of this.pending) {
			clearTimeout(rpc.timer);
			rpc.reject(new Error("device-control gateway stopped"));
			this.pending.delete(id);
		}
		for (const socket of Array.from(this.sockets)) {
			try {
				socket.close(1001, "gateway_stopped");
			} catch {}
		}
		this.sockets.clear();
		for (const [nodeId, session] of Array.from(this.nodes.entries())) {
			if (session.builtin !== true) {
				for (const tid of session.targets.keys()) this.latestUiNodes.delete(tid);
				this.nodes.delete(nodeId);
			}
		}
		this.disposeWs?.();
		this.disposeWs = undefined;
		this.disposeHttp?.();
		this.disposeHttp = undefined;
	}

	public listTargets(): readonly DeviceTargetDescriptor[] {
		const out: DeviceTargetDescriptor[] = [];
		for (const session of this.nodes.values()) {
			for (const target of session.targets.values())
				out.push({ ...target, nodeId: session.nodeId });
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
		return buildGatewaySnapshot({
			config: this.currentConfig,
			events: this.events,
			httpHealthEndpoint: this.httpHealthEndpoint,
			listenEndpoint: this.listenEndpoint,
			listening: this.isListening,
			nodes: this.nodes,
			watchers: this.watchers,
		});
	}

	public recentEvents(limit = 8): readonly DeviceEventRecord[] {
		return this.events.slice(-limit);
	}

	public async observe(
		options: DeviceObserveOptions,
		signal?: AbortSignal,
	): Promise<DeviceObservationResult> {
		let located = this.findTarget(options.targetId);
		if (located === null) {
			await this.refreshLocalProviders();
			located = this.findTarget(options.targetId);
		}
		if (located === null) throw new Error(`target_not_found:${options.targetId}`);
		const raw = await this.sendCommand(located.nodeId, { command: "observe", options }, signal);
		const parsed = rewriteObservationToExposedTarget(
			this.nodes.get(located.nodeId),
			deviceObservationResultSchema.parse(raw),
		);
		if (parsed.uiNodes !== undefined) this.latestUiNodes.set(parsed.targetId, parsed.uiNodes);
		if (parsed.activeApp !== undefined) {
			const session = this.nodes.get(located.nodeId);
			const existing = session?.targets.get(parsed.targetId);
			if (session !== undefined && existing !== undefined) {
				session.targets.set(parsed.targetId, { ...existing, activeApp: parsed.activeApp });
			}
		}
		for (const listener of this.observationListeners) {
			try {
				listener(parsed);
			} catch {}
		}
		return parsed;
	}

	public async act(request: DeviceActRequest, signal?: AbortSignal): Promise<DeviceActResult> {
		const located = this.findTarget(request.targetId);
		if (located === null) throw new Error(`target_not_found:${request.targetId}`);
		const raw = await this.sendCommand(located.nodeId, { command: "act", request }, signal);
		const parsed = rewriteActResultToExposedTarget(
			this.nodes.get(located.nodeId),
			deviceActResultSchema.parse(raw),
		);
		this.recordActActionTrail(parsed.targetId, request.steps, parsed.ok, parsed.completedSteps);
		if (parsed.observation !== undefined) {
			if (parsed.observation.uiNodes !== undefined) {
				this.latestUiNodes.set(parsed.targetId, parsed.observation.uiNodes);
			}
			for (const listener of this.observationListeners) {
				try {
					listener(parsed.observation);
				} catch {}
			}
		}
		return parsed;
	}

	public async exec(request: DeviceExecRequest, signal?: AbortSignal): Promise<DeviceExecResult> {
		let located = this.findTarget(request.targetId);
		if (located === null) {
			await this.refreshLocalProviders();
			located = this.findTarget(request.targetId);
		}
		if (located === null) throw new Error(`target_not_found:${request.targetId}`);
		const raw = await this.sendCommand(located.nodeId, { command: "exec", request }, signal);
		return rewriteExecResultToExposedTarget(
			this.nodes.get(located.nodeId),
			deviceExecResultSchema.parse(raw),
		);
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
		const all = Array.from(this.watchers.values());
		return conversationId === undefined
			? all
			: all.filter(
					(item) => item.conversationId === undefined || item.conversationId === conversationId,
				);
	}

	public async autopilot(request: DeviceAutopilotRequest, signal?: AbortSignal): Promise<unknown> {
		if (request.action === "emergency_stop")
			return await this.emergencyStop(request.targetId, false);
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
				? Array.from(this.nodes.keys())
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
		if (session === undefined || session.builtin === true || session.socket === undefined) {
			return false;
		}
		this.detachNode(nodeId, session.socket);
		try {
			session.socket.close(1000, "disconnected_by_admin");
		} catch {}
		return true;
	}

	public disconnectNodesByTokenId(tokenId: string): number {
		return disconnectSessionsMatchingToken({
			detachNode: (nodeId, socket) => this.detachNode(nodeId, socket),
			nodes: this.nodes,
			sockets: this.sockets,
			tokenId,
		});
	}

	private sendEnvelope(socket: GatewayIngressSocket, envelope: DeviceHostEnvelope): void {
		try {
			socket.send(JSON.stringify(envelope));
		} catch {}
	}

	private resolveCommandTimeoutMs(payload: DeviceHostCommandPayload): number {
		return payload.command === "exec"
			? Math.max(this.currentConfig.commandTimeoutMs, payload.request.timeoutMs + 2_000)
			: this.currentConfig.commandTimeoutMs;
	}

	private sendCommand(
		nodeId: string,
		payload: DeviceHostCommandPayload,
		signal?: AbortSignal,
	): Promise<unknown> {
		const session = this.nodes.get(nodeId);
		if (session === undefined) return Promise.reject(new Error(`node_offline:${nodeId}`));
		const routedPayload = rewriteCommandPayloadToRawTarget(session, payload);
		if (session.localHandler !== undefined) {
			return invokeLocalNodeHandler(
				session.localHandler,
				routedPayload,
				this.resolveCommandTimeoutMs(routedPayload),
				signal,
			);
		}
		const socket = session.socket;
		if (socket === undefined) return Promise.reject(new Error(`node_offline:${nodeId}`));
		return dispatchRemoteNodeCommand({
			nodeId,
			payload: routedPayload,
			pending: this.pending,
			sendEnvelope: (sock, env) => this.sendEnvelope(sock, env),
			signal,
			socket,
			timeoutMs: this.resolveCommandTimeoutMs(routedPayload),
		});
	}

	private detachNode(nodeId: string, socket: GatewayIngressSocket): void {
		detachRemoteNodeSession({
			disconnectListeners: this.disconnectListeners,
			latestUiNodes: this.latestUiNodes,
			nodeId,
			nodes: this.nodes,
			onStateChange: this.onStateChange,
			pending: this.pending,
			socket,
		});
	}
}
