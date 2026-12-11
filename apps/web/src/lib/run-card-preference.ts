import { useSyncExternalStore } from "react";

const RUN_CARD_KEY = "tsukaima.webui.run-card-default";

/** How an agent run card opens before the operator touches it. */
export type RunCardDefault = "expanded" | "current" | "collapsed";

export const RUN_CARD_DEFAULTS: readonly RunCardDefault[] = ["expanded", "current", "collapsed"];

const listeners = new Set<() => void>();

function isRunCardDefault(value: unknown): value is RunCardDefault {
	return value === "expanded" || value === "current" || value === "collapsed";
}

export function getRunCardDefault(): RunCardDefault {
	try {
		const stored = localStorage.getItem(RUN_CARD_KEY);
		return isRunCardDefault(stored) ? stored : "expanded";
	} catch {
		return "expanded";
	}
}

export function setRunCardDefault(value: RunCardDefault): void {
	try {
		localStorage.setItem(RUN_CARD_KEY, value);
	} catch {
		// Storage can be unavailable (private mode); the in-memory notification still applies.
	}
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === RUN_CARD_KEY) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

export function useRunCardDefault(): RunCardDefault {
	return useSyncExternalStore(subscribe, getRunCardDefault, () => "expanded");
}
