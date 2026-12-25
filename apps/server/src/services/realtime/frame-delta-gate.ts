/**
 * Perceptual frame-delta gate for 1 FPS Gemini Live video streams.
 *
 * Literature Basis:
 * - Visual Token Pruning Empirical Study (arXiv:2603.26041, 2026): cross-step visual
 *   reuse cuts 31.5% FLOPs at -0.07% accuracy; static-frame suppression prevents idle
 *   video token burn without downsampling spatial coordinates.
 * - OpenAI Skydive (Dec 2026): continuous video awareness with immediate action-triggered
 *   visual updates.
 */

export type FrameDeltaReason =
	| "initial"
	| "reconnect"
	| "privacy_restore"
	| "action_triggered"
	| "a11y_focus_change"
	| "dhash_delta"
	| "roi_change"
	| "heartbeat";

export interface FrameDeltaInput {
	readonly a11yFocusHash?: string | undefined;
	readonly actionTriggered?: boolean | undefined;
	readonly activeAppId: string;
	readonly capturedAtMs: number;
	readonly focusWindowHash: string;
	readonly frameSeq: number;
	/** Optional 9x8 (72-byte) grayscale luminance grid for global dHash. */
	readonly grayGrid9x8?: Uint8Array | undefined;
	readonly imageBytes: Uint8Array;
	/** Optional 9x8 (72-byte) grayscale luminance grid inside the active ROI. */
	readonly roiGrayGrid9x8?: Uint8Array | undefined;
}

export interface FrameDeltaDecision {
	readonly dHash: bigint;
	readonly hammingDistance: number;
	readonly reason?: FrameDeltaReason | undefined;
	readonly roiHammingDistance?: number | undefined;
	readonly shouldPush: boolean;
}

export interface FrameDeltaGateOptions {
	readonly dHashThreshold?: number | undefined;
	readonly heartbeatMs?: number | undefined;
	readonly minIntervalMs?: number | undefined;
	readonly roiHammingThreshold?: number | undefined;
}

export const DEFAULT_DHASH_THRESHOLD = 4;
export const DEFAULT_ROI_HAMMING_THRESHOLD = 2;
export const DEFAULT_MIN_FRAME_INTERVAL_MS = 1_000;

/** Computes a 64-bit horizontal difference hash from a 9x8 (72-byte) grayscale grid. */
export function computeDHash64FromGray9x8(grid: Uint8Array): bigint {
	let hash = 0n;
	for (let row = 0; row < 8; row += 1) {
		const offset = row * 9;
		for (let col = 0; col < 8; col += 1) {
			const left = grid[offset + col] ?? 0;
			const right = grid[offset + col + 1] ?? 0;
			hash = (hash << 1n) | (left > right ? 1n : 0n);
		}
	}
	return hash;
}

/** Fallback 64-bit structural fingerprint when raw grayscale pixels are unavailable. */
export function computeSampledByteHash64(bytes: Uint8Array): bigint {
	if (bytes.length === 0) return 0n;
	let hash = 0n;
	const stride = Math.max(1, Math.floor(bytes.length / 72));
	for (let i = 0; i < 64; i += 1) {
		const a = bytes[(i * stride) % bytes.length] ?? 0;
		const b = bytes[((i + 1) * stride) % bytes.length] ?? 0;
		hash = (hash << 1n) | (a > b ? 1n : 0n);
	}
	return hash;
}

export function hammingDistance64(a: bigint, b: bigint): number {
	let x = (a ^ b) & 0xffff_ffff_ffff_ffffn;
	let count = 0;
	while (x !== 0n) {
		x &= x - 1n;
		count += 1;
	}
	return count;
}

export class FrameDeltaGate {
	readonly #dHashThreshold: number;
	readonly #heartbeatMs: number;
	readonly #minIntervalMs: number;
	readonly #roiHammingThreshold: number;

	#actionDirty = false;
	#lastA11yFocusHash: string | undefined;
	#lastActiveAppId: string | undefined;
	#lastDHash: bigint | undefined;
	#lastFocusWindowHash: string | undefined;
	#lastPushedAtMs: number | undefined;
	#lastRoiDHash: bigint | undefined;
	#pendingResetReason: "reconnect" | "privacy_restore" | undefined;

