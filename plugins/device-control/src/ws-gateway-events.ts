import { randomUUID } from "node:crypto";
import type {
	DeviceHostCommandPayload,
	DeviceNodeEventPayload,
	DeviceTargetDescriptor,
	DeviceWatcherSpec,
} from "@tsukaima/contracts";
import type { PluginIngressPrincipal, PluginIngressSocket } from "@tsukaima/sdk";
import type {
	ConnectedDeviceNodeSummary,
	DeviceControlConfig,
	DeviceControlSnapshot,
	DeviceEventRecord,
} from "./config.ts";
import { DEVICE_CONTROL_INGRESS_SCOPE } from "./manifest.ts";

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
}): { readonly humanOverrideUntilMs?: number; readonly pausedAutopilot: boolean } | null {
	for (const session of input.nodes.values()) {
		const target = session.targets.get(input.targetId);
		if (target === undefined) continue;
		const now = Date.now();
		if (input.leaseMs <= 0) {
			const cleared: DeviceTargetDescriptor = { ...target };
			delete (cleared as { humanYieldUntilMs?: number }).humanYieldUntilMs;
			session.targets.set(input.targetId, cleared);
			return { pausedAutopilot: false };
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
		return { humanOverrideUntilMs: untilMs, pausedAutopilot };
	}
	return null;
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
			session.targets = mergeTargetDescriptorsPreservingYield(payload.targets, session.targets);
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
