import { describe, expect, test } from "bun:test";
import {
	CrossPlaneGateInputSchema,
	FrameEnvelopeSchema,
	GeometryStampSchema,
	PlaneBindingContractSchema,
	computeGeometryHash,
	fnv1a64Hex,
	parseFrameEnvelopeJson,
	serializeFrameEnvelope,
} from "@tsukaima/contracts";
import {
	evaluateCrossPlaneGate,
	mapGuestPixelsToNormalized,
	mapNormalizedToGuestPixels,
} from "./cross-plane-gate.ts";
import { HybridPlaneCoordinator } from "./hybrid-plane-coordinator.ts";
import {
	ScreencapCircuitBreaker,
	stripStdoutNoiseBeforePngMagic,
} from "./screencap-circuit-breaker.ts";

function makeGeometry(overrides: Partial<Parameters<typeof computeGeometryHash>[0]> = {}) {
	const base = {
		captureRect: [0, 0, 1920, 1080] as [number, number, number, number],
		displayId: 0,
		guestHeight: 1080,
		guestWidth: 1920,
		multiWindowsEnabled: false,
		rotation: 0 as const,
		scaleFactor: 1.25,
		...overrides,
	};
	return GeometryStampSchema.parse({
		...base,
		geomHash: computeGeometryHash(base),
	});
}

function makeMinimalValidPngBuffer(): Uint8Array {
	const buf = new Uint8Array(57);
	// 8-byte PNG signature
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	// IHDR chunk length (13) + "IHDR" tag
	buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
	// IEND tag at tail
	buf.set([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44], 45);
	return buf;
}

