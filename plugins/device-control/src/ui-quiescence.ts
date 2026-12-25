/**
 * Adaptive UI quiescence polling and compact incremental A11y tree diffing.
 *
 * Literature Basis:
 * - Agent S3 (arXiv:2510.02250): waiting for UI animations/navigation to settle before
 *   post-action verification prevents false-positive/stale-frame clicks.
 * - Computer Use 2.0 Spec (ADR 0017): replaces fixed 120ms settleMs with 80ms polling
 *   requiring 2 consecutive stable samples (max 2,500ms) and compact <=40-entry A11y diffs.
 */
import {
	uiQuiescenceConfigSchema,
	uiTreeDiffSchema,
	type DeviceUiNode,
	type UiQuiescenceConfig,
	type UiTreeDiff,
} from "@tsukaima/contracts";

export interface QuiescenceSnapshot {
	readonly a11yHash?: string | undefined;
	readonly frameDiffRatio?: number | undefined;
	readonly frameHash?: string | undefined;
	readonly uiNodes?: readonly DeviceUiNode[] | undefined;
}

export interface QuiescenceOutcome {
	readonly elapsedMs: number;
	readonly lastSnapshot: QuiescenceSnapshot | undefined;
	readonly polls: number;
	readonly reason: "stable" | "timeout" | "aborted" | "disabled";
	readonly settled: boolean;
}

