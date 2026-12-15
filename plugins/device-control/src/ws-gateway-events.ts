import { randomUUID } from "node:crypto";
import type {
	DeviceHostCommandPayload,
	DeviceHostEnvelope,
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
				...(payload.goalId === undefined ? {} : { goalId: payload.goalId }),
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
			break;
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
