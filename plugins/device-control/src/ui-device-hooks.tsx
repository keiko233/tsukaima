"use client";

import type {
	AdbHostStatus,
	GoalEvent,
	GoalRecord,
	MachineTokenSummary,
	SshHostStatus,
} from "@tsukaima/contracts";
import {
	usePluginGoals,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import {
	DEVICE_ADB_STATUS_RPC,
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_LIST_TOKENS_RPC,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_SSH_STATUS_RPC,
} from "./manifest.ts";
import { errorMessage } from "./ui-device-data.ts";
import {
	getCachedDeviceSnapshot,
	publishDeviceSnapshot,
	subscribeDeviceSnapshot,
} from "./ui-snapshot-store.ts";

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
 * Shared emergency stop action (P-PL-09, P-PL-17). Never disabled by pending actions or disconnect,
 * runs immediately with no confirmation dialog, toasts emergency_stop_done on success, and reports
 * any failure both via toast and via the returned result / optional callback so isolated surfaces
 * (fullscreen, pop-out, console dialog, floating viewer) display failures visibly.
 */
export function useEmergencyStop(
	setSnapshot?: (next: DeviceControlSnapshot | null) => void,
	onError?: (message: string) => void,
) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const latestRef = useRef({ onError, rpc, setSnapshot, t, toast });
	latestRef.current = { onError, rpc, setSnapshot, t, toast };

	return useCallback(async (): Promise<{ readonly error?: string; readonly ok: boolean }> => {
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
			return { ok: true };
		} catch (error) {
			const msg = errorMessage(error);
			// P-PL-09: State the failure once — inline banner when the host surface supplies onError, else toast.
			if (cur.onError !== undefined) {
				cur.onError(msg);
			} else {
				cur.toast.error(cur.t.t("action_failed"), msg);
			}
			return { error: msg, ok: false };
		}
	}, []);
}

export interface TargetGoalState {
	readonly events: readonly GoalEvent[];
	readonly goal: GoalRecord | null;
	readonly loading: boolean;
}

/** Loads the active/latest goal and its trailing events for a device target via the host API. */
export function useTargetGoal(targetId: string | null): TargetGoalState {
	const goalsApi = usePluginGoals();
	const [state, setState] = useState<TargetGoalState>({
		events: [],
		goal: null,
		loading: false,
	});

	useEffect(() => {
		if (targetId === null || goalsApi === undefined) {
			setState({ events: [], goal: null, loading: false });
			return;
		}
		let cancelled = false;
		setState((prev) => ({ ...prev, loading: true }));
		void goalsApi
			.listForTarget(targetId, { limit: 5 })
			.then(async (records) => {
				if (cancelled) return;
				const active =
					records.find(
						(g) => g.status === "running" || g.status === "waiting" || g.status === "needs_attention",
					) ??
					records[0] ??
					null;
				if (active === null) {
					setState({ events: [], goal: null, loading: false });
					return;
				}
				const events = await goalsApi
					.events(active.id, { limit: 20, tail: true })
					.catch(() => [] as readonly GoalEvent[]);
				if (cancelled) return;
				setState({ events, goal: active, loading: false });
			})
			.catch(() => {
				if (!cancelled) setState({ events: [], goal: null, loading: false });
			});
		return () => {
			cancelled = true;
		};
	}, [goalsApi, targetId]);

	return state;
}