const MAX_DIFF_ITEMS_PER_BUCKET = 40;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (ms <= 0) return Promise.resolve(!(signal?.aborted ?? false));
	return new Promise<boolean>((resolve) => {
		if (signal?.aborted) {
			resolve(false);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function uiNodeKey(node: DeviceUiNode): string {
	if (node.resourceId !== undefined && node.resourceId.trim().length > 0) {
		return `${node.role}:${node.resourceId.trim()}`;
	}
	const label = (node.label ?? node.contentDescription ?? "").trim().slice(0, 48);
	if (label.length > 0) return `${node.role}:${label}`;
	return `${node.role}:${node.ref}`;
}

function uiNodeSignature(node: DeviceUiNode): string {
	const label = (node.label ?? node.contentDescription ?? "").trim().slice(0, 80);
	const val = node.password === true ? "<redacted>" : (node.value ?? "").trim().slice(0, 40);
	const states = [
		node.checked === true ? "checked" : "",
		node.focused === true ? "focused" : "",
		node.selected === true ? "selected" : "",
		node.enabled === false ? "disabled" : "",
	]
		.filter(Boolean)
		.join(",");
	return `${node.role}|${label}|${val}|${states}`;
}

function formatDiffLine(node: DeviceUiNode): string {
	const label = (node.label ?? node.contentDescription ?? node.resourceId ?? "")
		.trim()
		.slice(0, 80);
	const val = node.password === true ? "" : (node.value ?? "").trim().slice(0, 40);
	const parts = [node.ref, node.role, label ? `'${label}'` : "", val ? `=${val}` : ""].filter(
		Boolean,
	);
	return parts.join(" ").slice(0, 200);
}

/** Computes a bounded incremental A11y diff between pre- and post-action UI trees. */
export function computeUiTreeDiff(
	preNodes: readonly DeviceUiNode[] | undefined,
	postNodes: readonly DeviceUiNode[] | undefined,
): UiTreeDiff {
	const preMap = new Map<string, { readonly node: DeviceUiNode; readonly sig: string }>();
	for (const node of preNodes ?? []) {
		preMap.set(uiNodeKey(node), { node, sig: uiNodeSignature(node) });
	}
	const postMap = new Map<string, { readonly node: DeviceUiNode; readonly sig: string }>();
	for (const node of postNodes ?? []) {
		postMap.set(uiNodeKey(node), { node, sig: uiNodeSignature(node) });
	}

	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	let unchangedCount = 0;
	let truncated = false;

	for (const [key, postEntry] of postMap) {
		const preEntry = preMap.get(key);
		if (preEntry === undefined) {
			if (added.length < MAX_DIFF_ITEMS_PER_BUCKET) added.push(formatDiffLine(postEntry.node));
			else truncated = true;
		} else if (preEntry.sig !== postEntry.sig) {
			if (changed.length < MAX_DIFF_ITEMS_PER_BUCKET) changed.push(formatDiffLine(postEntry.node));
			else truncated = true;
		} else {
			unchangedCount += 1;
		}
	}

	for (const [key, preEntry] of preMap) {
		if (!postMap.has(key)) {
			if (removed.length < MAX_DIFF_ITEMS_PER_BUCKET) removed.push(formatDiffLine(preEntry.node));
			else truncated = true;
		}
	}

	return uiTreeDiffSchema.parse({
		added,
		changed,
		removed,
		truncated,
		unchangedCount,
	});
}

/**
 * Polls lightweight frame/A11y snapshots until consecutive samples stabilize
 * or maxWaitMs elapses.
 */
export async function waitForUiQuiescence(options: {
	readonly config?: Partial<UiQuiescenceConfig> | undefined;
	readonly minDelayMs?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly sample: () => Promise<QuiescenceSnapshot>;
	readonly signal?: AbortSignal | undefined;
	readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<boolean>) | undefined;
}): Promise<QuiescenceOutcome> {
	const cfg = uiQuiescenceConfigSchema.parse(options.config ?? {});
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? sleepWithSignal;
	const startedAtMs = now();

	if (!cfg.enabled) {
		if ((options.minDelayMs ?? 0) > 0) {
			await sleep(options.minDelayMs!, options.signal);
		}
		return {
			elapsedMs: Math.max(0, Math.round(now() - startedAtMs)),
			lastSnapshot: undefined,
			polls: 0,
			reason: "disabled",
			settled: true,
		};
	}

	if ((options.minDelayMs ?? 0) > 0) {
		const ok = await sleep(options.minDelayMs!, options.signal);
		if (!ok) {
			return {
				elapsedMs: Math.max(0, Math.round(now() - startedAtMs)),
				lastSnapshot: undefined,
				polls: 0,
				reason: "aborted",
				settled: false,
			};
		}
	}

	let prev: QuiescenceSnapshot | undefined;
	let consecutiveStable = 0;
	let polls = 0;

	while (true) {
		if (options.signal?.aborted) {
			return {
				elapsedMs: Math.max(0, Math.round(now() - startedAtMs)),
				lastSnapshot: prev,
				polls,
				reason: "aborted",
				settled: false,
			};
		}

		const curr = await options.sample();
		polls += 1;

		if (prev !== undefined) {
			const frameStable =
				curr.frameDiffRatio !== undefined
					? curr.frameDiffRatio <= cfg.frameDiffThresholdRatio
					: curr.frameHash !== undefined && prev.frameHash !== undefined
						? curr.frameHash === prev.frameHash
						: true;
			const a11yStable =
				curr.a11yHash !== undefined && prev.a11yHash !== undefined
					? curr.a11yHash === prev.a11yHash
					: true;

			if (frameStable && a11yStable) {
				consecutiveStable += 1;
			} else {
				consecutiveStable = 0;
			}
			if (consecutiveStable >= cfg.requiredStableSamples) {
				return {
					elapsedMs: Math.max(0, Math.round(now() - startedAtMs)),
					lastSnapshot: curr,
					polls,
					reason: "stable",
					settled: true,
				};
			}
		}

		prev = curr;
		const elapsedMs = Math.max(0, Math.round(now() - startedAtMs));
		if (elapsedMs >= cfg.maxWaitMs) {
			return {
				elapsedMs,
				lastSnapshot: curr,
				polls,
				reason: "timeout",
				settled: false,
			};
		}

		const remaining = Math.min(cfg.pollIntervalMs, Math.max(1, cfg.maxWaitMs - elapsedMs));
		const slept = await sleep(remaining, options.signal);
		if (!slept) {
			return {
				elapsedMs: Math.max(0, Math.round(now() - startedAtMs)),
				lastSnapshot: curr,
				polls,
				reason: "aborted",
				settled: false,
			};
		}
	}
}
