import { useSyncExternalStore } from "react";

const STORAGE_KEY = "tsukaima.webui.pinned-plugins.v1";
const DEFAULT_PINNED: readonly string[] = ["device-control"];

let cachedRaw: string | null | undefined;
let cachedList: readonly string[] = DEFAULT_PINNED;
const listeners = new Set<() => void>();

function notify(): void {
	for (const listener of listeners) listener();
}

export function readPinnedPlugins(): readonly string[] {
	if (typeof window === "undefined") return DEFAULT_PINNED;
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		if (raw === cachedRaw) return cachedList;
		cachedRaw = raw;
		if (raw === null) {
			cachedList = DEFAULT_PINNED;
			return cachedList;
		}
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) {
			cachedList = DEFAULT_PINNED;
			return cachedList;
		}
		cachedList = parsed.filter(
			(item): item is string => typeof item === "string" && item.length > 0,
		);
		return cachedList;
	} catch {
		cachedList = DEFAULT_PINNED;
		return cachedList;
	}
}

export function setPinnedPlugins(next: readonly string[]): void {
	const deduped = Array.from(new Set(next.filter((id) => id.length > 0)));
	const raw = JSON.stringify(deduped);
	cachedRaw = raw;
	cachedList = deduped;
	if (typeof window !== "undefined") {
		try {
			window.localStorage.setItem(STORAGE_KEY, raw);
		} catch {
			// Ignore storage quota or private-mode errors.
		}
	}
	notify();
}

export function togglePinnedPlugin(pluginId: string): boolean {
	const current = readPinnedPlugins();
	if (current.includes(pluginId)) {
		setPinnedPlugins(current.filter((id) => id !== pluginId));
		return false;
	}
	setPinnedPlugins([...current, pluginId]);
	return true;
}

function onStorageEvent(event: StorageEvent): void {
	if (event.key === STORAGE_KEY) {
		cachedRaw = undefined;
		notify();
	}
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	if (typeof window === "undefined") {
		return () => {
			listeners.delete(listener);
		};
	}
	window.addEventListener("storage", onStorageEvent);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorageEvent);
	};
}

export function usePinnedPlugins(): readonly string[] {
	return useSyncExternalStore(subscribe, readPinnedPlugins, () => DEFAULT_PINNED);
}
