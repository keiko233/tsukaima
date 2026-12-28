import { randomUUID } from "node:crypto";
import {
	DeviceBinaryFrameKind,
	TSKB_EXT_FENCE_V1,
	decodeTskbFrame,
	deviceNodeEnvelopeSchema,
	deviceObserveBinaryMetaSchema,
	unpackImageFlags,
	type DeviceHostCommandPayload,
	type DeviceHostEnvelope,
	type DeviceNodeEnvelope,
	type DeviceNodeEventPayload,
	type DeviceObservationResult,
	type DeviceStreamCodec,
	type DeviceTargetDescriptor,
	type DeviceWatcherSpec,
	type TskbDecodedFrame,
} from "@tsukaima/contracts";
import type { PluginIngressPrincipal, PluginIngressSocket, PluginLogger } from "@tsukaima/sdk";
import type {
	ConnectedDeviceNodeSummary,
	DeviceControlConfig,
	DeviceControlSnapshot,
	DeviceEventRecord,
} from "./config.ts";
import { DEVICE_CONTROL_INGRESS_SCOPE } from "./manifest.ts";
import {
	areTargetMapsSemanticallyEqual,
	assignUniqueTargetsForNode,
	hasMountedNodeChanged,
	mergeTargetDescriptorsPreservingYield,
	rewriteCommandPayloadToRawTarget,
	rewriteEventPayloadToExposedTarget,
	toExposedTargetId,
} from "./ws-gateway-target-routing.ts";
import { buildNodeHelloWelcomeEnvelope } from "./ws-gateway-welcome.ts";

export {
	areTargetMapsSemanticallyEqual,
	hasMountedNodeChanged,
	mergeTargetDescriptorsPreservingYield,
};

export interface GatewaySocketData {
	nodeId: string | undefined;
	readonly principal: PluginIngressPrincipal;
}

export type GatewayIngressSocket = PluginIngressSocket<GatewaySocketData>;

export type LocalNodeCommandHandler = (
	payload: DeviceHostCommandPayload,
	signal?: AbortSignal,
) => Promise<unknown>;

export type BinaryMediaListener = (
	nodeId: string,
	rawPacket: Uint8Array,
	decoded: TskbDecodedFrame,
) => void;

export interface NodeCapabilities {
	readonly binaryFrames: boolean;
	readonly nodeId: string;
	readonly protocolVersion: number;
	readonly supportsVideoStream: boolean;
	readonly videoCodecs: readonly DeviceStreamCodec[];
}

export interface ConnectedNodeSession {
	agentBootNonce?: string;
	readonly authActorId: string;
	readonly authKind: PluginIngressPrincipal["kind"] | "builtin-host";
	readonly authTokenId?: string;
	readonly binaryFrames?: boolean;
	readonly builtin?: boolean;
	readonly connectedAtMs: number;
	devicePreemptSeq?: number;
	exposedTargetByRawId?: Map<string, string>;
	extensions?: readonly string[];
	hostname?: string;
	lastHeartbeatMs: number;
	readonly localHandler?: LocalNodeCommandHandler;
	readonly nodeId: string;
	nodeName: string;
	readonly protocolVersion?: number;
	rawTargetByExposedId?: Map<string, string>;
	readonly remoteAddress?: string;
	readonly socket?: GatewayIngressSocket;
	takeoverEpoch?: number;
	targets: Map<string, DeviceTargetDescriptor>;
	topologyVersion?: number;
	version: string;
	readonly videoCodecs?: readonly DeviceStreamCodec[];
}

