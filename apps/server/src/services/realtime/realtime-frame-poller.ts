import {
	DEVICE_FAST_PATH_OBSERVE_RPC,
	deviceObservationResultSchema,
	type DeviceObservationResult,
	type DualFenceToken,
	type FastPathObserveRequest,
	type OutputCoordinateFrame,
} from "@tsukaima/contracts";
import type { FrameFenceEntry, FrameFenceRing } from "./frame-fence-ring.ts";

export const REALTIME_FRAME_POLL_INTERVAL_MS = 1_000;

const UNAVAILABLE_DUAL_FENCE: DualFenceToken = Object.freeze({
	agentBootNonce: "0000000000000000",
	devicePreemptSeq: 0,
	runnerRunEpoch: 0,
	topologyVersion: 0,
});

const UNAVAILABLE_FOCUS_HASH = "0000000000000000";

export interface RealtimePollerFenceSnapshot {
	readonly activeAppId: string;
	readonly dualFence: DualFenceToken;
	readonly focusWindowHash: string;
}

export interface RealtimeFrameFencePort {
	read(targetId: string): RealtimePollerFenceSnapshot | undefined;
}

export interface RealtimeRedactedFrame {
	readonly activeAppId: string;
	readonly capturedAtMs: number;
	readonly dualFence: DualFenceToken;
	readonly focusWindowHash: string;
	readonly frameSeq: number;
	readonly imageBytes: Uint8Array;
	readonly imageMime: "image/jpeg" | "image/png" | "image/webp";
	readonly outputFrame: OutputCoordinateFrame;
	readonly targetId: string;
}

export interface RealtimeFramePrivacyBlockEvent {
	readonly activeAppId: string;
	readonly capturedAtMs: number;
	readonly frameSeq: number;
	readonly reason: string;
	readonly targetId: string;
	readonly type: "realtime.frame.privacy_blocked";
}

export interface RealtimeFramePollerSink {
	emitPrivacyBlock(event: RealtimeFramePrivacyBlockEvent): Promise<void> | void;
	pushFrame(frame: RealtimeRedactedFrame): Promise<void> | void;
}

export interface RealtimeFramePollerScheduler {
	clearInterval(handle: unknown): void;
	setInterval(callback: () => void, intervalMs: number): unknown;
}

export interface RealtimeFramePollerOptions {
	readonly fenceReader: RealtimeFrameFencePort;
	readonly frameRing: FrameFenceRing;
	readonly invokeRpc: (method: string, input: unknown) => Promise<unknown>;
	readonly now?: (() => number) | undefined;
	readonly onError?: ((error: unknown) => void) | undefined;
	readonly scheduler?: RealtimeFramePollerScheduler | undefined;
	readonly sink: RealtimeFramePollerSink;
	readonly targetId: string;
}

const DEFAULT_SCHEDULER: RealtimeFramePollerScheduler = {
	clearInterval(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>);
	},
	setInterval(callback, intervalMs) {
		const handle = setInterval(callback, intervalMs);
		handle.unref?.();
		return handle;
	},
};

export function buildRealtimeFramePollPayload(targetId: string): FastPathObserveRequest {
	return {
		targetId,
		privacyFailClosed: true,
		annotateSom: false,
		includeUiTree: false,
	};
}

function activeAppIdFromObservation(observation: DeviceObservationResult): string {
	return (
		observation.activeApp?.packageName ??
		observation.activeApp?.appId ??
		observation.activeApp?.title ??
		"unknown"
	);
}

function buildFallbackOutputFrame(
	targetId: string,
	observation: DeviceObservationResult,
	fence: RealtimePollerFenceSnapshot | undefined,
): OutputCoordinateFrame {
	return {
		logicalInjectSize: observation.resolution,
		outputId: targetId.slice(0, 64),
		physicalCaptureSize: observation.resolution,
		scaleMilli: 1_000,
		topologyVersion: fence?.dualFence.topologyVersion ?? 0,
		transformRot: 0,
	};
}

function frozenRedactedFrame(frame: RealtimeRedactedFrame): RealtimeRedactedFrame {
	Object.freeze(frame.outputFrame);
	Object.freeze(frame.outputFrame.logicalInjectSize);
	Object.freeze(frame.outputFrame.physicalCaptureSize);
	Object.freeze(frame.dualFence);
	return Object.freeze(frame);
}

export class RealtimeFramePoller {
	readonly #fenceReader: RealtimeFrameFencePort;
	readonly #frameRing: FrameFenceRing;
	readonly #invokeRpc: RealtimeFramePollerOptions["invokeRpc"];
	readonly #now: () => number;
	readonly #onError: ((error: unknown) => void) | undefined;
	readonly #scheduler: RealtimeFramePollerScheduler;
	readonly #sink: RealtimeFramePollerSink;
	readonly #targetId: string;
	#inFlight: Promise<void> | undefined;
	#lastBlockedReason: string | undefined;
	#lastFrameSeq = -1;
	#runEpoch = 0;
	#running = false;
	#timer: unknown;

