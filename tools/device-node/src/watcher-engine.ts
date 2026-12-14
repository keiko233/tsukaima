import {
	matchesDeviceUiSelector,
	type DeviceObservationResult,
	type DeviceWatcherSpec,
} from "@tsukaima/contracts";
import {
	computeLumaFrameDelta,
	computeMeanLuma,
	decodePngSurface,
	extractRoiLumaGrid,
	type LumaGrid,
} from "./drivers/image-surface.ts";
import type { DeviceDriver } from "./drivers/types.ts";

interface RunningWatcher {
	busy: boolean;
	lastFallbackBytes: Uint8Array | undefined;
	lastLumaGrid: LumaGrid | undefined;
	readonly spec: DeviceWatcherSpec;
	readonly timer: ReturnType<typeof setInterval>;
}

function estimateCompressedByteDeltaFallback(prev: Uint8Array, next: Uint8Array): number {
	const len = Math.min(prev.byteLength, next.byteLength);
	if (len === 0) return prev.byteLength === next.byteLength ? 0 : 1;
	const stride = Math.max(1, Math.floor(len / 512));
	let diffSum = 0;
	let samples = 0;
	for (let idx = 0; idx < len; idx += stride) {
		diffSum += Math.abs((prev[idx] ?? 0) - (next[idx] ?? 0)) / 255;
		samples += 1;
	}
	const lengthPenalty =
		Math.abs(prev.byteLength - next.byteLength) / Math.max(prev.byteLength, next.byteLength);
	return Math.min(1, (samples === 0 ? 0 : diffSum / samples) * 0.7 + lengthPenalty * 0.3);
}

export class EdgeWatcherEngine {
	private readonly onTrigger: (spec: DeviceWatcherSpec, detail: string) => void;
	private readonly resolveDriver: (targetId: string) => DeviceDriver | undefined;
	private readonly watchers = new Map<string, RunningWatcher>();

	public constructor(input: {
		readonly onTrigger: (spec: DeviceWatcherSpec, detail: string) => void;
		readonly resolveDriver: (targetId: string) => DeviceDriver | undefined;
	}) {
		this.resolveDriver = input.resolveDriver;
		this.onTrigger = input.onTrigger;
	}

	public upsert(spec: DeviceWatcherSpec): void {
		this.remove(spec.watcherId);
		const entry: RunningWatcher = {
			busy: false,
			lastFallbackBytes: undefined,
			lastLumaGrid: undefined,
			spec,
			timer: setInterval(() => {
				void this.evaluate(entry);
			}, spec.intervalMs),
		};
		this.watchers.set(spec.watcherId, entry);
	}

	public remove(watcherId: string): boolean {
		const existing = this.watchers.get(watcherId);
		if (existing === undefined) return false;
		clearInterval(existing.timer);
		this.watchers.delete(watcherId);
		return true;
	}

	public clear(targetId?: string): void {
		for (const [id, entry] of this.watchers) {
			if (targetId === undefined || entry.spec.targetId === targetId) {
				clearInterval(entry.timer);
				this.watchers.delete(id);
			}
		}
	}

	public list(): readonly DeviceWatcherSpec[] {
		return [...this.watchers.values()].map((item) => item.spec);
	}

	private async evaluate(entry: RunningWatcher): Promise<void> {
		if (entry.busy) return;
		const driver = this.resolveDriver(entry.spec.targetId);
		if (driver === undefined) return;
		entry.busy = true;
		try {
			const { condition, targetId } = entry.spec;
			const needsFrame = condition.kind === "frame_delta" || condition.kind === "roi_luma";
			const needsTree = condition.kind === "text_match" || condition.kind === "ui_selector";
			const obs = await driver.observe({
				fastCapture: true,
				includeFrame: needsFrame,
				includeUiTree: needsTree,
				maxUiNodes: 120,
				...(condition.kind === "frame_delta" && condition.roi !== undefined
					? { roi: condition.roi }
					: condition.kind === "roi_luma"
						? { roi: condition.roi }
						: {}),
				somGrid: false,
				targetId,
			});
			const detail = this.matchCondition(entry, obs);
			if (detail !== undefined) {
				if (entry.spec.once) this.remove(entry.spec.watcherId);
				this.onTrigger(entry.spec, detail);
			}
		} catch {
			// Ignore transient driver capture hiccups across background watcher ticks.
		} finally {
			entry.busy = false;
		}
	}

	private matchCondition(entry: RunningWatcher, obs: DeviceObservationResult): string | undefined {
		const cond = entry.spec.condition;
		switch (cond.kind) {
			case "text_match": {
				const needle = cond.caseSensitive === true ? cond.pattern : cond.pattern.toLowerCase();
				const matchedNode = (obs.uiNodes ?? []).find((node) => {
					const hay = `${node.label ?? ""} ${node.value ?? ""} ${node.contentDescription ?? ""}`;
					return (cond.caseSensitive === true ? hay : hay.toLowerCase()).includes(needle);
				});
				if (matchedNode !== undefined) {
					return `Matched text "${cond.pattern}" on ${matchedNode.ref} (${matchedNode.label ?? matchedNode.value ?? matchedNode.contentDescription ?? ""})`;
				}
				return undefined;
			}
			case "ui_selector": {
				const matched = (obs.uiNodes ?? []).find((node) => matchesDeviceUiSelector(node, cond));
				if (matched !== undefined) {
					return `UI selector matched ${matched.ref} (${matched.role}${matched.label ? ` "${matched.label}"` : ""})`;
				}
				return undefined;
			}
			case "frame_delta": {
				if (obs.frame === undefined) return undefined;
				const currentBytes = new Uint8Array(Buffer.from(obs.frame.base64Data, "base64"));
				const decoded =
					obs.frame.mimeType === "image/png" ? decodePngSurface(currentBytes) : undefined;
				if (decoded !== undefined) {
					const grid = extractRoiLumaGrid(decoded, cond.roi, 128);
					const prevGrid = entry.lastLumaGrid;
					entry.lastLumaGrid = grid;
					if (prevGrid === undefined) return undefined;
					const delta = computeLumaFrameDelta(prevGrid, grid);
					if (delta >= cond.threshold) {
						return `Frame delta ${delta.toFixed(3)} >= ${cond.threshold}`;
					}
					return undefined;
				}
				const previous = entry.lastFallbackBytes;
				entry.lastFallbackBytes = currentBytes;
				if (previous === undefined) return undefined;
				const fallbackDelta = estimateCompressedByteDeltaFallback(previous, currentBytes);
				if (fallbackDelta >= cond.threshold) {
					return `Frame delta ${fallbackDelta.toFixed(3)} >= ${cond.threshold}`;
				}
				return undefined;
			}
			case "roi_luma": {
				if (obs.frame === undefined) return undefined;
				const bytes = new Uint8Array(Buffer.from(obs.frame.base64Data, "base64"));
				const decoded = obs.frame.mimeType === "image/png" ? decodePngSurface(bytes) : undefined;
				if (decoded === undefined) return undefined;
				const grid = extractRoiLumaGrid(decoded, cond.roi, 128);
				const luma = computeMeanLuma(grid);
				const triggered = cond.comparator === "lt" ? luma < cond.threshold : luma > cond.threshold;
				if (triggered) {
					return `ROI luma ${luma.toFixed(1)} ${cond.comparator} ${cond.threshold}`;
				}
				return undefined;
			}
		}
	}
}
