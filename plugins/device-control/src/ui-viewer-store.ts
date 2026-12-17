import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import { useSyncExternalStore } from "react";
import { getBrowserWindow } from "./ui-browser-window.ts";

export interface FloatingViewerState {
	/** Last known descriptor; the host prefers a fresher one from the snapshot when present. */
	readonly target: DeviceTargetDescriptor;
	readonly width: number;
	readonly x: number;
	readonly y: number;
	readonly z: number;
}

export const FLOATING_MIN_WIDTH = 240;
export const FLOATING_MAX_WIDTH = 1_600;
export const FLOATING_DEFAULT_WIDTH = 480;
export const FLOATING_HEADER_PX = 32;

const CASCADE_STEP_PX = 28;
const EDGE_GAP_PX = 24;

let viewers: ReadonlyMap<string, FloatingViewerState> = new Map();
let topZ = 1;
const listeners = new Set<() => void>();

function commit(next: Map<string, FloatingViewerState>): void {
	viewers = next;
	for (const listener of listeners) {
		try {
			listener();
		} catch {}
	}
}

export function clampNumber(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), Math.max(min, max));
}

export function floatingViewerHeight(target: DeviceTargetDescriptor, width: number): number {
	const { height, width: nativeWidth } = target.resolution;
	const ratio = nativeWidth > 0 && height > 0 ? height / nativeWidth : 9 / 16;
	return Math.round(width * ratio) + FLOATING_HEADER_PX;
}

export function openFloatingViewer(target: DeviceTargetDescriptor): void {
	const existing = viewers.get(target.targetId);
	const next = new Map(viewers);
	if (existing !== undefined) {
		next.set(target.targetId, { ...existing, target, z: ++topZ });
		commit(next);
		return;
	}
	const viewportW = getBrowserWindow()?.innerWidth ?? 1_280;
	const viewportH = getBrowserWindow()?.innerHeight ?? 720;
	const width = clampNumber(
		FLOATING_DEFAULT_WIDTH,
		FLOATING_MIN_WIDTH,
		viewportW - EDGE_GAP_PX * 2,
	);
	const height = floatingViewerHeight(target, width);
	const offset = viewers.size * CASCADE_STEP_PX;
	next.set(target.targetId, {
		target,
		width,
		x: clampNumber(viewportW - width - EDGE_GAP_PX - offset, 0, viewportW - width),
		y: clampNumber(viewportH - height - EDGE_GAP_PX - offset, 0, viewportH - height),
		z: ++topZ,
	});
	commit(next);
}

export function closeFloatingViewer(targetId: string): void {
	if (!viewers.has(targetId)) return;
	const next = new Map(viewers);
	next.delete(targetId);
	commit(next);
}

export function updateFloatingViewer(
	targetId: string,
	patch: Partial<Pick<FloatingViewerState, "target" | "width" | "x" | "y">>,
): void {
	const existing = viewers.get(targetId);
	if (existing === undefined) return;
	commit(new Map(viewers).set(targetId, { ...existing, ...patch }));
}

export function focusFloatingViewer(targetId: string): void {
	const existing = viewers.get(targetId);
	if (existing === undefined || existing.z === topZ) return;
	commit(new Map(viewers).set(targetId, { ...existing, z: ++topZ }));
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useFloatingViewers(): ReadonlyMap<string, FloatingViewerState> {
	return useSyncExternalStore(
		subscribe,
		() => viewers,
		() => viewers,
	);
}
