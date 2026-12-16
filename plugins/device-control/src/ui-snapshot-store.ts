import type { DeviceControlSnapshot } from "./config.ts";

type SnapshotListener = (snapshot: DeviceControlSnapshot) => void;

let latestSnapshot: DeviceControlSnapshot | null = null;
const listeners = new Set<SnapshotListener>();

export function getCachedDeviceSnapshot(): DeviceControlSnapshot | null {
	return latestSnapshot;
}

export function publishDeviceSnapshot(snapshot: DeviceControlSnapshot): void {
	latestSnapshot = snapshot;
	for (const listener of listeners) {
		try {
			listener(snapshot);
		} catch {}
	}
}

export function subscribeDeviceSnapshot(listener: SnapshotListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
