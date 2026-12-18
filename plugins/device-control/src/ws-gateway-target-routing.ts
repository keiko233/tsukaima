import type {
	DeviceActResult,
	DeviceExecResult,
	DeviceHostCommandPayload,
	DeviceNodeEventPayload,
	DeviceObservationResult,
	DeviceTargetDescriptor,
	DeviceUiNode,
} from "@tsukaima/contracts";
import type { LocalNodeMountSpec } from "./ws-gateway.ts";
import type {
	ConnectedNodeSession,
	GatewayIngressSocket,
	PendingGatewayRpc,
} from "./ws-gateway-events.ts";

const MAX_TARGET_ID_LEN = 128;

export interface AssignedNodeTargets {
	readonly exposedTargetByRawId: Map<string, string>;
	readonly rawTargetByExposedId: Map<string, string>;
	readonly targets: Map<string, DeviceTargetDescriptor>;
}

function sanitizeTargetSegment(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._:@-]+/gu, "-");
	return cleaned.length > 0 ? cleaned : "node";
}

export function mergeTargetDescriptorsPreservingYield(
	nextTargets: readonly DeviceTargetDescriptor[],
	prevTargets?: ReadonlyMap<string, DeviceTargetDescriptor>,
): Map<string, DeviceTargetDescriptor> {
	const now = Date.now();
	return new Map(
		nextTargets.map((t) => {
			const oldYield = prevTargets?.get(t.targetId)?.humanYieldUntilMs;
			const keepYield =
				oldYield !== undefined &&
				oldYield > now &&
				(t.humanYieldUntilMs === undefined || t.humanYieldUntilMs < oldYield);
			return [t.targetId, keepYield ? { ...t, humanYieldUntilMs: oldYield } : t];
		}),
	);
}

function isSameActiveApp(
	left: DeviceTargetDescriptor["activeApp"],
	right: DeviceTargetDescriptor["activeApp"],
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined) return false;
	return (
		left.appId === right.appId &&
		left.packageName === right.packageName &&
		left.pid === right.pid &&
		left.title === right.title &&
		left.windowId === right.windowId
	);
}

function isSameAutopilotState(
	left: DeviceTargetDescriptor["autopilot"],
	right: DeviceTargetDescriptor["autopilot"],
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined) return false;
	return (
		left.active === right.active &&
		left.backendUrl === right.backendUrl &&
		left.fps === right.fps &&
		left.framesProcessed === right.framesProcessed &&
		left.goal === right.goal &&
		left.lastActionSummary === right.lastActionSummary &&
		left.model === right.model &&
		left.startedAtMs === right.startedAtMs
	);
}

function isSameTargetDescriptorSemantic(
	left: DeviceTargetDescriptor,
	right: DeviceTargetDescriptor,
	nowMs: number,
): boolean {
	if (
		left.targetId !== right.targetId ||
		left.label !== right.label ||
		left.platform !== right.platform ||
		left.nodeId !== right.nodeId ||
		left.captureBackend !== right.captureBackend ||
		left.inputBackend !== right.inputBackend ||
		left.resolution.width !== right.resolution.width ||
		left.resolution.height !== right.resolution.height ||
		left.capabilities.length !== right.capabilities.length
	) {
		return false;
	}
	for (let i = 0; i < left.capabilities.length; i += 1) {
		if (left.capabilities[i] !== right.capabilities[i]) return false;
	}
	const leftYieldActive = left.humanYieldUntilMs !== undefined && left.humanYieldUntilMs > nowMs;
	const rightYieldActive = right.humanYieldUntilMs !== undefined && right.humanYieldUntilMs > nowMs;
	if (leftYieldActive !== rightYieldActive) return false;
	return (
		isSameActiveApp(left.activeApp, right.activeApp) &&
		isSameAutopilotState(left.autopilot, right.autopilot)
	);
}

export function areTargetMapsSemanticallyEqual(
	left: ReadonlyMap<string, DeviceTargetDescriptor>,
	right: ReadonlyMap<string, DeviceTargetDescriptor>,
	nowMs = Date.now(),
): boolean {
	if (left.size !== right.size) return false;
	for (const [targetId, leftTarget] of left) {
		const rightTarget = right.get(targetId);
		if (
			rightTarget === undefined ||
			!isSameTargetDescriptorSemantic(leftTarget, rightTarget, nowMs)
		) {
			return false;
		}
	}
	return true;
}

