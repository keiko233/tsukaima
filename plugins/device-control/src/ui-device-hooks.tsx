"use client";

import type { AdbHostStatus, MachineTokenSummary, SshHostStatus } from "@tsukaima/contracts";
import { usePluginI18n, usePluginRpc, usePluginToast } from "@tsukaima/sdk/ui";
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