export interface PendingGatewayRpc {
	readonly nodeId: string;
	readonly reject: (error: Error) => void;
	readonly resolve: (payload: unknown) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_EVENT_RING = 32;
const textDecoder = new TextDecoder();
const lastPreemptedTakeoverEpoch = new WeakMap<ConnectedNodeSession, number>();

export function markSessionTakeoverPreempted(session: ConnectedNodeSession): void {
	const nextEpoch =
		session.takeoverEpoch !== undefined && session.takeoverEpoch > 0 ? session.takeoverEpoch : 1;
	session.takeoverEpoch = nextEpoch;
	if (lastPreemptedTakeoverEpoch.get(session) !== nextEpoch) {
		session.devicePreemptSeq = (session.devicePreemptSeq ?? 0) + 1;
		lastPreemptedTakeoverEpoch.set(session, nextEpoch);
	}
}

export function appendEventRing(events: DeviceEventRecord[], record: DeviceEventRecord): void {
	events.push(record);
	if (events.length > MAX_EVENT_RING) {
		events.splice(0, events.length - MAX_EVENT_RING);
	}
}

export function buildGatewaySnapshot(input: {
	readonly config: DeviceControlConfig;
	readonly events: readonly DeviceEventRecord[];
	readonly httpHealthEndpoint: string | null;
	readonly listenEndpoint: string | null;
	readonly listening: boolean;
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly watchers: ReadonlyMap<string, DeviceWatcherSpec>;
}): DeviceControlSnapshot {
	const nodes: ConnectedDeviceNodeSummary[] = Array.from(input.nodes.values(), (session) => ({
		authActorId: session.authActorId,
		authKind: session.authKind,
		...(session.builtin === true ? { builtin: true } : {}),
		connectedAtMs: session.connectedAtMs,
		...(session.hostname === undefined ? {} : { hostname: session.hostname }),
		lastHeartbeatMs: session.lastHeartbeatMs,
		nodeId: session.nodeId,
		nodeName: session.nodeName,
		...(session.remoteAddress === undefined ? {} : { remoteAddress: session.remoteAddress }),
		targets: Array.from(session.targets.values(), (t) => ({ ...t, nodeId: session.nodeId })),
		...(session.extensions?.includes(TSKB_EXT_FENCE_V1) === true &&
		session.agentBootNonce !== undefined
			? { tskbExtFenceV1: true }
			: {}),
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
		allowRemoteShell: input.config.allowRemoteShell,
		enabled: input.config.enabled,
		events: [...input.events],
		hostAdbEnabled: input.config.hostAdbEnabled,
		hostSshEnabled: input.config.hostSshEnabled,
		httpHealthEndpoint: input.httpHealthEndpoint,
		ingressScope: DEVICE_CONTROL_INGRESS_SCOPE,
		listenEndpoint: input.listenEndpoint,
		listening: input.listening,
		nodes,
		watchers: Array.from(input.watchers.values()),
	};
}

export function resolveNodeCapabilities(
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	targetId: string,
): NodeCapabilities | null {
	for (const session of nodes.values()) {
		const target = session.targets.get(targetId);
		if (target !== undefined) {
			return {
				binaryFrames: session.binaryFrames === true,
				nodeId: session.nodeId,
				protocolVersion: session.protocolVersion ?? 1,
				supportsVideoStream: target.capabilities.includes("video.stream"),
				videoCodecs: session.videoCodecs ?? [],
			};
		}
	}
	return null;
}

export function applyNodeHeartbeat(
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	socket: GatewayIngressSocket,
	envelope: Extract<DeviceNodeEnvelope, { type: "node.heartbeat" }>,
): boolean {
	const session = nodes.get(envelope.nodeId);
	if (session === undefined || session.socket !== socket) return false;
	const now = Date.now();
	session.lastHeartbeatMs = now;
	if (envelope.targets === undefined) return false;
	const assigned = assignUniqueTargetsForNode({
		nextTargets: envelope.targets,
		nodeId: envelope.nodeId,
		nodes,
		prevSession: session,
	});
	const targetsChanged = !areTargetMapsSemanticallyEqual(session.targets, assigned.targets, now);
	session.targets = assigned.targets;
	session.exposedTargetByRawId = assigned.exposedTargetByRawId;
	session.rawTargetByExposedId = assigned.rawTargetByExposedId;
	return targetsChanged;
}

export function applyNodeHelloHandshake(options: {
	readonly blockedAppPatterns?: readonly string[] | undefined;
	readonly envelope: Extract<DeviceNodeEnvelope, { type: "node.hello" }>;
	readonly heartbeatIntervalMs: number;
	readonly nodes: Map<string, ConnectedNodeSession>;
	readonly sendEnvelope: (socket: GatewayIngressSocket, envelope: DeviceHostEnvelope) => void;
	readonly socket: GatewayIngressSocket;
	readonly watchers: ReadonlyMap<string, DeviceWatcherSpec>;
}): boolean {
	const { envelope, heartbeatIntervalMs, nodes, sendEnvelope, socket, watchers } = options;
	const now = Date.now();
	const previous = nodes.get(envelope.nodeId);
	if (previous?.builtin === true) {
		try {
			socket.close(1008, "reserved_builtin_node_id");
		} catch {}
		return false;
	}
	if (previous?.socket !== undefined && previous.socket !== socket) {
		try {
			previous.socket.close(1000, "superseded");
		} catch {}
	}
	socket.state.nodeId = envelope.nodeId;
	const assigned = assignUniqueTargetsForNode({
		nextTargets: envelope.targets,
		nodeId: envelope.nodeId,
		nodes,
		prevSession: previous,
	});
	const negotiatedBootNonce = (envelope.extensions ?? []).includes(TSKB_EXT_FENCE_V1)
		? envelope.agentBootNonce
		: undefined;
	const session: ConnectedNodeSession = {
		...(negotiatedBootNonce === undefined
			? {}
			: {
					agentBootNonce: negotiatedBootNonce,
					devicePreemptSeq: 0,
					extensions: [TSKB_EXT_FENCE_V1],
					topologyVersion: 1,
				}),
		authActorId: socket.principal.actorId,
		authKind: socket.principal.kind,
		...(socket.principal.tokenId === undefined ? {} : { authTokenId: socket.principal.tokenId }),
		...(envelope.binaryFrames === undefined ? {} : { binaryFrames: envelope.binaryFrames }),
		connectedAtMs: now,
		exposedTargetByRawId: assigned.exposedTargetByRawId,
		...(envelope.hostname === undefined ? {} : { hostname: envelope.hostname }),
		lastHeartbeatMs: now,
		nodeId: envelope.nodeId,
		nodeName: envelope.nodeName,
		...(envelope.protocolVersion === undefined
			? {}
			: { protocolVersion: envelope.protocolVersion }),
		rawTargetByExposedId: assigned.rawTargetByExposedId,
		...(socket.remoteAddress === undefined ? {} : { remoteAddress: socket.remoteAddress }),
		socket,
		targets: assigned.targets,
		version: envelope.version,
		...(envelope.videoCodecs === undefined ? {} : { videoCodecs: envelope.videoCodecs }),
	};
	nodes.set(envelope.nodeId, session);
	sendEnvelope(
		socket,
		buildNodeHelloWelcomeEnvelope({
			blockedAppPatterns: options.blockedAppPatterns,
			envelope,
			heartbeatIntervalMs,
			negotiatedBootNonce,
			now,
		}),
	);
	for (const watcher of watchers.values()) {
		if (assigned.targets.has(watcher.targetId)) {
			sendEnvelope(socket, {
				payload: rewriteCommandPayloadToRawTarget(session, { command: "watch.upsert", watcher }),
				requestId: randomUUID(),
				type: "host.command",
			});
		}
	}
	return true;
}

export function handleNodeTextMessage(options: {
	readonly blockedAppPatterns?: readonly string[] | undefined;
	readonly deviceEventListeners: ReadonlySet<
		(nodeId: string, payload: DeviceNodeEventPayload) => void
	>;
	readonly events: DeviceEventRecord[];
	readonly heartbeatIntervalMs: number;
	readonly logger?: PluginLogger | undefined;
	readonly nodes: Map<string, ConnectedNodeSession>;
	readonly onStateChange?: (() => void) | undefined;
	readonly pending: Map<string, PendingGatewayRpc>;
	readonly raw: string;
	readonly sendEnvelope: (socket: GatewayIngressSocket, envelope: DeviceHostEnvelope) => void;
	readonly socket: GatewayIngressSocket;
	readonly watchers: Map<string, DeviceWatcherSpec>;
	readonly yieldCooldownMs: number;
}): void {
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(options.raw);
	} catch {
		options.logger?.warn("ignored invalid JSON frame from device node");
		return;
	}
	const checked = deviceNodeEnvelopeSchema.safeParse(parsedJson);
	if (!checked.success) {
		const msgType =
			typeof parsedJson === "object" && parsedJson !== null
				? (parsedJson as { readonly type?: unknown }).type
				: undefined;
		options.logger?.warn("rejected invalid device node envelope", {
			issues: checked.error.issues.slice(0, 4).map((i) => ({
				message: i.message,
				path: i.path.join("."),
			})),
			type: typeof msgType === "string" ? msgType : undefined,
		});
		if (options.socket.state.nodeId === undefined) {
			try {
				options.socket.close(1008, "invalid_node_envelope");
			} catch {}
		}
		return;
	}
	const envelope = checked.data;
	switch (envelope.type) {
		case "node.hello": {
			const accepted = applyNodeHelloHandshake({
				blockedAppPatterns: options.blockedAppPatterns,
				envelope,
				heartbeatIntervalMs: options.heartbeatIntervalMs,
				nodes: options.nodes,
				sendEnvelope: options.sendEnvelope,
				socket: options.socket,
				watchers: options.watchers,
			});
			if (accepted) options.onStateChange?.();
			break;
		}
		case "node.heartbeat": {
			if (applyNodeHeartbeat(options.nodes, options.socket, envelope)) options.onStateChange?.();
			break;
		}
		case "node.result": {
			const pending = options.pending.get(envelope.requestId);
			if (pending === undefined) return;
			clearTimeout(pending.timer);
			options.pending.delete(envelope.requestId);
			if (envelope.ok) pending.resolve(envelope.payload);
			else pending.reject(new Error(envelope.error ?? "edge_command_failed"));
			break;
		}
		case "node.event": {
			const session = options.nodes.get(envelope.nodeId);
			if (session === undefined || session.socket !== options.socket) return;
			const normalizedPayload = applyDeviceNodeEvent({
				events: options.events,
				nodes: options.nodes,
				payload: envelope.payload,
				removeOnceWatcher: (watcherId) => {
					if (options.watchers.get(watcherId)?.once === true) options.watchers.delete(watcherId);
				},
				session,
				yieldCooldownMs: options.yieldCooldownMs,
			});
			for (const listener of options.deviceEventListeners) {
				listener(envelope.nodeId, normalizedPayload);
			}
			options.onStateChange?.();
			break;
		}
	}
}

export function handleNodeBinaryMessage(options: {
	readonly binaryMediaListeners: ReadonlySet<BinaryMediaListener>;
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly pending: Map<string, PendingGatewayRpc>;
	readonly rawPacket: Uint8Array;
	readonly socket: GatewayIngressSocket;
}): void {
	const { binaryMediaListeners, nodes, pending, rawPacket, socket } = options;
	const nodeId = socket.state.nodeId;
	if (nodeId === undefined) return;
	const session = nodes.get(nodeId);
	if (session === undefined || session.socket !== socket) return;
	const decoded = decodeTskbFrame(rawPacket);
	if (decoded === null) return;

	if (decoded.kind === DeviceBinaryFrameKind.OBSERVE_BINARY) {
		if (decoded.metaBytes.byteLength === 0) return;
		let rawMeta: unknown;
		try {
			rawMeta = JSON.parse(textDecoder.decode(decoded.metaBytes));
		} catch {
			return;
		}
		const checked = deviceObserveBinaryMetaSchema.safeParse(rawMeta);
		if (!checked.success) return;
		const meta = checked.data;
		const rpc = pending.get(meta.requestId);
		if (rpc === undefined || rpc.nodeId !== nodeId) return;
		clearTimeout(rpc.timer);
		pending.delete(meta.requestId);
		const { mimeType } = unpackImageFlags(decoded.flags);
		const frame =
			decoded.payload.byteLength > 0
				? {
						base64Data: Buffer.from(
							decoded.payload.buffer,
							decoded.payload.byteOffset,
							decoded.payload.byteLength,
						).toString("base64"),
						height: meta.resolution.height,
						mimeType,
						...(meta.somAnnotated === undefined ? {} : { somAnnotated: meta.somAnnotated }),
						width: meta.resolution.width,
					}
				: undefined;
		const observation: DeviceObservationResult = {
			...(meta.activeApp === undefined ? {} : { activeApp: meta.activeApp }),
			...(meta.candidates === undefined ? {} : { candidates: meta.candidates }),
			...(meta.captureBackend === undefined ? {} : { captureBackend: meta.captureBackend }),
			capturedAtMs: meta.capturedAtMs,
			...(frame === undefined ? {} : { frame }),
			frameSeq: meta.frameSeq ?? decoded.seq,
			...(meta.frameUnavailableReason === undefined
				? {}
				: { frameUnavailableReason: meta.frameUnavailableReason }),
			...(meta.inputBackend === undefined ? {} : { inputBackend: meta.inputBackend }),
			...(meta.outputFrame === undefined ? {} : { outputFrame: meta.outputFrame }),
			...(meta.privacyBlockedReason === undefined
				? {}
				: { privacyBlockedReason: meta.privacyBlockedReason }),
			...(meta.privacyRedactedRegions === undefined
				? {}
				: { privacyRedactedRegions: meta.privacyRedactedRegions }),
			resolution: meta.resolution,
			targetId: toExposedTargetId(session, meta.targetId),
			...(meta.uiNodes === undefined ? {} : { uiNodes: meta.uiNodes }),
			...(meta.uiTreeSkippedReason === undefined
				? {}
				: { uiTreeSkippedReason: meta.uiTreeSkippedReason }),
		};
		rpc.resolve(observation);
		return;
	}

	if (
		decoded.kind === DeviceBinaryFrameKind.VIDEO_CHUNK ||
		decoded.kind === DeviceBinaryFrameKind.PREVIEW_IMAGE
	) {
		for (const listener of binaryMediaListeners) {
			try {
				listener(nodeId, rawPacket, decoded);
			} catch {}
		}
	}
}

export function invokeLocalNodeHandler(
	handler: LocalNodeCommandHandler,
	payload: DeviceHostCommandPayload,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<unknown> {
	if (signal?.aborted === true) {
		return Promise.reject(new Error("command_aborted"));
	}
	return new Promise<unknown>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => finish(() => reject(new Error("command_aborted")));
		const timer = setTimeout(
			() => finish(() => reject(new Error(`command_timeout:${payload.command}`))),
			timeoutMs,
		);
		signal?.addEventListener("abort", onAbort, { once: true });
		void handler(payload, signal).then(
			(res) => finish(() => resolve(res)),
			(err: unknown) => finish(() => reject(err instanceof Error ? err : new Error(String(err)))),
		);
	});
}

export function applyManualHumanYieldLease(input: {
	readonly events: DeviceEventRecord[];
	readonly leaseMs: number;
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly reason?: string;
	readonly recordEvent: boolean;
	readonly targetId: string;
}): {
	readonly humanOverrideUntilMs?: number;
	readonly pausedAutopilot: boolean;
	readonly stateChanged: boolean;
} | null {
	for (const session of input.nodes.values()) {
		const target = session.targets.get(input.targetId);
		if (target === undefined) continue;
		const now = Date.now();
		const hadActiveLease = target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > now;
		if (input.leaseMs <= 0) {
			if (target.humanYieldUntilMs !== undefined) {
				const cleared: DeviceTargetDescriptor = { ...target };
				delete (cleared as { humanYieldUntilMs?: number }).humanYieldUntilMs;
				session.targets.set(input.targetId, cleared);
			}
			return { pausedAutopilot: false, stateChanged: hadActiveLease };
		}
		if (!hadActiveLease || input.recordEvent) {
			session.takeoverEpoch = (session.takeoverEpoch ?? 0) + 1;
			markSessionTakeoverPreempted(session);
		}
		const untilMs = now + input.leaseMs;
		const pausedAutopilot = target.autopilot?.active === true;
		session.targets.set(input.targetId, {
			...target,
			...(target.autopilot === undefined
				? {}
				: { autopilot: { ...target.autopilot, active: false } }),
			humanYieldUntilMs: untilMs,
		});
		if (input.recordEvent) {
			appendEventRing(input.events, {
				detail: `${input.reason ?? "webui_takeover"} (lease ${input.leaseMs}ms)`,
				id: randomUUID(),
				kind: "human.intervened",
				nodeId: session.nodeId,
				occurredAtMs: now,
				targetId: input.targetId,
			});
		}
		const stateChanged = !hadActiveLease || pausedAutopilot || input.recordEvent;
		return { humanOverrideUntilMs: untilMs, pausedAutopilot, stateChanged };
	}
	return null;
}

export function applyDeviceNodeEvent(input: {
	readonly events: DeviceEventRecord[];
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly payload: DeviceNodeEventPayload;
	readonly removeOnceWatcher: (watcherId: string) => void;
	readonly session: ConnectedNodeSession;
	readonly yieldCooldownMs: number;
}): DeviceNodeEventPayload {
	const { events, nodes, removeOnceWatcher, session, yieldCooldownMs } = input;
	const payload = rewriteEventPayloadToExposedTarget(session, input.payload);
	switch (payload.event) {
		case "targets.updated": {
			session.topologyVersion = payload.topologyVersion ?? (session.topologyVersion ?? 1) + 1;
			const assigned = assignUniqueTargetsForNode({
				nextTargets: payload.targets,
				nodeId: session.nodeId,
				nodes,
				prevSession: session,
			});
			session.targets = assigned.targets;
			session.exposedTargetByRawId = assigned.exposedTargetByRawId;
			session.rawTargetByExposedId = assigned.rawTargetByExposedId;
			return { ...payload, targets: Array.from(assigned.targets.values()) };
		}
		case "watcher.triggered": {
			removeOnceWatcher(payload.watcherId);
			appendEventRing(events, {
				detail: payload.detail,
				...(payload.goalId === undefined ? {} : { goalId: payload.goalId }),
				id: randomUUID(),
				kind: "watcher.triggered",
				nodeId: session.nodeId,
				occurredAtMs: payload.occurredAtMs,
				targetId: payload.targetId,
				watcherId: payload.watcherId,
			});
			return payload;
		}
		case "human.intervened": {
			session.devicePreemptSeq = payload.devicePreemptSeq ?? (session.devicePreemptSeq ?? 0) + 1;
			if (payload.agentBootNonce !== undefined) session.agentBootNonce = payload.agentBootNonce;
			const cooldown = Math.max(payload.cooldownMs, yieldCooldownMs);
			const target = session.targets.get(payload.targetId);
			if (target !== undefined) {
				session.targets.set(payload.targetId, {
					...target,
					autopilot:
						target.autopilot === undefined ? undefined : { ...target.autopilot, active: false },
					humanYieldUntilMs: Date.now() + cooldown,
				});
			}
			appendEventRing(events, {
				detail: `${payload.reason} (cooldown ${cooldown}ms)`,
				id: randomUUID(),
				kind: "human.intervened",
				nodeId: session.nodeId,
				occurredAtMs: payload.occurredAtMs,
				targetId: payload.targetId,
			});
			return payload;
		}
		case "action_policy.status":
		case "autopilot.status": {
			const policyState =
				payload.event === "action_policy.status" ? payload.policy : payload.autopilot;
			const target = session.targets.get(payload.targetId);
			if (target !== undefined) {
				session.targets.set(payload.targetId, {
					...target,
					autopilot: policyState,
				});
			}
			appendEventRing(events, {
				detail:
					payload.reason ??
					(policyState.active
						? `Action-policy loop running (${policyState.goal ?? "subtask"})`
						: "Action-policy loop stopped"),
				...(policyState.executionId === undefined ? {} : { executionId: policyState.executionId }),
				...(policyState.goalId === undefined ? {} : { goalId: policyState.goalId }),
				id: randomUUID(),
				kind: payload.event,
				nodeId: session.nodeId,
				occurredAtMs: payload.occurredAtMs,
				targetId: payload.targetId,
			});
			return payload;
		}
	}
}

export function dispatchRemoteNodeCommand(options: {
	nodeId: string;
	payload: DeviceHostCommandPayload;
	pending: Map<string, PendingGatewayRpc>;
	sendEnvelope: (socket: GatewayIngressSocket, envelope: DeviceHostEnvelope) => void;
	signal?: AbortSignal | undefined;
	socket: GatewayIngressSocket;
	timeoutMs: number;
}): Promise<unknown> {
	const { nodeId, payload, pending, sendEnvelope, signal, socket, timeoutMs } = options;
	const requestId = randomUUID();
	return new Promise<unknown>((resolve, reject) => {
		const onAbort = () => {
			const active = pending.get(requestId);
			if (active === undefined) return;
			clearTimeout(active.timer);
			pending.delete(requestId);
			reject(new Error("command_aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			pending.delete(requestId);
			reject(new Error(`command_timeout:${payload.command}`));
		}, timeoutMs);
		if (signal?.aborted === true) {
			clearTimeout(timer);
			reject(new Error("command_aborted"));
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		pending.set(requestId, {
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
		sendEnvelope(socket, { payload, requestId, type: "host.command" });
	});
}
