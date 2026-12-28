"use client";

import { useSyncExternalStore } from "react";
import type { LedgerDensity } from "@tsukaima/ui";

const DENSITY_KEY = "tsukaima.webui.ledger-density.v1";

const listeners = new Set<() => void>();

function isLedgerDensity(value: unknown): value is LedgerDensity {
	return value === "brief" || value === "standard" || value === "detailed";
}

export function getLedgerDensity(): LedgerDensity {
	if (typeof window === "undefined") return "standard";
	try {
		const raw = window.localStorage.getItem(DENSITY_KEY);
		return isLedgerDensity(raw) ? raw : "standard";
	} catch {
		return "standard";
	}
}

export function setLedgerDensity(next: LedgerDensity): void {
	if (typeof window !== "undefined") {
		try {
			window.localStorage.setItem(DENSITY_KEY, next);
		} catch {
			// Ignore storage errors in private mode.
		}
	}
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === DENSITY_KEY) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

export function useLedgerDensity(): LedgerDensity {
	return useSyncExternalStore(subscribe, getLedgerDensity, () => "standard");
}

export function formatLiveTimer(elapsedSeconds: number): string {
	const safe = Math.max(0, Math.floor(elapsedSeconds));
	const minutes = Math.floor(safe / 60);
	const seconds = safe % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatDurationLabel(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined || !Number.isFinite(durationMs)) return undefined;
	const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}
