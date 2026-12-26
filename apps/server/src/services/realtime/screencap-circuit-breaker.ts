import type { FrameEnvelope } from "@tsukaima/contracts";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_TAG = new Uint8Array([0x49, 0x48, 0x44, 0x52]); // "IHDR"
const MIN_VALID_PNG_BYTES = 45; // 8-byte signature + 25-byte IHDR chunk + 12-byte IEND chunk
const DEFAULT_MAX_STDERR_NOISE_PREFIX_BYTES = 65_536;

export interface ScreencapCircuitBreakerConfig {
	readonly clockSkewToleranceNs: bigint;
	readonly consecutiveTimeoutThreshold: number;
	readonly maxFrameAgeNs: bigint;
}

export type FrameFreshnessDecision =
	| { readonly ageMs: number; readonly fresh: true }
	| {
			readonly code:
				| "CAPTURE_DEGRADED"
				| "DUPLICATE_FRAME_SEQ"
				| "FUTURE_CLOCK_SKEW"
				| "STALE_FRAME";
			readonly detail: string;
			readonly fresh: false;
	  };

const DEFAULT_CONFIG: ScreencapCircuitBreakerConfig = {
	clockSkewToleranceNs: 25_000_000n, // 25 ms
	consecutiveTimeoutThreshold: 3,
	maxFrameAgeNs: 250_000_000n, // 250 ms
};

/**
 * Strips leading non-PNG stdout noise (e.g. AMD `amdgpu.ids: No such file or
 * directory` warnings in Waydroid `screencap -p`, waydroid#624) by scanning up
 * to `maxPrefixBytes` (default 64 KiB) for the 8-byte PNG signature followed by
 * an `IHDR` header chunk and minimal PNG length (`>= 45` bytes).
 */
export function stripStdoutNoiseBeforePngMagic(
	raw: Uint8Array,
	maxPrefixBytes = DEFAULT_MAX_STDERR_NOISE_PREFIX_BYTES,
): Uint8Array | null {
	if (raw.byteLength < MIN_VALID_PNG_BYTES) {
		return null;
	}
	const maxStart = Math.min(raw.byteLength - MIN_VALID_PNG_BYTES, Math.max(0, maxPrefixBytes));
	outer: for (let i = 0; i <= maxStart; i += 1) {
		for (let j = 0; j < PNG_MAGIC.byteLength; j += 1) {
			if (raw[i + j] !== PNG_MAGIC[j]) {
				continue outer;
			}
		}
		for (let k = 0; k < PNG_IHDR_TAG.byteLength; k += 1) {
			if (raw[i + 12 + k] !== PNG_IHDR_TAG[k]) {
				continue outer;
			}
		}
		return i === 0 ? raw : raw.subarray(i);
	}
	return null;
}

/**
 * Enforces monotonic frameSeq + 250ms freshness + future clock-skew envelope
 * and trips `CAPTURE_DEGRADED` on consecutive screencap timeouts.
 */
export class ScreencapCircuitBreaker {
	private readonly config: ScreencapCircuitBreakerConfig;
	private lastFrameSeq = -1;
	private consecutiveTimeouts = 0;
	private degraded = false;

	constructor(config: Partial<ScreencapCircuitBreakerConfig> = {}) {
		this.config = {
			clockSkewToleranceNs: config.clockSkewToleranceNs ?? DEFAULT_CONFIG.clockSkewToleranceNs,
			consecutiveTimeoutThreshold:
				config.consecutiveTimeoutThreshold ?? DEFAULT_CONFIG.consecutiveTimeoutThreshold,
			maxFrameAgeNs: config.maxFrameAgeNs ?? DEFAULT_CONFIG.maxFrameAgeNs,
		};
	}

	isDegraded(): boolean {
		return this.degraded;
	}

	recordTimeout(): { readonly consecutiveTimeouts: number; readonly degraded: boolean } {
		this.consecutiveTimeouts += 1;
		if (this.consecutiveTimeouts >= this.config.consecutiveTimeoutThreshold) {
			this.degraded = true;
		}
		return {
			consecutiveTimeouts: this.consecutiveTimeouts,
			degraded: this.degraded,
		};
	}

	reset(): void {
		this.consecutiveTimeouts = 0;
		this.degraded = false;
	}

	validateFrameEnvelope(envelope: FrameEnvelope, nowMonoNs: bigint): FrameFreshnessDecision {
		if (this.degraded) {
			return {
				code: "CAPTURE_DEGRADED",
				detail: "Capture pipeline tripped CAPTURE_DEGRADED after consecutive timeouts",
				fresh: false,
			};
		}

		if (envelope.frameSeq <= this.lastFrameSeq) {
			return {
				code: "DUPLICATE_FRAME_SEQ",
				detail: `Duplicate or non-monotonic frameSeq ${envelope.frameSeq} <= ${this.lastFrameSeq}`,
				fresh: false,
			};
		}

		if (envelope.capturedAtMonoNs > nowMonoNs + this.config.clockSkewToleranceNs) {
			const skewMs = Number((envelope.capturedAtMonoNs - nowMonoNs) / 1_000_000n);
			return {
				code: "FUTURE_CLOCK_SKEW",
				detail: `Frame timestamp is ${skewMs}ms ahead of monotonic clock`,
				fresh: false,
			};
		}

		const ageNs =
			nowMonoNs > envelope.capturedAtMonoNs ? nowMonoNs - envelope.capturedAtMonoNs : 0n;
		if (ageNs > this.config.maxFrameAgeNs) {
			return {
				code: "STALE_FRAME",
				detail: `Frame age ${Number(ageNs / 1_000_000n)}ms exceeds freshness budget`,
				fresh: false,
			};
		}

		this.lastFrameSeq = envelope.frameSeq;
		this.consecutiveTimeouts = 0;
		return {
			ageMs: Number(ageNs / 1_000_000n),
			fresh: true,
		};
	}
}
