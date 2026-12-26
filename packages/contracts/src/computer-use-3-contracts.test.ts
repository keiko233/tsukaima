import { describe, expect, test } from "bun:test";
import {
	CHUNK_POINTER_ID_MIN,
	CoordLedgerEpochSchema,
	MotorTimelineChunkSchema,
	PlaneCapabilitiesSchema,
	REFLEX_POINTER_ID_MIN,
	ReflexRuleSchema,
	RoutablePointerActionSchema,
	SignedDowngradeTokenSchema,
	SurfaceControlModeSchema,
	SurfaceModeStateSchema,
	SurfaceTelemetrySnapshotSchema,
	compareSurfaceModes,
	isExecHardGatedMode,
	maxSurfaceMode,
	reflexTapToPointerActions,
	resolvePlaneBindingStatus,
} from "./index.ts";

describe("Computer Use 3.0 v2 contracts", () => {
	test("SurfaceControlMode lattice ordering and hard exec gating", () => {
		expect(SurfaceControlModeSchema.parse("realtime_canvas")).toBe("realtime_canvas");
		expect(compareSurfaceModes("cli_batch", "hybrid_work")).toBeLessThan(0);
		expect(compareSurfaceModes("hybrid_work", "gui_interactive")).toBeLessThan(0);
		expect(compareSurfaceModes("gui_interactive", "realtime_canvas")).toBeLessThan(0);
		expect(maxSurfaceMode("cli_batch", "realtime_canvas", "gui_interactive")).toBe(
			"realtime_canvas",
		);
		expect(isExecHardGatedMode("realtime_canvas")).toBe(true);
		expect(isExecHardGatedMode("gui_interactive")).toBe(false);
		expect(isExecHardGatedMode("hybrid_work")).toBe(false);
		expect(isExecHardGatedMode("cli_batch")).toBe(false);
	});

	test("SurfaceModeState enforces non-empty identifiers, safe integers, and nonce-bound downgrade tokens", () => {
		expect(
			SurfaceModeStateSchema.safeParse({
				effectiveMode: "gui_interactive",
				latchedEpochMode: "gui_interactive",
				modeSource: "telemetry",
				planeId: "",
				surfaceEpoch: "epoch-1",
				telemetryMode: "gui_interactive",
				updatedAtMonoMs: 100,
			}).success,
		).toBe(false);

		expect(
			SurfaceModeStateSchema.safeParse({
				effectiveMode: "gui_interactive",
				latchedEpochMode: "gui_interactive",
				modeSource: "telemetry",
				planeId: "linux:host",
				surfaceEpoch: "",
				telemetryMode: "gui_interactive",
				updatedAtMonoMs: 100,
			}).success,
		).toBe(false);

		expect(
			SurfaceModeStateSchema.safeParse({
				effectiveMode: "gui_interactive",
				latchedEpochMode: "gui_interactive",
				modeSource: "telemetry",
				planeId: "linux:host",
				surfaceEpoch: "epoch-1",
				telemetryMode: "gui_interactive",
				updatedAtMonoMs: Number.MAX_SAFE_INTEGER + 1,
			}).success,
		).toBe(false);

		const telemetry = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount: 0,
			hasRawGraphicsSurface: true,
			opaqueSurfaceCoverageRatio: 0.85,
			osKind: "android",
			planeId: "android:waydroid",
			surfaceEpoch: "pid-901:win-1",
			timestampMonoMs: 500,
		});
		expect(telemetry.androidAppCategory).toBe("undefined");
		expect(telemetry.audioUsage).toBe("none");

		const token = SignedDowngradeTokenSchema.parse({
			expiresAtMonoMs: 10_000,
			issuedAtMonoMs: 1_000,
			issuedBy: "human_operator",
			nonce: "nonce-0123456789abcdef",
			planeId: "linux:host",
			signatureHex: "a".repeat(64),
			surfaceEpoch: "pid-901:win-1",
			targetMode: "hybrid_work",
		});
		expect(token.targetMode).toBe("hybrid_work");

		expect(
			SignedDowngradeTokenSchema.safeParse({
				...token,
				nonce: "short",
			}).success,
		).toBe(false);
		expect(
			SignedDowngradeTokenSchema.safeParse({
				...token,
				expiresAtMonoMs: 500,
				issuedAtMonoMs: 1_000,
			}).success,
		).toBe(false);
	});

	test("MotorTimelineChunkSchema accepts 8-key chords, mouseRel, and multi-touch pointers", () => {
		const chunk = MotorTimelineChunkSchema.parse({
			chunkId: "chk-1",
			epoch: {
				contentRect: [0, 0, 1920, 1080],
				logicalHeight: 1080,
				logicalWidth: 1920,
				videoHeight: 1080,
				videoWidth: 1920,
			},
			obsMonoMs: 12_345,
			planeId: "linux:host",
			seq: 1,
			sliceMs: 33,
			slices: [
				{
					dtOffsetMs: 0,
					keysDown: ["w", "shift", "space", "e", "q"],
					mouseButtons: 1,
					mouseRel: { dx: 18, dy: -6 },
					pointers: [
						{
							phase: "down",
							pointerId: CHUNK_POINTER_ID_MIN,
							xNorm: 0.2,
							yNorm: 0.85,
						},
					],
				},
				{
					dtOffsetMs: 33,
					keysDown: ["w", "shift"],
					mouseButtons: 1,
					mouseRel: { dx: 14, dy: -4 },
				},
			],
			surfaceEpoch: "ep-1",
		});
		expect(chunk.slices).toHaveLength(2);
		expect(chunk.socdPolicy).toBe("last_input_wins");
		expect(chunk.mergeMode).toBe("cut_at_seq");
	});

	test("MotorTimelineChunkSchema rejects duration > 2000ms, non-monotonic slices, unsafe ints, or empty epoch", () => {
		const baseEpoch = CoordLedgerEpochSchema.parse({
			contentRect: [0, 0, 1280, 720],
			logicalHeight: 720,
			logicalWidth: 1280,
			videoHeight: 720,
			videoWidth: 1280,
		});

		expect(
			MotorTimelineChunkSchema.safeParse({
				chunkId: "chk-long",
				epoch: baseEpoch,
				obsMonoMs: 100,
				planeId: "linux:host",
				seq: 2,
				sliceMs: 33,
				slices: [{ dtOffsetMs: 1_990, keysDown: ["w"] }],
				surfaceEpoch: "ep-1",
			}).success,
		).toBe(false);

		expect(
			MotorTimelineChunkSchema.safeParse({
				chunkId: "chk-order",
				epoch: baseEpoch,
				obsMonoMs: 100,
				planeId: "linux:host",
				seq: 3,
				sliceMs: 33,
				slices: [
					{ dtOffsetMs: 66, keysDown: ["w"] },
					{ dtOffsetMs: 33, keysDown: ["w"] },
				],
				surfaceEpoch: "ep-1",
			}).success,
		).toBe(false);

		expect(
			MotorTimelineChunkSchema.safeParse({
				chunkId: "chk-unsafe-seq",
				epoch: baseEpoch,
				obsMonoMs: 100,
				planeId: "linux:host",
				seq: Number.MAX_SAFE_INTEGER + 1,
				sliceMs: 33,
				slices: [{ dtOffsetMs: 0, keysDown: ["w"] }],
				surfaceEpoch: "ep-1",
			}).success,
		).toBe(false);

		expect(
			MotorTimelineChunkSchema.safeParse({
				chunkId: "chk-no-epoch",
				epoch: baseEpoch,
				obsMonoMs: 100,
				planeId: "linux:host",
				seq: 4,
				sliceMs: 33,
				slices: [{ dtOffsetMs: 0, keysDown: ["w"] }],
				surfaceEpoch: "",
			}).success,
		).toBe(false);
	});

	test("ReflexRuleSchema enforces partitioned reflex pointerId pool and bridges via RoutablePointerAction", () => {
		const valid = ReflexRuleSchema.parse({
			actions: [
				{
					op: "tap",
					pointerId: REFLEX_POINTER_ID_MIN,
					xNorm: 0.8,
					yNorm: 0.7,
				},
			],
			planeId: "android:waydroid",
			roi: { height: 0.1, width: 0.1, x: 0.75, y: 0.65 },
			ruleId: "reflex-1",
			surfaceEpoch: "ep-2",
			trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
		});
		expect(valid.allowFinancialOrDestructive).toBe(false);
		expect(valid.hysteresisFrames).toBe(2);

		const tapAction = valid.actions[0];
		if (tapAction?.op === "tap") {
			const pair = reflexTapToPointerActions(tapAction);
			expect(RoutablePointerActionSchema.parse(pair[0]).phase).toBe("down");
			expect(RoutablePointerActionSchema.parse(pair[1]).phase).toBe("up");
		}
		expect(
			RoutablePointerActionSchema.safeParse({
				phase: "down",
				pointerId: 150,
				xNorm: 0.5,
				yNorm: 0.5,
			}).success,
		).toBe(false);

		expect(
			ReflexRuleSchema.safeParse({
				actions: [
					{
						op: "tap",
						pointerId: CHUNK_POINTER_ID_MIN,
						xNorm: 0.5,
						yNorm: 0.5,
					},
				],
				planeId: "android:waydroid",
				roi: { height: 0.1, width: 0.1, x: 0.4, y: 0.4 },
				ruleId: "reflex-collide",
				surfaceEpoch: "ep-2",
				trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
			}).success,
		).toBe(false);
	});

	test("PlaneCapabilities resolves unbound_restricted when waydroid is detected without binding", () => {
		const unbound = PlaneCapabilitiesSchema.parse({
			hasWaydroidBinding: false,
			planeId: "linux:host",
			waydroidDetected: true,
		});
		expect(resolvePlaneBindingStatus(unbound)).toBe("unbound_restricted");

		const bound = PlaneCapabilitiesSchema.parse({
			hasWaydroidBinding: true,
			planeId: "linux:host",
			waydroidDetected: true,
		});
		expect(resolvePlaneBindingStatus(bound)).toBe("bound");

		const standalone = PlaneCapabilitiesSchema.parse({
			planeId: "linux:host",
			waydroidDetected: false,
		});
		expect(resolvePlaneBindingStatus(standalone)).toBe("standalone");
	});
});
