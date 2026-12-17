import { describe, expect, test } from "bun:test";
import {
	DEVICE_FAST_PATH_OBSERVE_RPC,
	deviceObservationResultSchema,
	type DeviceObservationResult,
	type DualFenceToken,
	type OutputCoordinateFrame,
} from "@tsukaima/contracts";
import { FrameFenceRing } from "../src/services/realtime/frame-fence-ring.ts";
import {
	REALTIME_FRAME_POLL_INTERVAL_MS,
	RealtimeFramePoller,
	type RealtimeFramePollerScheduler,
	type RealtimeFramePollerSink,
	type RealtimePollerFenceSnapshot,
	type RealtimeRedactedFrame,
	type RealtimeFramePrivacyBlockEvent,
} from "../src/services/realtime/realtime-frame-poller.ts";

const START_MS = 40_000_000;
const TARGET_ID = "linux:demo:a";
const IMAGE_BYTES = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0x03]);

const DUAL_FENCE: DualFenceToken = {
	agentBootNonce: "0123456789abcdef",
	devicePreemptSeq: 2,
	runnerRunEpoch: 7,
	topologyVersion: 3,
};

const OUTPUT_FRAME: OutputCoordinateFrame = {
	logicalInjectSize: { height: 720, width: 1_280 },
	outputId: "output-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 3,
	transformRot: 0,
};

const FENCE: RealtimePollerFenceSnapshot = {
	activeAppId: "demo.app",
	dualFence: DUAL_FENCE,
	focusWindowHash: "abcdef0123456789",
};

function observation(overrides: Partial<DeviceObservationResult> = {}): DeviceObservationResult {
	return deviceObservationResultSchema.parse({
		activeApp: { appId: "demo.app", title: "Demo App", windowId: "w1" },
		candidates: [],
		capturedAtMs: START_MS - 10,
		frame: {
			base64Data: Buffer.from(IMAGE_BYTES).toString("base64"),
			height: 720,
			mimeType: "image/jpeg",
			width: 1_280,
		},
		frameSeq: 1,
		outputFrame: OUTPUT_FRAME,
		resolution: { height: 720, width: 1_280 },
		targetId: TARGET_ID,
		...overrides,
	});
}

class FakeScheduler implements RealtimeFramePollerScheduler {
	readonly intervals = new Map<number, { readonly callback: () => void; readonly ms: number }>();
	#nextHandle = 0;

	setInterval(callback: () => void, ms: number): unknown {
		const handle = ++this.#nextHandle;
		this.intervals.set(handle, { callback, ms });
		return handle;
	}

	clearInterval(handle: unknown): void {
		this.intervals.delete(handle as number);
	}

	tick(): void {
		for (const { callback } of this.intervals.values()) callback();
	}
}

function createSink(): {
	readonly frames: RealtimeRedactedFrame[];
	readonly privacyBlocks: RealtimeFramePrivacyBlockEvent[];
	readonly sink: RealtimeFramePollerSink;
} {
	const frames: RealtimeRedactedFrame[] = [];
	const privacyBlocks: RealtimeFramePrivacyBlockEvent[] = [];
	return {
		frames,
		privacyBlocks,
		sink: {
			emitPrivacyBlock(event) {
				privacyBlocks.push(event);
			},
			pushFrame(frame) {
				frames.push(frame);
			},
		},
	};
}

function deferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
} {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

describe("RealtimeFramePoller", () => {
	test("polls at 1 FPS with the exact edge-redacted observe payload and feeds the ring", async () => {
		const clock = { current: START_MS };
		const ring = new FrameFenceRing({ now: () => clock.current });
		const scheduler = new FakeScheduler();
		const { frames, privacyBlocks, sink } = createSink();
		const calls: Array<{ readonly input: unknown; readonly method: string }> = [];
		const poller = new RealtimeFramePoller({
			fenceReader: { read: () => FENCE },
			frameRing: ring,
			invokeRpc: async (method, input) => {
				calls.push({ input, method });
				return observation();
			},
			now: () => clock.current,
			scheduler,
			sink,
			targetId: TARGET_ID,
		});

		poller.start();
		expect(poller.running).toBe(true);
		expect([...scheduler.intervals.values()]).toEqual([
			{ callback: expect.any(Function), ms: REALTIME_FRAME_POLL_INTERVAL_MS },
		]);

		scheduler.tick();
		await flushMicrotasks();

		expect(calls).toEqual([
			{
				input: {
					annotateSom: false,
					includeUiTree: false,
					privacyFailClosed: true,
					targetId: TARGET_ID,
				},
				method: DEVICE_FAST_PATH_OBSERVE_RPC,
			},
		]);
		expect(Object.keys(calls[0]?.input as Record<string, unknown>).toSorted()).toEqual([
			"annotateSom",
			"includeUiTree",
			"privacyFailClosed",
			"targetId",
		]);
		expect(ring.get(1)).toMatchObject({
			activeAppId: "demo.app",
			capturedAtMs: START_MS,
			dualFence: DUAL_FENCE,
			focusWindowHash: "abcdef0123456789",
			frameSeq: 1,
			outputFrame: OUTPUT_FRAME,
		});
		expect(frames).toHaveLength(1);
		expect(frames[0]).toMatchObject({
			activeAppId: "demo.app",
			capturedAtMs: START_MS,
			dualFence: DUAL_FENCE,
			focusWindowHash: "abcdef0123456789",
			frameSeq: 1,
			imageMime: "image/jpeg",
			outputFrame: OUTPUT_FRAME,
			targetId: TARGET_ID,
		});
		expect([...(frames[0]?.imageBytes ?? [])]).toEqual([...IMAGE_BYTES]);
		expect(privacyBlocks).toEqual([]);

		poller.stop();
		expect(poller.running).toBe(false);
		expect(scheduler.intervals.size).toBe(0);
		scheduler.tick();
		await flushMicrotasks();
		expect(calls).toHaveLength(1);

		poller.start();
		expect(poller.running).toBe(true);
		expect(scheduler.intervals.size).toBe(1);
		poller.stop();
	});

	test("privacy blocks emit an event, record a blocked entry, and never forward image bytes", async () => {
		const ring = new FrameFenceRing({ now: () => START_MS });
		const { frames, privacyBlocks, sink } = createSink();
		const poller = new RealtimeFramePoller({
			fenceReader: { read: () => FENCE },
			frameRing: ring,
			invokeRpc: async () =>
				observation({
					frameSeq: 9,
					privacyBlockedReason: "PRIVACY_TOPLEVEL_BLOCKED",
				}),
			now: () => START_MS,
			sink,
			targetId: TARGET_ID,
		});

		await poller.pollOnce();

		expect(frames).toEqual([]);
		expect(privacyBlocks).toEqual([
			{
				activeAppId: "demo.app",
				capturedAtMs: START_MS,
				frameSeq: 9,
				reason: "PRIVACY_TOPLEVEL_BLOCKED",
				targetId: TARGET_ID,
				type: "realtime.frame.privacy_blocked",
			},
		]);
		expect(ring.size).toBe(1);
		expect(ring.get(9)).toBeUndefined();
		expect(ring.snapshot(9)).toBeUndefined();
	});

	test("missing live fence state fails closed without forwarding frame bytes", async () => {
		const ring = new FrameFenceRing({ now: () => START_MS });
		const { frames, privacyBlocks, sink } = createSink();
		const poller = new RealtimeFramePoller({
			fenceReader: { read: () => undefined },
			frameRing: ring,
			invokeRpc: async () => observation({ frameSeq: 3 }),
			now: () => START_MS,
			sink,
			targetId: TARGET_ID,
		});

		await poller.pollOnce();

		expect(frames).toEqual([]);
		expect(privacyBlocks[0]?.reason).toBe("LIVE_FENCE_UNAVAILABLE");
		expect(privacyBlocks[0]?.frameSeq).toBe(3);
		expect(ring.size).toBe(1);
		expect(ring.get(3)).toBeUndefined();
	});

	test("skips ticks while a poll is in flight and resumes after it settles", async () => {
		const ring = new FrameFenceRing({ now: () => START_MS });
		const scheduler = new FakeScheduler();
		const { frames, sink } = createSink();
		const first = deferred<DeviceObservationResult>();
		let calls = 0;
		const poller = new RealtimeFramePoller({
			fenceReader: { read: () => FENCE },
			frameRing: ring,
			invokeRpc: async () => {
				calls += 1;
				return calls === 1 ? first.promise : observation({ frameSeq: 2 });
			},
			now: () => START_MS,
			scheduler,
			sink,
			targetId: TARGET_ID,
		});

		poller.start();
		scheduler.tick();
		scheduler.tick();
		scheduler.tick();
		await flushMicrotasks();
		expect(calls).toBe(1);

		first.resolve(observation({ frameSeq: 1 }));
		await flushMicrotasks();
		expect(frames).toHaveLength(1);

		scheduler.tick();
		await flushMicrotasks();
		expect(calls).toBe(2);
		expect(frames.map((frame) => frame.frameSeq)).toEqual([1, 2]);
		poller.stop();
	});

	test("stop clears the interval and suppresses an in-flight poll result", async () => {
		const ring = new FrameFenceRing({ now: () => START_MS });
		const scheduler = new FakeScheduler();
		const { frames, sink } = createSink();
		const pending = deferred<DeviceObservationResult>();
		const poller = new RealtimeFramePoller({
			fenceReader: { read: () => FENCE },
			frameRing: ring,
			invokeRpc: async () => pending.promise,
			now: () => START_MS,
			scheduler,
			sink,
			targetId: TARGET_ID,
		});

		poller.start();
		scheduler.tick();
		await flushMicrotasks();
		poller.stop();

		pending.resolve(observation());
		await flushMicrotasks();

		expect(frames).toEqual([]);
		expect(ring.size).toBe(0);
		expect(scheduler.intervals.size).toBe(0);
	});
});
