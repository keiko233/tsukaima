import { describe, expect, test } from "bun:test";
import {
	CHUNK_POINTER_ID_MIN,
	CoordLedgerEpochSchema,
	MotorTimelineChunkSchema,
	REFLEX_POINTER_ID_MIN,
	ReflexRuleSchema,
	SurfaceControlModeSchema,
	SurfaceModeTransitionRequestSchema,
	isExecHardGatedMode,
} from "./index.ts";

describe("Computer Use 3.0 contracts", () => {
	test("SurfaceControlMode hard-gates device_exec only in realtime_canvas", () => {
		expect(SurfaceControlModeSchema.parse("realtime_canvas")).toBe("realtime_canvas");
		expect(isExecHardGatedMode("realtime_canvas")).toBe(true);
		expect(isExecHardGatedMode("cli_batch")).toBe(false);
		expect(isExecHardGatedMode("gui_transactional")).toBe(false);
		expect(isExecHardGatedMode("hybrid_exec_then_gui_reload")).toBe(false);

		const req = SurfaceModeTransitionRequestSchema.parse({
			fromMode: "realtime_canvas",
			reason: "pause menu opened",
			toMode: "gui_transactional",
		});
		expect(req.heldInputCount).toBe(0);
	});

	test("MotorTimelineChunkSchema accepts 8-key chords, mouseRel, and multi-touch pointers within 2000ms", () => {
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
		});
		expect(chunk.slices).toHaveLength(2);
		expect(chunk.socdPolicy).toBe("last_input_wins");
		expect(chunk.mergeMode).toBe("cut_at_seq");
	});

	test("MotorTimelineChunkSchema rejects duration > 2000ms or non-monotonic slices", () => {
		const tooLong = MotorTimelineChunkSchema.safeParse({
			chunkId: "chk-long",
			epoch: {
				contentRect: [0, 0, 1280, 720],
				logicalHeight: 720,
				logicalWidth: 1280,
				videoHeight: 720,
				videoWidth: 1280,
			},
			obsMonoMs: 100,
			seq: 2,
			sliceMs: 33,
			slices: [{ dtOffsetMs: 1_990, keysDown: ["w"] }],
		});
		expect(tooLong.success).toBe(false);

		const nonMono = MotorTimelineChunkSchema.safeParse({
			chunkId: "chk-order",
			epoch: {
				contentRect: [0, 0, 1280, 720],
				logicalHeight: 720,
				logicalWidth: 1280,
				videoHeight: 720,
				videoWidth: 1280,
			},
			obsMonoMs: 100,
			seq: 3,
			sliceMs: 33,
			slices: [
				{ dtOffsetMs: 66, keysDown: ["w"] },
				{ dtOffsetMs: 33, keysDown: ["w"] },
			],
		});
		expect(nonMono.success).toBe(false);
	});

	test("ReflexRuleSchema enforces partitioned reflex pointerId pool and allowFinancialOrDestructive=false", () => {
		const valid = ReflexRuleSchema.parse({
			actions: [
				{
					op: "tap",
					pointerId: REFLEX_POINTER_ID_MIN,
					xNorm: 0.8,
					yNorm: 0.7,
				},
			],
			roi: { height: 0.1, width: 0.1, x: 0.75, y: 0.65 },
			ruleId: "sp-ready",
			trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
		});
		expect(valid.allowFinancialOrDestructive).toBe(false);
		expect(valid.hysteresisFrames).toBe(2);

		const collidedPointer = ReflexRuleSchema.safeParse({
			actions: [
				{
					op: "tap",
					pointerId: CHUNK_POINTER_ID_MIN,
					xNorm: 0.5,
					yNorm: 0.5,
				},
			],
			roi: { height: 0.1, width: 0.1, x: 0.5, y: 0.5 },
			ruleId: "bad-ptr",
			trigger: { comparator: "gte", metric: "luma_mean", threshold: 200 },
		});
		expect(collidedPointer.success).toBe(false);
	});

	test("CoordLedgerEpochSchema validates contentRect stays within physicalCaptureSize", () => {
		const ok = CoordLedgerEpochSchema.safeParse({
			contentRect: { height: 2200, width: 960, x: 60, y: 96 },
			deviceScaleFactor: 1.5,
			displayEpoch: 1,
			logicalViewportSize: { height: 1600, width: 720 },
			physicalCaptureSize: { height: 2400, width: 1080 },
			rotation: 90,
		});
		expect(ok.success).toBe(true);

		const oob = CoordLedgerEpochSchema.safeParse({
			contentRect: { height: 2400, width: 1080, x: 60, y: 0 },
			displayEpoch: 2,
			logicalViewportSize: { height: 2400, width: 1080 },
			physicalCaptureSize: { height: 2400, width: 1080 },
		});
		expect(oob.success).toBe(false);
	});
});
