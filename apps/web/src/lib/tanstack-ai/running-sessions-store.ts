"use client";

import { useSyncExternalStore } from "react";

type Listener = () => void;

const runningSessions = new Set<string>();
const listeners = new Set<Listener>();
let snapshot: ReadonlySet<string> = new Set();

function emit(): void {
	snapshot = new Set(runningSessions);
	for (const listener of listeners) listener();
}

export function setLiveSessionRunning(sessionId: string, running: boolean): void {
	const had = runningSessions.has(sessionId);
	if (running === had) return;
	if (running) runningSessions.add(sessionId);
	else runningSessions.delete(sessionId);
	emit();
}

export function clearLiveRunningSessions(): void {
	if (runningSessions.size === 0) return;
	runningSessions.clear();
	emit();
}

function subscribe(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export function useLiveRunningSessions(): ReadonlySet<string> {
	return useSyncExternalStore(
		subscribe,
		() => snapshot,
		() => EMPTY_SET,
	);
}