export function hasMountedNodeChanged(
	existing: ConnectedNodeSession | undefined,
	next: {
		readonly hostname?: string;
		readonly nodeName: string;
		readonly targets: ReadonlyMap<string, DeviceTargetDescriptor>;
		readonly version: string;
	},
	nowMs = Date.now(),
): boolean {
	if (existing === undefined) return true;
	if (
		existing.hostname !== next.hostname ||
		existing.nodeName !== next.nodeName ||
		existing.version !== next.version
	) {
		return true;
	}
	return !areTargetMapsSemanticallyEqual(existing.targets, next.targets, nowMs);
}

/**
 * Generates a deterministic, contract-safe (`<= 128` chars) disambiguated `targetId`
 * when two distinct connected nodes advertise the same raw `targetId`.
 */
export function buildDisambiguatedTargetId(
	rawTargetId: string,
	nodeId: string,
	occupied: ReadonlySet<string>,
): string {
	const safeNode = sanitizeTargetSegment(nodeId);
	const makeCandidate = (suffix: string): string => {
		const tail = `@${safeNode}${suffix}`;
		const maxHead = Math.max(1, MAX_TARGET_ID_LEN - tail.length);
		const head = rawTargetId.slice(0, maxHead);
		return `${head}${tail}`.slice(0, MAX_TARGET_ID_LEN);
	};

	let candidate = makeCandidate("");
	if (!occupied.has(candidate)) return candidate;
	for (let attempt = 2; attempt < 1_000; attempt += 1) {
		candidate = makeCandidate(`-${attempt}`);
		if (!occupied.has(candidate)) return candidate;
	}
	return candidate;
}

export function assignUniqueTargetsForNode(options: {
	readonly nextTargets: readonly DeviceTargetDescriptor[];
	readonly nodeId: string;
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly prevSession?: ConnectedNodeSession | undefined;
}): AssignedNodeTargets {
	const { nextTargets, nodeId, nodes, prevSession } = options;
	const occupied = new Set<string>();
	for (const session of nodes.values()) {
		if (session.nodeId === nodeId) continue;
		for (const targetId of session.targets.keys()) {
			occupied.add(targetId);
		}
	}

	const now = Date.now();
	const targets = new Map<string, DeviceTargetDescriptor>();
	const exposedTargetByRawId = new Map<string, string>();
	const rawTargetByExposedId = new Map<string, string>();

	for (const descriptor of nextTargets) {
		const rawId = descriptor.targetId;
		const previousExposedId = prevSession?.exposedTargetByRawId?.get(rawId);
		let exposedId: string;
		if (previousExposedId !== undefined && !occupied.has(previousExposedId)) {
			exposedId = previousExposedId;
		} else if (!occupied.has(rawId)) {
			exposedId = rawId;
		} else {
			exposedId = buildDisambiguatedTargetId(rawId, nodeId, occupied);
		}
		occupied.add(exposedId);

		const oldYield =
			prevSession?.targets.get(exposedId)?.humanYieldUntilMs ??
			prevSession?.targets.get(rawId)?.humanYieldUntilMs;
		const keepYield =
			oldYield !== undefined &&
			oldYield > now &&
			(descriptor.humanYieldUntilMs === undefined || descriptor.humanYieldUntilMs < oldYield);
		const finalDescriptor: DeviceTargetDescriptor = {
			...descriptor,
			...(keepYield ? { humanYieldUntilMs: oldYield } : {}),
			targetId: exposedId,
		};
		targets.set(exposedId, finalDescriptor);
		if (exposedId !== rawId) {
			exposedTargetByRawId.set(rawId, exposedId);
			rawTargetByExposedId.set(exposedId, rawId);
		}
	}

	return { exposedTargetByRawId, rawTargetByExposedId, targets };
}

export function toRawTargetId(
	session: Pick<ConnectedNodeSession, "rawTargetByExposedId"> | undefined,
	exposedTargetId: string,
): string {
	return session?.rawTargetByExposedId?.get(exposedTargetId) ?? exposedTargetId;
}

export function toExposedTargetId(
	session: Pick<ConnectedNodeSession, "exposedTargetByRawId"> | undefined,
	rawTargetId: string,
): string {
	return session?.exposedTargetByRawId?.get(rawTargetId) ?? rawTargetId;
}

