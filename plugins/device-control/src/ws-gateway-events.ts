import { randomUUID } from "node:crypto";
import type {
	DeviceHostCommandPayload,
	DeviceNodeEventPayload,
	DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import type { PluginIngressPrincipal, PluginIngressSocket } from "@tsukaima/sdk";
import type { DeviceEventRecord } from "./config.ts";

export interface GatewaySocketData {
	nodeId: string | undefined;
	readonly principal: PluginIngressPrincipal;
}

export type GatewayIngressSocket = PluginIngressSocket<GatewaySocketData>;

export type LocalNodeCommandHandler = (
	payload: DeviceHostCommandPayload,
	signal?: AbortSignal,
) => Promise<unknown>;

export interface ConnectedNodeSession {
	readonly authActorId: string;
	readonly authKind: PluginIngressPrincipal["kind"] | "builtin-host";
	readonly builtin?: boolean;
	readonly connectedAtMs: number;
	hostname?: string;
	lastHeartbeatMs: number;
	readonly localHandler?: LocalNodeCommandHandler;
	readonly nodeId: string;
	nodeName: string;
	readonly remoteAddress?: string;
	readonly socket?: GatewayIngressSocket;
	targets: Map<string, DeviceTargetDescriptor>;
	version: string;
}

export interface PendingGatewayRpc {
	readonly nodeId: string;
	readonly reject: (error: Error) => void;
	readonly resolve: (payload: unknown) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_EVENT_RING = 32;

export function appendEventRing(events: DeviceEventRecord[], record: DeviceEventRecord): void {
	events.push(record);
	if (events.length > MAX_EVENT_RING) {
		events.splice(0, events.length - MAX_EVENT_RING);
	}
}

export function applyDeviceNodeEvent(input: {
	readonly events: DeviceEventRecord[];
	readonly payload: DeviceNodeEventPayload;
	readonly removeOnceWatcher: (watcherId: string) => void;
	readonly session: ConnectedNodeSession;
	readonly yieldCooldownMs: number;
}): void {
	const { events, payload, removeOnceWatcher, session, yieldCooldownMs } = input;
	switch (payload.event) {
		case "targets.updated": {
			session.targets = new Map(payload.targets.map((t) => [t.targetId, t]));
			break;
		}
		case "watcher.triggered": {
			removeOnceWatcher(payload.watcherId);
			appendEventRing(events, {
				detail: payload.detail,
				id: randomUUID(),
				kind: "watcher.triggered",
				nodeId: session.nodeId,
				occurredAtMs: payload.occurredAtMs,
				targetId: payload.targetId,
				watcherId: payload.watcherId,
			});
			break;
		}
		case "human.intervened": {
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
			break;
		}
		case "autopilot.status": {
			const target = session.targets.get(payload.targetId);
			if (target !== undefined) {
				session.targets.set(payload.targetId, {
					...target,
					autopilot: payload.autopilot,
				});
			}
			appendEventRing(events, {
				detail:
					payload.reason ??
					(payload.autopilot.active
						? `Autopilot running (${payload.autopilot.goal ?? "goal"})`
						: "Autopilot stopped"),
				id: randomUUID(),
				kind: "autopilot.status",
				nodeId: session.nodeId,
				occurredAtMs: payload.occurredAtMs,
				targetId: payload.targetId,
			});
			break;
		}
	}
}
