import {
	TSKB_EXT_FENCE_V1,
	type DeviceHostEnvelope,
	type DeviceNodeEnvelope,
} from "@tsukaima/contracts";

import type { ConnectedNodeSession, GatewayIngressSocket } from "./ws-gateway-events.ts";

export const HEARTBEAT_INTERVAL_MS = 10_000;

export type HostWelcomeEnvelope = Extract<DeviceHostEnvelope, { type: "host.welcome" }>;

function patternsEqual(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((pattern, index) => pattern === right[index]);
}

export function buildNodeHelloWelcomeEnvelope(input: {
	readonly blockedAppPatterns?: readonly string[] | undefined;
	readonly envelope: Extract<DeviceNodeEnvelope, { type: "node.hello" }>;
	readonly heartbeatIntervalMs: number;
	readonly negotiatedBootNonce?: string | undefined;
	readonly now: number;
}): HostWelcomeEnvelope {
	const negotiatedBinary = input.envelope.binaryFrames === true;
	const negotiatedVersion = negotiatedBinary ? 2 : Math.min(input.envelope.protocolVersion ?? 1, 2);
	return {
		acceptedAtMs: input.now,
		...(input.negotiatedBootNonce === undefined
			? {}
			: {
					agentBootNonce: input.negotiatedBootNonce,
					extensions: [TSKB_EXT_FENCE_V1],
				}),
		...(negotiatedBinary
			? { binaryFrames: true, protocolVersion: 2 }
			: input.envelope.protocolVersion !== undefined || input.envelope.binaryFrames !== undefined
				? { binaryFrames: false, protocolVersion: negotiatedVersion }
				: {}),
		...(input.blockedAppPatterns === undefined || input.blockedAppPatterns.length === 0
			? {}
			: { blockedAppPatterns: [...input.blockedAppPatterns] }),
		heartbeatIntervalMs: input.heartbeatIntervalMs,
		nodeId: input.envelope.nodeId,
		type: "host.welcome",
	};
}

function buildSessionWelcomeEnvelope(input: {
	readonly acceptedAtMs: number;
	readonly blockedAppPatterns: readonly string[];
	readonly heartbeatIntervalMs: number;
	readonly session: ConnectedNodeSession;
}): HostWelcomeEnvelope {
	const { session } = input;
	return {
		acceptedAtMs: input.acceptedAtMs,
		...(session.agentBootNonce === undefined ? {} : { agentBootNonce: session.agentBootNonce }),
		...(session.binaryFrames === undefined ? {} : { binaryFrames: session.binaryFrames }),
		blockedAppPatterns: [...input.blockedAppPatterns],
		...(session.extensions === undefined ? {} : { extensions: [...session.extensions] }),
		heartbeatIntervalMs: input.heartbeatIntervalMs,
		nodeId: session.nodeId,
		...(session.protocolVersion === undefined ? {} : { protocolVersion: session.protocolVersion }),
		type: "host.welcome",
	};
}

export function createConfigSync(
	nodes: ReadonlyMap<string, ConnectedNodeSession>,
	sendEnvelope: (socket: GatewayIngressSocket, envelope: HostWelcomeEnvelope) => void,
) {
	return {
		sync(previousPatterns: readonly string[], nextPatterns: readonly string[]): void {
			if (patternsEqual(previousPatterns, nextPatterns)) return;
			const acceptedAtMs = Date.now();
			for (const session of nodes.values()) {
				const { socket } = session;
				if (socket === undefined) continue;
				sendEnvelope(
					socket,
					buildSessionWelcomeEnvelope({
						acceptedAtMs,
						blockedAppPatterns: nextPatterns,
						heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
						session,
					}),
				);
			}
		},
	};
}
