import type { DeviceObservationResult, DeviceWatcherSpec } from "@tsukaima/contracts";
import type { DeviceDriver } from "./drivers/types.ts";

interface RunningWatcher {
	busy: boolean;
	lastFrameBytes: Uint8Array | undefined;
	readonly spec: DeviceWatcherSpec;
	readonly timer: ReturnType<typeof setInterval>;
}

function estimateFrameDelta(prev: Uint8Array, next: Uint8Array): number {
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

function estimateRoiMeanByte(bytes: Uint8Array): number {
	if (bytes.byteLength === 0) return 0;
	// Skip the fixed 8-byte PNG signature + 25-byte IHDR header when present.
	const start = bytes.byteLength > 40 ? 33 : 0;
	const stride = Math.max(1, Math.floor((bytes.byteLength - start) / 256));
	let total = 0;
	let count = 0;
	for (let idx = start; idx < bytes.byteLength; idx += stride) {
		total += bytes[idx] ?? 0;
		count += 1;
	}
	return count === 0 ? 0 : total / count;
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
			lastFrameBytes: undefined,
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
					const hay = `${node.label ?? ""} ${node.value ?? ""}`;
					return (cond.caseSensitive === true ? hay : hay.toLowerCase()).includes(needle);
				});
				if (matchedNode !== undefined) {
					return `Matched text "${cond.pattern}" on ${matchedNode.ref} (${matchedNode.label ?? matchedNode.value ?? ""})`;
				}
				return undefined;
			}
			case "ui_selector": {
				const matched = (obs.uiNodes ?? []).find((node) => {
					const roleOk =
						cond.role === undefined || node.role.toLowerCase() === cond.role.toLowerCase();
					const labelOk =
						cond.labelContains === undefined ||
						(node.label ?? "").toLowerCase().includes(cond.labelContains.toLowerCase());
					return roleOk && labelOk;
				});
				if (matched !== undefined) {
					return `UI selector matched ${matched.ref} (${matched.role}${matched.label ? ` "${matched.label}"` : ""})`;
				}
				return undefined;
			}
			case "frame_delta": {
				if (obs.frame === undefined) return undefined;
				const current = new Uint8Array(Buffer.from(obs.frame.base64Data, "base64"));
				const previous = entry.lastFrameBytes;
				entry.lastFrameBytes = current;
				if (previous === undefined) return undefined;
				const delta = estimateFrameDelta(previous, current);
				if (delta >= cond.threshold) {
					return `Frame delta ${delta.toFixed(3)} >= ${cond.threshold}`;
				}
				return undefined;
			}
			case "roi_luma": {
				if (obs.frame === undefined) return undefined;
				const bytes = new Uint8Array(Buffer.from(obs.frame.base64Data, "base64"));
				const luma = estimateRoiMeanByte(bytes);
				const triggered = cond.comparator === "lt" ? luma < cond.threshold : luma > cond.threshold;
				if (triggered) {
					return `ROI luma ${luma.toFixed(1)} ${cond.comparator} ${cond.threshold}`;
				}
				return undefined;
			}
		}
	}
}