	constructor(options: FrameDeltaGateOptions = {}) {
		this.#dHashThreshold = Math.max(
			1,
			Math.trunc(options.dHashThreshold ?? DEFAULT_DHASH_THRESHOLD),
		);
		this.#roiHammingThreshold = Math.max(
			1,
			Math.trunc(options.roiHammingThreshold ?? DEFAULT_ROI_HAMMING_THRESHOLD),
		);
		this.#heartbeatMs = Math.max(0, Math.trunc(options.heartbeatMs ?? 0));
		this.#minIntervalMs = Math.max(
			0,
			Math.trunc(options.minIntervalMs ?? DEFAULT_MIN_FRAME_INTERVAL_MS),
		);
	}

	markActionDirty(): void {
		this.#actionDirty = true;
	}

	reset(reason: "reconnect" | "privacy_restore"): void {
		this.#pendingResetReason = reason;
		this.#lastDHash = undefined;
		this.#lastRoiDHash = undefined;
	}

	evaluate(input: FrameDeltaInput): FrameDeltaDecision {
		const dHash =
			input.grayGrid9x8 !== undefined && input.grayGrid9x8.length >= 72
				? computeDHash64FromGray9x8(input.grayGrid9x8)
				: computeSampledByteHash64(input.imageBytes);
		const roiDHash =
			input.roiGrayGrid9x8 !== undefined && input.roiGrayGrid9x8.length >= 72
				? computeDHash64FromGray9x8(input.roiGrayGrid9x8)
				: undefined;

		const hammingDistance =
			this.#lastDHash === undefined ? 64 : hammingDistance64(this.#lastDHash, dHash);
		const roiHammingDistance =
			roiDHash !== undefined && this.#lastRoiDHash !== undefined
				? hammingDistance64(this.#lastRoiDHash, roiDHash)
				: undefined;

		let reason: FrameDeltaReason | undefined;
		if (this.#pendingResetReason !== undefined) {
			reason = this.#pendingResetReason;
		} else if (this.#lastDHash === undefined) {
			reason = "initial";
		} else if (input.actionTriggered === true || this.#actionDirty) {
			reason = "action_triggered";
		} else if (
			input.activeAppId !== this.#lastActiveAppId ||
			input.focusWindowHash !== this.#lastFocusWindowHash ||
			(input.a11yFocusHash !== undefined && input.a11yFocusHash !== this.#lastA11yFocusHash)
		) {
			reason = "a11y_focus_change";
		} else if (
			roiHammingDistance !== undefined &&
			roiHammingDistance >= this.#roiHammingThreshold
		) {
			reason = "roi_change";
		} else if (hammingDistance >= this.#dHashThreshold) {
			reason = "dhash_delta";
		} else if (
			this.#heartbeatMs > 0 &&
			this.#lastPushedAtMs !== undefined &&
			input.capturedAtMs - this.#lastPushedAtMs >= this.#heartbeatMs
		) {
			reason = "heartbeat";
		}

		const isBypassReason =
			reason === "initial" ||
			reason === "reconnect" ||
			reason === "privacy_restore" ||
			reason === "action_triggered";
		if (
			reason !== undefined &&
			!isBypassReason &&
			this.#lastPushedAtMs !== undefined &&
			input.capturedAtMs - this.#lastPushedAtMs < this.#minIntervalMs
		) {
			return {
				dHash,
				hammingDistance,
				...(roiHammingDistance === undefined ? {} : { roiHammingDistance }),
				shouldPush: false,
			};
		}

		if (reason !== undefined) {
			this.#pendingResetReason = undefined;
			this.#actionDirty = false;
			this.#lastDHash = dHash;
			this.#lastRoiDHash = roiDHash;
			this.#lastActiveAppId = input.activeAppId;
			this.#lastFocusWindowHash = input.focusWindowHash;
			this.#lastA11yFocusHash = input.a11yFocusHash;
			this.#lastPushedAtMs = input.capturedAtMs;
			return {
				dHash,
				hammingDistance,
				reason,
				...(roiHammingDistance === undefined ? {} : { roiHammingDistance }),
				shouldPush: true,
			};
		}

		return {
			dHash,
			hammingDistance,
			...(roiHammingDistance === undefined ? {} : { roiHammingDistance }),
			shouldPush: false,
		};
	}
}
