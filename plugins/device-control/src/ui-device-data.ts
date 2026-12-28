import type {
	AdbHostStatus,
	DeviceTargetDescriptor,
	MachineTokenSummary,
	SshHostStatus,
} from "@tsukaima/contracts";
import type { PluginI18n } from "@tsukaima/sdk";
import {
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/sdk/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
	ConnectedDeviceNodeSummary,
	DeviceControlSnapshot,
	DeviceEventRecord,
} from "./config.ts";
import {
	DEVICE_ADB_STATUS_RPC,
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_LIST_TOKENS_RPC,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_SSH_STATUS_RPC,
} from "./manifest.ts";
import {
	getCachedDeviceSnapshot,
	publishDeviceSnapshot,
	subscribeDeviceSnapshot,
} from "./ui-snapshot-store.ts";

export interface IndexedDeviceTarget {
	readonly node: ConnectedDeviceNodeSummary;
	readonly target: DeviceTargetDescriptor;
}

export interface OfflineDeviceEntry {
	readonly id: string;
	readonly label: string;
	readonly lastSeenMs: number | null;
	readonly platform: "android" | "linux";
	readonly reason?: string;
	readonly source: "adb" | "ssh" | "event";
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function platformLabel(platform: string, t: PluginI18n): string {
	if (platform === "android") return t.t("platform_android");
	if (platform === "linux") return t.t("platform_linux");
	if (platform === "macos") return t.t("platform_macos");
	if (platform === "windows") return t.t("platform_windows");
	return platform;
}

export function indexTargets(snapshot: DeviceControlSnapshot | null): IndexedDeviceTarget[] {
	if (snapshot === null) return [];
	const out: IndexedDeviceTarget[] = [];
	for (const node of snapshot.nodes) {
		for (const target of node.targets) {
			out.push({ node, target });
		}
	}
	return out;
}

export function deriveOfflineDevices(
	snapshot: DeviceControlSnapshot | null,
	adbStatus: AdbHostStatus | null,
	sshStatus: SshHostStatus | null,
): OfflineDeviceEntry[] {
	const onlineIds = new Set<string>();
	const onlineLabels = new Set<string>();
	for (const node of snapshot?.nodes ?? []) {
		for (const target of node.targets) {
			onlineIds.add(target.targetId);
			if (target.label) onlineLabels.add(target.label);
		}
	}

	const disconnectTimeByTarget = new Map<string, number>();
	for (const ev of (snapshot?.events ?? []).toReversed()) {
		if (
			ev.kind === "node.disconnected" &&
			ev.targetId &&
			!disconnectTimeByTarget.has(ev.targetId)
		) {
			disconnectTimeByTarget.set(ev.targetId, ev.occurredAtMs);
		}
	}

	const entries: OfflineDeviceEntry[] = [];
	const seen = new Set<string>();
	const coveredTargetIds = new Set<string>();

	const liveAdbSerials = new Set((adbStatus?.devices ?? []).map((dev) => dev.serial));
	for (const saved of adbStatus?.savedEndpoints ?? []) {
		if (liveAdbSerials.has(saved.endpoint)) continue;
		const id = `adb:${saved.endpoint}`;
		if (seen.has(id) || onlineIds.has(saved.endpoint)) continue;
		seen.add(id);
		coveredTargetIds.add(saved.endpoint);
		entries.push({
			id,
			label: saved.label ?? saved.endpoint,
			lastSeenMs: disconnectTimeByTarget.get(saved.endpoint) ?? null,
			platform: "android",
			...(saved.lastError ? { reason: saved.lastError } : {}),
			source: "adb",
		});
	}

	for (const host of sshStatus?.hosts ?? []) {
		if (host.connected) continue;
		const id = `ssh:${host.hostId}`;
		const candidateTargetId = host.linuxTargetId ?? `linux:${host.hostId}`;
		if (seen.has(id) || (host.linuxTargetId && onlineIds.has(host.linuxTargetId))) continue;
		seen.add(id);
		coveredTargetIds.add(candidateTargetId);
		entries.push({
			id,
			label: host.label ?? host.hostId,
			lastSeenMs:
				disconnectTimeByTarget.get(candidateTargetId) ??
				(host.linuxTargetId ? (disconnectTimeByTarget.get(host.linuxTargetId) ?? null) : null),
			platform: "linux",
			...(host.lastError ? { reason: host.lastError } : {}),
			source: "ssh",
		});
	}

	for (const ev of (snapshot?.events ?? []).toReversed()) {
		if (ev.kind !== "node.disconnected") continue;
		if (!ev.targetId || onlineIds.has(ev.targetId) || coveredTargetIds.has(ev.targetId)) continue;
		const id = `event:${ev.targetId}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const isAndroid = ev.targetId.startsWith("android:") || ev.targetId.includes("adb");
		entries.push({
			id,
			label: ev.targetId,
			lastSeenMs: ev.occurredAtMs,
			platform: isAndroid ? "android" : "linux",
			...(ev.detail ? { reason: ev.detail } : {}),
			source: "event",
		});
	}

	return entries;
}

export function isSameDay(a: Date, b: Date): boolean {
	return (
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate()
	);
}

/** CP-04 time format: HH:mm today, Yesterday, weekday within 7 days, else short date. */
export function formatRelativeTime(timestampMs: number, t: PluginI18n, nowMs = Date.now()): string {
	const date = new Date(timestampMs);
	const now = new Date(nowMs);
	if (Number.isNaN(date.getTime())) return "";
	if (isSameDay(date, now)) {
		return new Intl.DateTimeFormat(t.locales, {
			hour: "2-digit",
			hour12: false,
			minute: "2-digit",
		}).format(date);
	}
	const yesterday = new Date(now);
	yesterday.setDate(now.getDate() - 1);
	if (isSameDay(date, yesterday)) {
		return t.t("time_yesterday");
	}
	const diffDays = Math.abs(nowMs - timestampMs) / 86_400_000;
	if (diffDays < 7) {
		return new Intl.DateTimeFormat(t.locales, { weekday: "short" }).format(date);
	}
	return new Intl.DateTimeFormat(t.locales, { day: "numeric", month: "short" }).format(date);
}

export function formatTimeClock(timestampMs: number, t: PluginI18n): string {
	const date = new Date(timestampMs);
	if (Number.isNaN(date.getTime())) return "";
	return new Intl.DateTimeFormat(t.locales, {
		hour: "2-digit",
		hour12: false,
		minute: "2-digit",
	}).format(date);
}

export interface TargetStateSummary {
	readonly actingLabel: string;
	readonly statusKey: StatusKey;
	readonly stateShort: string;
	readonly subtitle: string;
}

export function buildTargetState(
	target: DeviceTargetDescriptor,
	t: PluginI18n,
	takingOver = false,
	nowMs = Date.now(),
): TargetStateSummary {
	const humanActive =
		takingOver || (target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > nowMs);
	const canCapture = target.capabilities.includes("frame.capture");
	const platform = platformLabel(target.platform, t);
	const sep = t.locale.toLowerCase().startsWith("zh") ? "，" : ", ";

	if (humanActive) {
		const stateShort = t.t("state_acting_human");
		return {
			actingLabel: stateShort,
			stateShort,
			statusKey: "wait",
			subtitle: `${platform}${sep}${stateShort}`,
		};
	}
	if (target.autopilot?.active === true) {
		return {
			actingLabel: t.t("state_acting_tsukaima"),
			stateShort: t.t("state_goal_running"),
			statusKey: "run",
			subtitle: `${platform}${sep}${t.t("state_goal_running")}`,
		};
	}
	if (!canCapture) {
		const stateShort = t.t("state_headless");
		return {
			actingLabel: stateShort,
			stateShort,
			statusKey: "on",
			subtitle: `${platform}${sep}${stateShort}`,
		};
	}
	const stateShort = t.t("state_online_idle");
	return {
		actingLabel: stateShort,
		stateShort,
		statusKey: "on",
		subtitle: `${platform}${sep}${stateShort}`,
	};
}

export function eventKindLabel(kind: DeviceEventRecord["kind"], t: PluginI18n): string {
	switch (kind) {
		case "watcher.triggered":
			return t.t("event_watcher_triggered");
		case "human.intervened":
			return t.t("event_human_intervened");
		case "autopilot.status":
		case "action_policy.status":
			return t.t("event_autopilot_status");
		case "node.disconnected":
			return t.t("event_node_disconnected");
	}
}

export function eventKindToStatus(kind: DeviceEventRecord["kind"]): StatusKey {
	switch (kind) {
		case "watcher.triggered":
			return "ok";
		case "human.intervened":
			return "wait";
		case "autopilot.status":
		case "action_policy.status":
			return "run";
		case "node.disconnected":
			return "bad";
	}
}

export function deriveTargetLedgerSteps(
	target: DeviceTargetDescriptor,
	events: readonly DeviceEventRecord[],
	t: PluginI18n,
): {
	readonly goalId: string | undefined;
	readonly goalTitle: string | undefined;
	readonly steps: LedgerStep[];
} {
	const matching = events.filter((ev) => ev.targetId === target.targetId).slice(-8);
	const latestGoalEvent = matching.toReversed().find((ev) => ev.goalId !== undefined);
	const goalTitle = target.autopilot?.goal;
	const goalId = latestGoalEvent?.goalId;
	const steps: LedgerStep[] = matching.map((ev) => {
		const title = eventKindLabel(ev.kind, t);
		return {
			...(ev.detail && ev.detail !== title ? { detail: ev.detail } : {}),
			id: ev.id,
			meta: formatTimeClock(ev.occurredAtMs, t),
			state: eventKindToStatus(ev.kind),
			title,
		};
	});
	if (target.autopilot?.active === true) {
		steps.push({
			id: `live-policy:${target.targetId}`,
			meta: t.t("stage_live"),
			state: "run",
			title: target.autopilot.goal ?? t.t("autopilot_active"),
		});
	}
	return { goalId, goalTitle, steps };
}

export function useDeviceSnapshot() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [snapshot, setSnapshotState] = useState<DeviceControlSnapshot | null>(() =>
		getCachedDeviceSnapshot(),
	);
	const [loading, setLoading] = useState(() => getCachedDeviceSnapshot() === null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const feedbackRef = useRef({ t, toast });
	feedbackRef.current = { t, toast };

	const setSnapshot = useCallback((next: DeviceControlSnapshot | null) => {
		setSnapshotState(next);
		if (next !== null) publishDeviceSnapshot(next);
	}, []);

	const loadSnapshot = useCallback(
		async (silent = false) => {
			try {
				const next = await rpc.call<DeviceControlSnapshot>(DEVICE_SNAPSHOT_RPC);
				if (next !== null && typeof next === "object" && Array.isArray(next.nodes)) {
					setSnapshot(next);
					setLoadError(null);
				}
			} catch (error) {
				const msg = errorMessage(error);
				setLoadError(msg);
				if (!silent) {
					feedbackRef.current.toast.error(feedbackRef.current.t.t("action_failed"), msg);
				}
			} finally {
				setLoading(false);
			}
		},
		[rpc, setSnapshot],
	);

	useEffect(() => {
		const unsubscribe = subscribeDeviceSnapshot((next) => {
			setSnapshotState(next);
			setLoading(false);
			setLoadError(null);
		});
		void loadSnapshot();
		return unsubscribe;
	}, [loadSnapshot]);

	return { loadError, loadSnapshot, loading, setSnapshot, snapshot };
}

export interface DeviceMetadataState {
	readonly adbStatus: AdbHostStatus | null;
	readonly sshStatus: SshHostStatus | null;
	readonly tokenCount: number | null;
}

let latestMetadata: DeviceMetadataState = {
	adbStatus: null,
	sshStatus: null,
	tokenCount: null,
};
const metadataListeners = new Set<(state: DeviceMetadataState) => void>();

export function publishDeviceMetadata(patch: Partial<DeviceMetadataState>): void {
	latestMetadata = { ...latestMetadata, ...patch };
	for (const listener of metadataListeners) {
		try {
			listener(latestMetadata);
		} catch {}
	}
}

export function useDeviceMetadataState(): DeviceMetadataState {
	const [state, setState] = useState<DeviceMetadataState>(() => latestMetadata);
	useEffect(() => {
		metadataListeners.add(setState);
		setState(latestMetadata);
		return () => {
			metadataListeners.delete(setState);
		};
	}, []);
	return state;
}

export function useSidebarMetadata(): DeviceMetadataState {
	const rpc = usePluginRpc();
	const state = useDeviceMetadataState();

	useEffect(() => {
		let cancelled = false;
		void rpc
			.call<AdbHostStatus>(DEVICE_ADB_STATUS_RPC)
			.then((res) => {
				if (!cancelled && res && Array.isArray(res.devices)) {
					publishDeviceMetadata({ adbStatus: res });
				}
			})
			.catch(() => {});
		void rpc
			.call<SshHostStatus>(DEVICE_SSH_STATUS_RPC)
			.then((res) => {
				if (!cancelled && res && Array.isArray(res.hosts)) {
					publishDeviceMetadata({ sshStatus: res });
				}
			})
			.catch(() => {});
		void rpc
			.call<readonly MachineTokenSummary[]>(DEVICE_LIST_TOKENS_RPC)
			.then((res) => {
				if (!cancelled && Array.isArray(res)) {
					publishDeviceMetadata({ tokenCount: res.length });
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [rpc]);

	return state;
}

/**
 * Shared emergency stop action (P-PL-09). Never disabled by pending actions or disconnect,
 * runs immediately with no confirmation dialog, and toasts emergency_stop_done on success.
 */
export function useEmergencyStop(setSnapshot?: (next: DeviceControlSnapshot | null) => void) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const latestRef = useRef({ rpc, setSnapshot, t, toast });
	latestRef.current = { rpc, setSnapshot, t, toast };

	return useCallback(async () => {
		const cur = latestRef.current;
		try {
			const res = await cur.rpc.call<{ readonly snapshot?: DeviceControlSnapshot }>(
				DEVICE_EMERGENCY_STOP_RPC,
				{ clearWatchers: false },
			);
			if (res?.snapshot !== undefined) {
				publishDeviceSnapshot(res.snapshot);
				cur.setSnapshot?.(res.snapshot);
			}
			cur.toast.success(cur.t.t("emergency_stop_done"));
		} catch (error) {
			cur.toast.error(cur.t.t("action_failed"), errorMessage(error));
		}
	}, []);
}