describe("Computer Use 3.0 v2 Linux+Waydroid hybrid plane red-team suite", () => {
	test("Golden Vectors: UTF-8 FNV-1a 64-bit computeGeometryHash matches Rust toplevel_privacy::fnv1a64_hex and FrameEnvelope serializes to JSON", () => {
		expect(fnv1a64Hex("0|1080|2400|0|0,0,1080,2400|1.0000|0")).toBe("d9fb0556ad36ec96");
		expect(fnv1a64Hex("1|1920|1080|90|100,50,1720,980|1.2500|0")).toBe("2b1c44716da74d4f");
		expect(fnv1a64Hex("0|1280|720|270|0,0,1280,720|1.5000|1")).toBe("ef34819df4ad04e5");

		expect(
			computeGeometryHash({
				captureRect: [100, 50, 1720, 980],
				displayId: 1,
				guestHeight: 1080,
				guestWidth: 1920,
				multiWindowsEnabled: false,
				rotation: 90,
				scaleFactor: 1.25,
			}),
		).toBe("2b1c44716da74d4f");

		expect(() =>
			computeGeometryHash({
				captureRect: [0, 0, 1080, 2400],
				displayId: 0,
				guestHeight: 2400,
				guestWidth: 1080,
				multiWindowsEnabled: false,
				rotation: 0,
				scaleFactor: Number.NaN,
			}),
		).toThrow();

		const env = FrameEnvelopeSchema.parse({
			capturedAtMonoNs: 1_234_567_890_123_456_789n,
			frameSeq: 7,
			planeId: "android:waydroid",
		});
		const json = JSON.stringify(serializeFrameEnvelope(env));
		expect(parseFrameEnvelopeJson(json)).toEqual(env);
	});

	test("V2: host human preemption invalidates guest fence token, revokes guest lease, and requires cancel sweep before re-handoff", () => {
		const cancelReasons: string[] = [];
		const guestPlaneId = "android:192.168.240.112:5555";
		const coordinator = new HybridPlaneCoordinator({
			contract: PlaneBindingContractSchema.parse({
				bindingId: "bind-1",
				guestPlaneId,
				hostPlaneId: "linux:host",
			}),
			onGuestCancelSweep: (r) => cancelReasons.push(r),
		});

		const geom = makeGeometry();
		const gateInput = CrossPlaneGateInputSchema.parse({
			expectedGeomHash: geom.geomHash,
			freezerState: "THAWED",
			geometry: geom,
			guestFocusInAllowlist: true,
			hostFocusIsGuest: true,
			hostModalOccluded: false,
			inRealtimeCanvas: true,
		});

		// Without lease handoff to guest, dispatch is denied fail-closed!
		const initialHostToken = coordinator.issueFenceToken();
		expect(coordinator.admitGuestDispatch(initialHostToken, gateInput)).toMatchObject({
			allowed: false,
			code: "LEASE_NOT_HELD_BY_GUEST",
		});

		coordinator.handoffLease(guestPlaneId);
		const guestToken = coordinator.issueFenceToken();
		expect(coordinator.admitGuestDispatch(guestToken, gateInput).allowed).toBe(true);
		coordinator.recordGuestQueuedActions(6);

		// Human moves mouse on host -> immediate preemption + cancel sweep + lease revoked to host
		coordinator.triggerHostHumanPreempt();
		expect(coordinator.getQueuedGuestActionCount()).toBe(0);
		expect(coordinator.getActiveLeasePlaneId()).toBe("linux:host");
		expect(cancelReasons).toEqual(["host_human_preempt"]);
		expect(() => coordinator.handoffLease(guestPlaneId)).toThrow();

		// Old token rejected immediately
		const blocked = coordinator.admitGuestDispatch(guestToken, gateInput);
		expect(blocked.allowed).toBe(false);
		expect(blocked.code).toBe("PREEMPTED_OR_EPOCH_MISMATCH");

		// Even after resume, handoffLease & dispatch remain blocked until cancel sweep is acknowledged!
		const postResumeToken = coordinator.resumeAfterPreempt();
		expect(() => coordinator.handoffLease(guestPlaneId)).toThrow();
		const needSweep = coordinator.admitGuestDispatch(postResumeToken, gateInput);
		expect(needSweep.allowed).toBe(false);
		expect(needSweep.code).toBe("CANCEL_SWEEP_REQUIRED");

		coordinator.acknowledgeCancelSweep();
		coordinator.handoffLease(guestPlaneId);
		const reacquiredToken = coordinator.issueFenceToken();
		expect(coordinator.admitGuestDispatch(reacquiredToken, gateInput).allowed).toBe(true);
	});

	test("V3: LXC THAWED -> FREEZING -> FROZEN jitter drops queue, bumps leaseEpoch once per freeze, and forces post-thaw ACTION_CANCEL", () => {
		const coordinator = new HybridPlaneCoordinator({
			contract: PlaneBindingContractSchema.parse({
				bindingId: "bind-2",
				guestPlaneId: "android:waydroid",
				hostPlaneId: "linux:host",
			}),
		});

		coordinator.handoffLease("android:waydroid");
		const geom = makeGeometry();
		const gateInput = CrossPlaneGateInputSchema.parse({
			expectedGeomHash: geom.geomHash,
			freezerState: "THAWED",
			geometry: geom,
			guestFocusInAllowlist: true,
			hostFocusIsGuest: true,
			hostModalOccluded: false,
			inRealtimeCanvas: true,
		});

		coordinator.recordGuestQueuedActions(4);
		const prevLease = coordinator.getLeaseEpoch();
		const freezing = coordinator.updateLxcFreezerState("FREEZING");
		expect(freezing.droppedQueue).toBe(true);
		expect(freezing.leaseEpoch).toBe(prevLease + 1);
		expect(freezing.needsCancelSweep).toBe(true);
		expect(coordinator.getQueuedGuestActionCount()).toBe(0);

		// Jitter FREEZING -> FROZEN keeps needsCancelSweep=true and queue clamped to 0
		coordinator.recordGuestQueuedActions(9);
		expect(coordinator.getQueuedGuestActionCount()).toBe(0);
		const frozen = coordinator.updateLxcFreezerState("FROZEN");
		expect(frozen.needsCancelSweep).toBe(true);

		// Fresh fence token reflecting bumped leaseEpoch still hits ERR_LXC_CONTAINER_FROZEN while frozen
		const frozenToken = coordinator.issueFenceToken();
		expect(coordinator.admitGuestDispatch(frozenToken, gateInput).code).toBe(
			"ERR_LXC_CONTAINER_FROZEN",
		);

		// Thawed: first dispatch blocked until ACTION_CANCEL sweep is flushed
		coordinator.updateLxcFreezerState("THAWED");
		const thawedToken = coordinator.issueFenceToken();
		expect(coordinator.admitGuestDispatch(thawedToken, gateInput).code).toBe(
			"CANCEL_SWEEP_REQUIRED",
		);

		coordinator.acknowledgeCancelSweep();
		expect(coordinator.admitGuestDispatch(thawedToken, gateInput).allowed).toBe(true);
	});

	test("V3b & V5: CrossPlaneGate blocks modal occlusion, multi_windows=true, and stale geomHash", () => {
		const geom = makeGeometry();

		expect(
			evaluateCrossPlaneGate(
				CrossPlaneGateInputSchema.parse({
					expectedGeomHash: geom.geomHash,
					freezerState: "THAWED",
					geometry: geom,
					guestFocusInAllowlist: true,
					hostFocusIsGuest: true,
					hostModalOccluded: true,
					inRealtimeCanvas: true,
				}),
			),
		).toMatchObject({ allowed: false, code: "ERR_HOST_MODAL_OCCLUDED" });

		const multiWinGeom = makeGeometry({ multiWindowsEnabled: true });
		expect(
			evaluateCrossPlaneGate(
				CrossPlaneGateInputSchema.parse({
					expectedGeomHash: multiWinGeom.geomHash,
					freezerState: "THAWED",
					geometry: multiWinGeom,
					guestFocusInAllowlist: true,
					hostFocusIsGuest: true,
					hostModalOccluded: false,
					inRealtimeCanvas: true,
				}),
			),
		).toMatchObject({ allowed: false, code: "ERR_MULTI_WINDOWS_FORBIDDEN" });

		expect(
			evaluateCrossPlaneGate(
				CrossPlaneGateInputSchema.parse({
					expectedGeomHash: "0000000000000000",
					freezerState: "THAWED",
					geometry: geom,
					guestFocusInAllowlist: true,
					hostFocusIsGuest: true,
					hostModalOccluded: false,
					inRealtimeCanvas: true,
				}),
			),
		).toMatchObject({ allowed: false, code: "ERR_STALE_GEOMETRY" });
	});

	test("V5: fractional scale 1.0x-2.0x x 4 rotations roundtrip within <= 1px and clamp out-of-bounds pixels", () => {
		const scales = [1, 1.25, 1.5, 1.75, 2];
		const rotations = [0, 90, 180, 270] as const;

		for (const scaleFactor of scales) {
			for (const rotation of rotations) {
				const geom = makeGeometry({ rotation, scaleFactor });
				const px = mapNormalizedToGuestPixels(0.41, 0.73, geom);
				const back = mapGuestPixelsToNormalized(px.xPx, px.yPx, geom);
				expect(Math.abs((back.xNorm - 0.41) * geom.guestWidth)).toBeLessThanOrEqual(1);
				expect(Math.abs((back.yNorm - 0.73) * geom.guestHeight)).toBeLessThanOrEqual(1);
			}
		}

		const clamped = mapGuestPixelsToNormalized(-100, 99_999, makeGeometry({ rotation: 90 }));
		expect(clamped.xNorm).toBeGreaterThanOrEqual(0);
		expect(clamped.xNorm).toBeLessThanOrEqual(1);
		expect(clamped.yNorm).toBeGreaterThanOrEqual(0);
		expect(clamped.yNorm).toBeLessThanOrEqual(1);
	});

	test("V4: ScreencapCircuitBreaker strips AMD noise, rejects truncated/oversized garbage and future clock skew, and trips CAPTURE_DEGRADED", () => {
		const prefix = new TextEncoder().encode(
			"/vendor/etc/hwdata/amdgpu.ids: No such file or directory\n",
		);
		const validPng = makeMinimalValidPngBuffer();
		const polluted = new Uint8Array(prefix.byteLength + validPng.byteLength);
		polluted.set(prefix, 0);
		polluted.set(validPng, prefix.byteLength);

		const cleaned = stripStdoutNoiseBeforePngMagic(polluted);
		expect(cleaned).not.toBeNull();
		expect(cleaned?.byteLength).toBe(validPng.byteLength);
		expect(cleaned?.[0]).toBe(0x89);

		// Truncated 8-byte PNG header without IHDR/IEND is rejected
		expect(
			stripStdoutNoiseBeforePngMagic(
				new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			),
		).toBeNull();

		// PNG magic buried beyond maxPrefixBytes cap is rejected without unbounded scan
		const hugePrefix = new Uint8Array(1024 + validPng.byteLength);
		hugePrefix.set(validPng, 1024);
		expect(stripStdoutNoiseBeforePngMagic(hugePrefix, 512)).toBeNull();

		const breaker = new ScreencapCircuitBreaker({ consecutiveTimeoutThreshold: 2 });
		const env1 = FrameEnvelopeSchema.parse({
			capturedAtMonoNs: 1_000_000_000n,
			frameSeq: 1,
			planeId: "android:waydroid",
		});
		expect(breaker.validateFrameEnvelope(env1, 1_100_000_000n)).toEqual({
			ageMs: 100,
			fresh: true,
		});

		expect(breaker.validateFrameEnvelope(env1, 1_120_000_000n)).toMatchObject({
			code: "DUPLICATE_FRAME_SEQ",
			fresh: false,
		});

		// Forged future timestamp (>25ms ahead) rejected without advancing lastFrameSeq!
		const futureEnv = FrameEnvelopeSchema.parse({
			capturedAtMonoNs: 2_000_000_000n,
			frameSeq: 2,
			planeId: "android:waydroid",
		});
		expect(breaker.validateFrameEnvelope(futureEnv, 1_100_000_000n)).toMatchObject({
			code: "FUTURE_CLOCK_SKEW",
			fresh: false,
		});

		const env2 = FrameEnvelopeSchema.parse({
			capturedAtMonoNs: 1_000_000_000n,
			frameSeq: 2,
			planeId: "android:waydroid",
		});
		expect(breaker.validateFrameEnvelope(env2, 1_300_000_000n)).toMatchObject({
			code: "STALE_FRAME",
			fresh: false,
		});

		breaker.recordTimeout();
		expect(breaker.isDegraded()).toBe(false);
		breaker.recordTimeout();
		expect(breaker.isDegraded()).toBe(true);
		expect(breaker.validateFrameEnvelope(env2, 1_050_000_000n)).toMatchObject({
			code: "CAPTURE_DEGRADED",
			fresh: false,
		});
	});
});
