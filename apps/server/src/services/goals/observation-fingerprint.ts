import { createHash } from "node:crypto";
import type { DeviceObservationResult } from "@tsukaima/contracts";

/**
 * [LITERATURE-FIRST] Masked Observation Fingerprinting (ADR 0017).
 *
 * Prevents false-change resets from volatile status-bar clocks, battery
 * percentages, or spinner timestamps while preserving sensitivity to real
 * UI structure and visual content transitions.
 */

export interface ObservationFingerprintComponents {
	readonly activeAppKey: string;
	readonly combinedHash: string;
	readonly maskedTreeHash: string;
	readonly visualDigest: string;
}

const VOLATILE_TREE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	// Clock formats: 09:41, 14:22:05, 9:41 AM
	[/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?\b/gi, "<TIME>"],
	// Battery / signal percentages: 87%, 100%
	[/\b\d{1,3}%(?!\w)/g, "<PCT>"],
	// Relative timestamps: "5s ago", "2 min ago"
	[/\b\d+\s?(?:s|sec|secs|m|min|mins|h|hr|hrs)\s+ago\b/gi, "<REL_TIME>"],
	// Monotonic frame / tick counters
	[/\b(?:fps|ping|ms)[:=\s]+\d+\b/gi, "<METRIC>"],
];

export function maskDynamicUiTreeText(compactTree: string | undefined): string {
	if (compactTree === undefined || compactTree.length === 0) return "";
	let normalized = compactTree;
	for (const [pattern, replacement] of VOLATILE_TREE_PATTERNS) {
		normalized = normalized.replace(pattern, replacement);
	}
	return normalized.replace(/\s+/g, " ").trim();
}

/**
 * Samples the interior of an encoded image payload (skipping the first ~5%
 * header/status-bar bytes when the payload is large enough) so minor status
 * bar clock ticks do not mask stagnation, while still hashing short synthetic
 * test frames deterministically.
 */
function sampleMaskedFramePayload(base64: string | undefined): string {
	if (base64 === undefined || base64.length === 0) return "";
	if (base64.length <= 256) {
		return `${base64.length}|${base64}`;
	}
	const skipHead = Math.min(256, Math.floor(base64.length * 0.05));
	const skipTail = Math.min(128, Math.floor(base64.length * 0.03));
	const interiorEnd = Math.max(skipHead + 64, base64.length - skipTail);
	const interiorLen = interiorEnd - skipHead;
	const q1 = skipHead + Math.floor(interiorLen * 0.25);
	const q2 = skipHead + Math.floor(interiorLen * 0.5);
	const q3 = skipHead + Math.floor(interiorLen * 0.75);
	return [
		String(base64.length),
		base64.slice(skipHead, skipHead + 1_024),
		base64.slice(q1, q1 + 1_024),
		base64.slice(q2, q2 + 1_024),
		base64.slice(q3, q3 + 1_024),
	].join("|");
}

export function computeObservationFingerprintComponents(
	obs: DeviceObservationResult,
): ObservationFingerprintComponents {
	const activeAppKey = `${obs.activeApp?.packageName ?? ""}|${obs.activeApp?.title ?? ""}`;
	const maskedTree = maskDynamicUiTreeText(obs.compactTree);
	const maskedTreeHash = createHash("sha256").update(maskedTree).digest("hex").slice(0, 16);
	const visualSample = sampleMaskedFramePayload(obs.frame?.base64Data);
	const visualDigest = createHash("sha256")
		.update(obs.frameUnavailableReason ?? "")
		.update("|")
		.update(visualSample)
		.digest("hex")
		.slice(0, 16);

	const combinedHash = createHash("sha256")
		.update(activeAppKey)
		.update("|")
		.update(maskedTreeHash)
		.update("|")
		.update(visualDigest)
		.digest("hex")
		.slice(0, 24);

	return {
		activeAppKey,
		combinedHash,
		maskedTreeHash,
		visualDigest,
	};
}

export function computeObservationFingerprint(obs: DeviceObservationResult): string {
	return computeObservationFingerprintComponents(obs).combinedHash;
}