export function rewriteCommandPayloadToRawTarget(
	session: Pick<ConnectedNodeSession, "rawTargetByExposedId"> | undefined,
	payload: DeviceHostCommandPayload,
): DeviceHostCommandPayload {
	const map = session?.rawTargetByExposedId;
	if (map === undefined || map.size === 0) return payload;

	switch (payload.command) {
		case "observe": {
			const rawId = map.get(payload.options.targetId);
			return rawId === undefined
				? payload
				: { ...payload, options: { ...payload.options, targetId: rawId } };
		}
		case "act": {
			const rawId = map.get(payload.request.targetId);
			return rawId === undefined
				? payload
				: { ...payload, request: { ...payload.request, targetId: rawId } };
		}
		case "act.chunk": {
			const rawId = map.get(payload.targetId);
			return rawId === undefined ? payload : { ...payload, targetId: rawId };
		}
		case "exec": {
			const rawId = map.get(payload.request.targetId);
			return rawId === undefined
				? payload
				: { ...payload, request: { ...payload.request, targetId: rawId } };
		}
		case "watch.upsert": {
			const rawId = map.get(payload.watcher.targetId);
			return rawId === undefined
				? payload
				: { ...payload, watcher: { ...payload.watcher, targetId: rawId } };
		}
		case "action_policy":
		case "autopilot": {
			if (payload.request.targetId === undefined) return payload;
			const rawId = map.get(payload.request.targetId);
			return rawId === undefined
				? payload
				: { ...payload, request: { ...payload.request, targetId: rawId } };
		}
		case "emergency_stop":
		case "stream.stop":
		case "stream.keyframe": {
			if (payload.targetId === undefined) return payload;
			const rawId = map.get(payload.targetId);
			return rawId === undefined ? payload : { ...payload, targetId: rawId };
		}
		case "stream.start": {
			const rawId = map.get(payload.targetId);
			return rawId === undefined ? payload : { ...payload, targetId: rawId };
		}
		case "watch.remove":
			return payload;
	}
}

export function rewriteEventPayloadToExposedTarget(
	session: Pick<ConnectedNodeSession, "exposedTargetByRawId">,
	payload: DeviceNodeEventPayload,
): DeviceNodeEventPayload {
	if (payload.event === "targets.updated") return payload;
	const exposedId = toExposedTargetId(session, payload.targetId);
	return exposedId === payload.targetId ? payload : { ...payload, targetId: exposedId };
}

export function rewriteObservationToExposedTarget(
	session: Pick<ConnectedNodeSession, "exposedTargetByRawId"> | undefined,
	observation: DeviceObservationResult,
): DeviceObservationResult {
	const exposedId = toExposedTargetId(session, observation.targetId);
	return exposedId === observation.targetId ? observation : { ...observation, targetId: exposedId };
}

export function rewriteActResultToExposedTarget(
	session: Pick<ConnectedNodeSession, "exposedTargetByRawId"> | undefined,
	result: DeviceActResult,
): DeviceActResult {
	const exposedId = toExposedTargetId(session, result.targetId);
	const observation =
		result.observation === undefined
			? undefined
			: rewriteObservationToExposedTarget(session, result.observation);
	if (exposedId === result.targetId && observation === result.observation) {
		return result;
	}
	return {
		...result,
		...(observation === undefined ? {} : { observation }),
		targetId: exposedId,
	};
}

export function rewriteExecResultToExposedTarget(
	session: Pick<ConnectedNodeSession, "exposedTargetByRawId"> | undefined,
	result: DeviceExecResult,
): DeviceExecResult {
	const exposedId = toExposedTargetId(session, result.targetId);
	return exposedId === result.targetId ? result : { ...result, targetId: exposedId };
}

function hasTargetTopologyChanged(
	prevTargets: ReadonlyMap<string, DeviceTargetDescriptor>,
	nextTargets: ReadonlyMap<string, DeviceTargetDescriptor>,
): boolean {
	if (prevTargets.size !== nextTargets.size) return true;
	for (const [tid, prev] of prevTargets) {
		const next = nextTargets.get(tid);
		if (
			next === undefined ||
			prev.resolution.width !== next.resolution.width ||
			prev.resolution.height !== next.resolution.height
		) {
			return true;
		}
	}
	return false;
}

