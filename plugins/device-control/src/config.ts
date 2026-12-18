import { isPlainObject } from "es-toolkit";
import type { DeviceTargetDescriptor, DeviceWatcherSpec } from "@tsukaima/contracts";
import { DEFAULT_BLOCKED_APP_PATTERNS } from "./manifest.ts";

export interface DeviceControlConfig {
	readonly adminOnlyAct: boolean;
	readonly allowRemoteShell: boolean;
	readonly blockedAppPatterns: readonly string[];
	readonly commandTimeoutMs: number;
	readonly defaultAllowedApps: readonly string[];
	readonly enabled: boolean;
	readonly hostAdbEnabled: boolean;
	readonly hostAdbPollIntervalMs: number;
	readonly hostSshEnabled: boolean;
	readonly hostSshPollIntervalMs: number;
	readonly yieldCooldownMs: number;
}

export interface ConnectedDeviceNodeSummary {
	readonly authActorId?: string;
	readonly authKind?: "admin-session" | "machine-token" | "anonymous" | "builtin-host";
	readonly builtin?: boolean;
	readonly connectedAtMs: number;
	readonly hostname?: string;
	readonly lastHeartbeatMs: number;
	readonly nodeId: string;
	readonly nodeName: string;
	readonly remoteAddress?: string;
	readonly targets: readonly DeviceTargetDescriptor[];
	readonly tskbExtFenceV1?: boolean;
	readonly version: string;
}

export interface DeviceEventRecord {
	readonly detail: string;
	readonly id: string;
	readonly executionId?: string;
	readonly goalId?: string;
	readonly kind:
		| "watcher.triggered"
		| "human.intervened"
		| "autopilot.status"
		| "action_policy.status"
		| "node.disconnected";
	readonly nodeId: string;
	readonly occurredAtMs: number;
	readonly targetId: string;
	readonly watcherId?: string;
}

export interface DeviceControlSnapshot {
	readonly activeAutopilots: number;
	readonly allowRemoteShell: boolean;
	readonly enabled: boolean;
	readonly events: readonly DeviceEventRecord[];
	readonly hostAdbEnabled: boolean;
	readonly hostSshEnabled: boolean;
	readonly httpHealthEndpoint: string | null;
	readonly ingressScope: string;
	readonly listenEndpoint: string | null;
	readonly listening: boolean;
	readonly nodes: readonly ConnectedDeviceNodeSummary[];
	readonly watchers: readonly DeviceWatcherSpec[];
}

export function splitAppPatterns(raw: unknown, fallback = ""): readonly string[] {
	const source = typeof raw === "string" ? raw : fallback;
	return source
		.split(/[,\n]/u)
		.map((item) => item.trim().toLowerCase())
		.filter((item) => item.length > 0);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function parseDeviceControlConfig(raw: unknown): DeviceControlConfig {
	const record = isPlainObject(raw) ? raw : {};
	return {
		adminOnlyAct: record.adminOnlyAct !== false,
		allowRemoteShell: record.allowRemoteShell !== false,
		blockedAppPatterns: splitAppPatterns(record.blockedAppPatterns, DEFAULT_BLOCKED_APP_PATTERNS),
		commandTimeoutMs: clampInt(record.commandTimeoutMs, 15_000, 500, 120_000),
		defaultAllowedApps: splitAppPatterns(record.defaultAllowedApps, ""),
		enabled: record.enabled !== false,
		hostAdbEnabled: record.hostAdbEnabled !== false,
		hostAdbPollIntervalMs: clampInt(record.hostAdbPollIntervalMs, 10_000, 2_000, 120_000),
		hostSshEnabled: record.hostSshEnabled !== false,
		hostSshPollIntervalMs: clampInt(record.hostSshPollIntervalMs, 15_000, 2_000, 120_000),
		yieldCooldownMs: clampInt(record.yieldCooldownMs, 3_000, 0, 60_000),
	};
}
