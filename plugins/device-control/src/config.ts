import { isPlainObject } from "es-toolkit";
import type { DeviceTargetDescriptor, DeviceWatcherSpec } from "@tsukaima/contracts";
import { DEFAULT_BLOCKED_APP_PATTERNS } from "./manifest.ts";

export interface DeviceControlConfig {
	readonly adminOnlyAct: boolean;
	readonly authToken: string | undefined;
	readonly autoListenEphemeral: boolean;
	readonly blockedAppPatterns: readonly string[];
	readonly commandTimeoutMs: number;
	readonly defaultAllowedApps: readonly string[];
	readonly enabled: boolean;
	readonly listenHost: string;
	readonly listenPort: number;
	readonly wsPath: string;
	readonly yieldCooldownMs: number;
}

export interface ConnectedDeviceNodeSummary {
	readonly connectedAtMs: number;
	readonly hostname?: string;
	readonly lastHeartbeatMs: number;
	readonly nodeId: string;
	readonly nodeName: string;
	readonly remoteAddress?: string;
	readonly targets: readonly DeviceTargetDescriptor[];
	readonly version: string;
}

export interface DeviceEventRecord {
	readonly detail: string;
	readonly id: string;
	readonly kind: "watcher.triggered" | "human.intervened" | "autopilot.status";
	readonly nodeId: string;
	readonly occurredAtMs: number;
	readonly targetId: string;
	readonly watcherId?: string;
}

export interface DeviceControlSnapshot {
	readonly activeAutopilots: number;
	readonly enabled: boolean;
	readonly events: readonly DeviceEventRecord[];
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
	const listenHost =
		typeof record.listenHost === "string" && record.listenHost.trim().length > 0
			? record.listenHost.trim()
			: "127.0.0.1";
	const rawPath =
		typeof record.wsPath === "string" && record.wsPath.trim().length > 0
			? record.wsPath.trim()
			: "/ws/device-node";
	const wsPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
	const authToken =
		typeof record.authToken === "string" && record.authToken.trim().length > 0
			? record.authToken.trim()
			: undefined;
	return {
		adminOnlyAct: record.adminOnlyAct !== false,
		authToken,
		autoListenEphemeral: record.autoListenEphemeral === true,
		blockedAppPatterns: splitAppPatterns(record.blockedAppPatterns, DEFAULT_BLOCKED_APP_PATTERNS),
		commandTimeoutMs: clampInt(record.commandTimeoutMs, 15_000, 500, 120_000),
		defaultAllowedApps: splitAppPatterns(record.defaultAllowedApps, ""),
		enabled: record.enabled !== false,
		listenHost,
		listenPort: clampInt(record.listenPort, 0, 0, 65_535),
		wsPath,
		yieldCooldownMs: clampInt(record.yieldCooldownMs, 3_000, 0, 60_000),
	};
}