	constructor(options: RealtimeFramePollerOptions) {
		this.#fenceReader = options.fenceReader;
		this.#frameRing = options.frameRing;
		this.#invokeRpc = options.invokeRpc;
		this.#now = options.now ?? Date.now;
		this.#onError = options.onError;
		this.#scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
		this.#sink = options.sink;
		this.#targetId = options.targetId;
	}

	get running(): boolean {
		return this.#running;
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#timer = this.#scheduler.setInterval(() => {
			void this.pollOnce().catch((error: unknown) => {
				this.#onError?.(error);
			});
		}, REALTIME_FRAME_POLL_INTERVAL_MS);
	}

	stop(): void {
		this.#running = false;
		this.#runEpoch += 1;
		if (this.#timer === undefined) return;
		this.#scheduler.clearInterval(this.#timer);
		this.#timer = undefined;
	}

	pollOnce(): Promise<void> {
		if (this.#inFlight !== undefined) return this.#inFlight;
		const runEpoch = this.#runEpoch;
		const run = this.#poll(runEpoch).finally(() => {
			if (this.#inFlight === run) this.#inFlight = undefined;
		});
		this.#inFlight = run;
		return run;
	}

	async #poll(runEpoch: number): Promise<void> {
		let observation: DeviceObservationResult;
		try {
			const raw = await this.#invokeRpc(
				DEVICE_FAST_PATH_OBSERVE_RPC,
				buildRealtimeFramePollPayload(this.#targetId),
			);
			if (runEpoch !== this.#runEpoch) return;
			observation = deviceObservationResultSchema.parse(raw);
		} catch (error) {
			if (runEpoch === this.#runEpoch) {
				await this.#handleHardwareUnavailable("TARGET_UNAVAILABLE", "unknown");
			}
			throw error;
		}
		if (runEpoch !== this.#runEpoch) return;

		const fence = this.#fenceReader.read(this.#targetId);
		const capturedAtMs = this.#now();
		const activeAppId = fence?.activeAppId ?? activeAppIdFromObservation(observation);
		const blockedReason =
			observation.privacyBlockedReason ??
			(fence === undefined ? "LIVE_FENCE_UNAVAILABLE" : undefined);

		if (blockedReason === undefined && observation.frame === undefined) {
			const reason = observation.frameUnavailableReason ?? "FRAME_UNAVAILABLE";
			await this.#handleHardwareUnavailable(reason, activeAppId);
			return;
		}

		const frameSeq = this.#nextFrameSeq(observation.frameSeq);
		const outputFrame =
			observation.outputFrame ?? buildFallbackOutputFrame(this.#targetId, observation, fence);
		const dualFence = fence?.dualFence ?? UNAVAILABLE_DUAL_FENCE;
		const focusWindowHash = fence?.focusWindowHash ?? UNAVAILABLE_FOCUS_HASH;

		const entry: FrameFenceEntry = {
			activeAppId,
			capturedAtMs,
			dualFence,
			focusWindowHash,
			frameSeq,
			outputFrame,
			...(blockedReason === undefined ? {} : { privacyBlockedReason: blockedReason }),
			resolvedCandidates: blockedReason === undefined ? [...(observation.candidates ?? [])] : [],
		};
		this.#frameRing.store(entry);

		if (blockedReason !== undefined) {
			this.#lastBlockedReason = blockedReason;
			await this.#sink.emitPrivacyBlock({
				activeAppId,
				capturedAtMs,
				frameSeq,
				reason: blockedReason,
				targetId: this.#targetId,
				type: "realtime.frame.privacy_blocked",
			});
			return;
		}

		const capturedFrame = observation.frame;
		if (capturedFrame === undefined) return;
		this.#lastBlockedReason = undefined;
		const imageBytes = Uint8Array.from(Buffer.from(capturedFrame.base64Data, "base64"));
		await this.#sink.pushFrame(
			frozenRedactedFrame({
				activeAppId,
				capturedAtMs,
				dualFence,
				focusWindowHash,
				frameSeq,
				imageBytes,
				imageMime: capturedFrame.mimeType,
				outputFrame,
				targetId: this.#targetId,
			}),
		);
	}

	async #handleHardwareUnavailable(reason: string, activeAppId: string): Promise<void> {
		this.#frameRing.clear();
		if (this.#lastBlockedReason === reason) return;
		this.#lastBlockedReason = reason;
		try {
			await this.#sink.emitPrivacyBlock({
				activeAppId,
				capturedAtMs: this.#now(),
				frameSeq: Math.max(0, this.#lastFrameSeq),
				reason,
				targetId: this.#targetId,
				type: "realtime.frame.privacy_blocked",
			});
		} catch {}
	}

	#nextFrameSeq(reported: number | undefined): number {
		if (reported !== undefined && reported > this.#lastFrameSeq) {
			this.#lastFrameSeq = reported;
			return reported;
		}
		this.#lastFrameSeq = Math.max(0, this.#lastFrameSeq + 1);
		return this.#lastFrameSeq;
	}
}
