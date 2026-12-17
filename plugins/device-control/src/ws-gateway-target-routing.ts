import type {
	DeviceActResult,
	DeviceExecResult,
	DeviceHostCommandPayload,
	DeviceNodeEventPayload,
	DeviceObservationResult,
	DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import type { LocalNodeMountSpec } from "./ws-gateway.ts";
import type { ConnectedNodeSession } from "./ws-gateway-events.ts";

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
	return {
		authActorId: "host",
		authKind: "builtin-host",
		builtin: true,
		connectedAtMs: existing?.connectedAtMs ?? now,
		exposedTargetByRawId: assigned.exposedTargetByRawId,
		...(spec.hostname === undefined ? {} : { hostname: spec.hostname }),
		lastHeartbeatMs: now,
		localHandler: spec.handler,
		nodeId: spec.nodeId,
		nodeName: spec.nodeName,
		rawTargetByExposedId: assigned.rawTargetByExposedId,
		targets: assigned.targets,
		version: spec.version,
	};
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
