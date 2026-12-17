import { describe, expect, test } from "bun:test";
import type { CandidateElement, DualFenceToken, OutputCoordinateFrame } from "@tsukaima/contracts";
import {
	FRAME_FENCE_MAX_AGE_MS,
	FRAME_FENCE_RING_CAPACITY,
	FrameFenceRing,
	type FrameFenceEntry,
} from "../src/services/realtime/frame-fence-ring.ts";

const START_MS = 20_000_000;

const DUAL_FENCE: DualFenceToken = {
	agentBootNonce: "0123456789abcdef",
	devicePreemptSeq: 2,
	runnerRunEpoch: 5,
	topologyVersion: 3,
};

const CANDIDATE: CandidateElement = {
	bbox10k: [100, 200, 300, 400],
	id: "e001",
	label: "Synthetic Button",
	outputId: "output-1",
	patchDhash64: "fedcba9876543210",
	role: "button",
	source: "atspi",
	suspectRiskTags: [],
};

const OUTPUT_FRAME: OutputCoordinateFrame = {
	logicalInjectSize: { height: 720, width: 1_280 },
	outputId: "output-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 3,
	transformRot: 0,
};

function makeEntry(
	frameSeq: number,
	capturedAtMs: number,
	overrides: Partial<FrameFenceEntry> = {},
) {
	return {
		activeAppId: "demo.app",
		capturedAtMs,
		dualFence: DUAL_FENCE,
		focusWindowHash: "abcdef0123456789",
		frameSeq,
		outputFrame: OUTPUT_FRAME,
		resolvedCandidates: [CANDIDATE],
		...overrides,
	} satisfies FrameFenceEntry;
}

describe("FrameFenceRing", () => {
	test("stores frame fences and expires live lookups after maxAgeMs", () => {
		const clock = { current: START_MS };
		const ring = new FrameFenceRing({ now: () => clock.current });
		expect(ring.capacity).toBe(FRAME_FENCE_RING_CAPACITY);
		expect(ring.maxAgeMs).toBe(FRAME_FENCE_MAX_AGE_MS);

		ring.store(makeEntry(1, START_MS));
		expect(ring.get(1)).toMatchObject({
			activeAppId: "demo.app",
			dualFence: DUAL_FENCE,
			focusWindowHash: "abcdef0123456789",
			frameSeq: 1,
			outputFrame: OUTPUT_FRAME,
			resolvedCandidates: [CANDIDATE],
		});
		expect(ring.lookup(1)?.frameSeq).toBe(1);

		clock.current += FRAME_FENCE_MAX_AGE_MS;
		expect(ring.get(1)?.frameSeq).toBe(1);
		clock.current += 1;
		expect(ring.get(1)).toBeUndefined();
		expect(ring.lookup(1)).toBeUndefined();
	});

	test("snapshot returns a deep-frozen copy after expiry while evicted entries stay gone", () => {
		const clock = { current: START_MS };
		const ring = new FrameFenceRing({ now: () => clock.current });
		ring.store(makeEntry(1, START_MS));

		clock.current += FRAME_FENCE_MAX_AGE_MS + 10_000;
		const snapshot = ring.snapshot(1);
		expect(snapshot).toBeDefined();
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot?.dualFence)).toBe(true);
		expect(Object.isFrozen(snapshot?.outputFrame.logicalInjectSize)).toBe(true);
		expect(Object.isFrozen(snapshot?.resolvedCandidates)).toBe(true);
		expect(Object.isFrozen(snapshot?.resolvedCandidates[0])).toBe(true);
		expect(snapshot?.resolvedCandidates[0]?.bbox10k).toEqual([100, 200, 300, 400]);

		for (let frameSeq = 2; frameSeq <= FRAME_FENCE_RING_CAPACITY; frameSeq += 1) {
			ring.store(makeEntry(frameSeq, START_MS));
		}
		expect(ring.size).toBe(FRAME_FENCE_RING_CAPACITY);
		ring.store(makeEntry(FRAME_FENCE_RING_CAPACITY + 1, START_MS));
		expect(ring.get(1)).toBeUndefined();
		expect(ring.snapshot(1)).toBeUndefined();
		expect(ring.size).toBe(FRAME_FENCE_RING_CAPACITY);
	});

	test("privacy-blocked frames are never returned by lookup or snapshot", () => {
		const ring = new FrameFenceRing({ now: () => START_MS });
		ring.store(makeEntry(7, START_MS, { privacyBlockedReason: "PRIVACY_TOPLEVEL_BLOCKED" }));
		expect(ring.get(7)).toBeUndefined();
		expect(ring.lookup(7)).toBeUndefined();
		expect(ring.snapshot(7)).toBeUndefined();
	});

	test("stores defensive frozen copies and evicts oldest entries at capacity", () => {
		const clock = { current: START_MS };
		const ring = new FrameFenceRing({ now: () => clock.current });
		const input = makeEntry(1, START_MS, {
			resolvedCandidates: [{ ...CANDIDATE, suspectRiskTags: [] }],
		});
		const stored = ring.store(input);
		expect(Object.isFrozen(stored)).toBe(true);
		expect(Object.isFrozen(stored.resolvedCandidates[0])).toBe(true);
		input.resolvedCandidates[0]!.label = "Mutated After Store";
		expect(ring.get(1)?.resolvedCandidates[0]?.label).toBe("Synthetic Button");

		clock.current = START_MS + 1;
		ring.store(makeEntry(1, START_MS + 1));
		expect(ring.size).toBe(1);
		expect(ring.get(1)?.capturedAtMs).toBe(START_MS + 1);
	});
});