export function buildMountedLocalSession(options: {
	readonly existing: ConnectedNodeSession | undefined;
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly now: number;
	readonly spec: LocalNodeMountSpec;
}): ConnectedNodeSession {
	const { existing, nodes, now, spec } = options;
	const assigned = assignUniqueTargetsForNode({
		nextTargets: spec.targets,
		nodeId: spec.nodeId,
		nodes,
		prevSession: existing,
	});
	const prevTopology = existing?.topologyVersion ?? 1;
	const topologyVersion =
		existing !== undefined && hasTargetTopologyChanged(existing.targets, assigned.targets)
			? prevTopology + 1
			: prevTopology;
	return {
		...(existing?.agentBootNonce === undefined ? {} : { agentBootNonce: existing.agentBootNonce }),
		authActorId: "host",
		authKind: "builtin-host",
		builtin: true,
		connectedAtMs: existing?.connectedAtMs ?? now,
		devicePreemptSeq: existing?.devicePreemptSeq ?? 0,
		exposedTargetByRawId: assigned.exposedTargetByRawId,
		...(spec.hostname === undefined ? {} : { hostname: spec.hostname }),
		lastHeartbeatMs: now,
		localHandler: spec.handler,
		nodeId: spec.nodeId,
		nodeName: spec.nodeName,
		rawTargetByExposedId: assigned.rawTargetByExposedId,
		...(existing?.takeoverEpoch === undefined ? {} : { takeoverEpoch: existing.takeoverEpoch }),
		targets: assigned.targets,
		topologyVersion,
		version: spec.version,
	};
}

export function detachRemoteNodeSession(options: {
	readonly disconnectListeners: ReadonlySet<(nodeId: string, targetIds: readonly string[]) => void>;
	readonly latestUiNodes: Map<string, readonly DeviceUiNode[]>;
	readonly nodeId: string;
	readonly nodes: Map<string, ConnectedNodeSession>;
	readonly onStateChange?: (() => void) | undefined;
	readonly pending: Map<string, PendingGatewayRpc>;
	readonly socket: GatewayIngressSocket;
}): void {
	const { disconnectListeners, latestUiNodes, nodeId, nodes, onStateChange, pending, socket } =
		options;
	const session = nodes.get(nodeId);
	if (session === undefined || session.socket !== socket) return;
	const detachedTargetIds = [...session.targets.keys()];
	for (const targetId of detachedTargetIds) latestUiNodes.delete(targetId);
	nodes.delete(nodeId);
	for (const listener of disconnectListeners) listener(nodeId, detachedTargetIds);
	for (const [reqId, rpc] of pending) {
		if (rpc.nodeId === nodeId) {
			clearTimeout(rpc.timer);
			rpc.reject(new Error(`node_disconnected:${nodeId}`));
			pending.delete(reqId);
		}
	}
	onStateChange?.();
}

export function disconnectSessionsMatchingToken(options: {
	readonly detachNode: (
		nodeId: string,
		socket: NonNullable<ConnectedNodeSession["socket"]>,
	) => void;
	readonly nodes: ReadonlyMap<string, ConnectedNodeSession>;
	readonly sockets: Set<NonNullable<ConnectedNodeSession["socket"]>>;
	readonly tokenId: string;
}): number {
	const { detachNode, nodes, sockets, tokenId } = options;
	let disconnected = 0;
	for (const [nodeId, session] of Array.from(nodes.entries())) {
		if (session.builtin === true || session.socket === undefined) continue;
		if (session.authTokenId !== tokenId) continue;
		sockets.delete(session.socket);
		detachNode(nodeId, session.socket);
		try {
			session.socket.close(1008, "token_revoked");
		} catch {}
		disconnected += 1;
	}
	for (const socket of Array.from(sockets)) {
		if (socket.principal.tokenId !== tokenId) continue;
		sockets.delete(socket);
		try {
			socket.close(1008, "token_revoked");
		} catch {}
	}
	return disconnected;
}

const localRefreshCooldownState = new WeakMap<
	object,
	{ inFlight: Promise<void> | undefined; lastFinishedAtMs: number }
>();

export async function runThrottledLocalRefresh(
	owner: object,
	hooks: ReadonlyMap<string, () => Promise<void>>,
	cooldownMs = 5_000,
	nowMs = Date.now(),
): Promise<void> {
	if (hooks.size === 0) return;
	let state = localRefreshCooldownState.get(owner);
	if (state === undefined) {
		state = { inFlight: undefined, lastFinishedAtMs: -Infinity };
		localRefreshCooldownState.set(owner, state);
	}
	if (state.inFlight !== undefined) return await state.inFlight;
	if (nowMs - state.lastFinishedAtMs < cooldownMs) return;
	const current = state;
	const run = Promise.allSettled(Array.from(hooks.values(), (fn) => fn())).then(() => {
		current.lastFinishedAtMs = Date.now();
		if (current.inFlight === run) current.inFlight = undefined;
	});
	current.inFlight = run;
	await run;
}
