import { describe, expect, test } from "bun:test";
import type { DeviceActionStep, DeviceObservationResult } from "@tsukaima/contracts";
import type { DeviceDriver } from "../../../tools/device-node/src/index.ts";
import {
	ADMIN_INVOCATION,
	createPluginHarness,
	parseFirstJsonLine,
} from "./ground-and-act-test-harness.ts";
import {
	estimateHomographyRansac,
	fitNormalizedHomographyDlt,
	projectHomography,
	solveLinearSystem8x8,
	type PointCorrespondence,
} from "./homography-ransac.ts";
import { encodeRgbaToPng, type RgbaSurface } from "./som-renderer.ts";
import {
	computeSurfaceDiffRatio,
	estimateTiltedTargetCoordinate,
} from "./visual-servo-homography.ts";

const W = 640;
const H = 360;
const HUD_TOP = Math.ceil(H * 0.1);
const HUD_BOT = Math.floor(H * 0.78);
const START_1K = { x: 200, y: 880 } as const;
const TARGET_1K = { x: 620, y: 430 } as const;
const PARALLAX_1K = { dx: 6, dy: -16 } as const;

function hash2(x: number, y: number): number {
	let n = (Math.imul(x, 374_761_393) + Math.imul(y, 668_265_263)) | 0;
	n = Math.imul(n ^ (n >>> 13), 1_274_126_177);
	return ((n ^ (n >>> 16)) >>> 0) / 0xffff_ffff;
}

function setPixel(s: RgbaSurface, x: number, y: number, r: number, g: number, b: number): void {
	if (x < 0 || x >= s.width || y < 0 || y >= s.height) return;
	const i = (y * s.width + x) * 4;
	s.data[i] = Math.min(255, Math.max(0, Math.round(r)));
	s.data[i + 1] = Math.min(255, Math.max(0, Math.round(g)));
	s.data[i + 2] = Math.min(255, Math.max(0, Math.round(b)));
	s.data[i + 3] = 255;
}

function fillRect(
	s: RgbaSurface,
	x0: number,
	y0: number,
	w: number,
	h: number,
	r: number,
	g: number,
	b: number,
): void {
	for (let y = Math.floor(y0); y < Math.ceil(y0 + h); y += 1) {
		for (let x = Math.floor(x0); x < Math.ceil(x0 + w); x += 1) setPixel(s, x, y, r, g, b);
	}
}

function sampleSurfaceRgb(s: RgbaSurface, x: number, y: number): readonly [number, number, number] {
	const cx = Math.min(s.width - 1.001, Math.max(0, x));
	const cy = Math.min(s.height - 1.001, Math.max(0, y));
	const x0 = Math.floor(cx);
	const y0 = Math.floor(cy);
	const fx = cx - x0;
	const fy = cy - y0;
	const o00 = (y0 * s.width + x0) * 4;
	const o10 = o00 + 4;
	const o01 = o00 + s.width * 4;
	const o11 = o01 + 4;
	const ch = (k: number) =>
		(s.data[o00 + k]! * (1 - fx) + s.data[o10 + k]! * fx) * (1 - fy) +
		(s.data[o01 + k]! * (1 - fx) + s.data[o11 + k]! * fx) * fy;
	return [ch(0), ch(1), ch(2)];
}

function drawStaticHud(s: RgbaSurface): void {
	fillRect(s, 0, 0, W, HUD_TOP, 28, 34, 44);
	fillRect(s, 0, HUD_TOP - 2, W, 2, 110, 130, 155);
	for (let i = 0; i < 6; i += 1) {
		fillRect(s, 24 + i * 98, 8, 72, 20, 62 + i * 12, 74 + i * 8, 92 + i * 6);
	}
	fillRect(s, 0, HUD_BOT, W, H - HUD_BOT, 24, 28, 36);
	fillRect(s, 0, HUD_BOT, W, 3, 120, 135, 160);
	for (let i = 0; i < 7; i += 1) {
		const cx = 18 + i * 88;
		fillRect(s, cx, HUD_BOT + 10, 74, 62, 54 + i * 9, 60 + i * 6, 78 + i * 8);
		fillRect(s, cx + 6, HUD_BOT + 16, 62, 28, 120 + i * 15, 95 + i * 10, 80 + i * 12);
	}
}

function buildTacticalCanvas(): RgbaSurface {
	const data = new Uint8Array(W * H * 4);
	const s: RgbaSurface = { data, height: H, width: W };
	const tileW = 54;
	const tileH = 42;
	const txCenter = (TARGET_1K.x / 1_000) * W;
	const tyCenter = (TARGET_1K.y / 1_000) * H;

	for (let row = 0; row < 6; row += 1) {
		for (let col = 0; col < 12; col += 1) {
			const x0 = col * tileW;
			const y0 = HUD_TOP + row * tileH;
			const seed = hash2(col + 3, row + 7);
			const baseR = 68 + Math.round(seed * 72);
			const baseG = 72 + Math.round(hash2(col + 17, row + 5) * 60);
			const baseB = 78 + Math.round(hash2(col + 11, row + 23) * 68);
			fillRect(s, x0, y0, tileW, tileH, baseR, baseG, baseB);
			// Crisp outer lane border so Sobel gradients remain strong under tint overlays.
			fillRect(s, x0, y0, tileW, 2, 28, 30, 34);
			fillRect(s, x0, y0, 2, tileH, 28, 30, 34);
			// Non-periodic interior corner markers and obstacle blocks for unambiguous matching.
			if ((row + col) % 2 === 0) {
				const mx = x0 + 6 + Math.round(hash2(col, row + 41) * 18);
				const my = y0 + 6 + Math.round(hash2(col + 29, row) * 14);
				fillRect(
					s,
					mx,
					my,
					18,
					12,
					210 - ((col * 9) % 80),
					145 + ((row * 17) % 70),
					90 + ((col * 13) % 90),
				);
				fillRect(s, mx + 3, my + 3, 6, 6, 30, 34, 42);
			}
			if (seed > 0.62) {
				fillRect(s, x0 + 30, y0 + 18, 16, 16, 225, 220, 195);
				fillRect(s, x0 + 34, y0 + 22, 8, 8, 44, 38, 36);
			}
		}
	}

	// Distinct elevated platform block centered on TARGET_1K for local parallax verification.
	fillRect(s, txCenter - 22, tyCenter - 18, 44, 36, 48, 46, 52);
	fillRect(s, txCenter - 18, tyCenter - 14, 36, 28, 210, 196, 168);
	fillRect(s, txCenter - 10, tyCenter - 10, 20, 20, 56, 70, 94);
	fillRect(s, txCenter - 4, tyCenter - 4, 8, 8, 240, 228, 188);
	fillRect(s, txCenter - 18, tyCenter - 14, 10, 4, 245, 130, 60);
	fillRect(s, txCenter + 8, tyCenter + 10, 10, 4, 70, 190, 240);

	drawStaticHud(s);
	return s;
}

function buildSyntheticTiltedScene(): {
	readonly after: RgbaSurface;
	readonly before: RgbaSurface;
	readonly Htrue: Float64Array;
	readonly homographyTarget1k: { readonly x: number; readonly y: number };
	readonly trueTarget1k: { readonly x: number; readonly y: number };
} {
	const before = buildTacticalCanvas();
	// Exact 8-DOF perspective tilt + pan mapping of the middle world band (top edges narrow).
	const quad: PointCorrespondence[] = [
		{ x0: 0, x1: 120, y0: HUD_TOP, y1: HUD_TOP + 30 },
		{ x0: W, x1: W + 4, y0: HUD_TOP, y1: HUD_TOP + 26 },
		{ x0: 0, x1: 48, y0: HUD_BOT, y1: HUD_BOT + 15 },
		{ x0: W, x1: W + 56, y0: HUD_BOT, y1: HUD_BOT + 17 },
	];
	const Htrue = fitNormalizedHomographyDlt(quad)!;
	const Hinv = fitNormalizedHomographyDlt(
		quad.map((q) => ({ x0: q.x1, x1: q.x0, y0: q.y1, y1: q.y0 })),
	)!;

	const after: RgbaSurface = { data: new Uint8Array(W * H * 4), height: H, width: W };
	const tx0 = (TARGET_1K.x / 1_000) * W;
	const ty0 = (TARGET_1K.y / 1_000) * H;
	const projTarget = projectHomography(Htrue, tx0, ty0)!;
	const parDxPx = (PARALLAX_1K.dx / 1_000) * W;
	const parDyPx = (PARALLAX_1K.dy / 1_000) * H;

	for (let y = HUD_TOP; y < HUD_BOT; y += 1) {
		for (let x = 0; x < W; x += 1) {
			const src = projectHomography(Hinv, x, y);
			if (src === undefined || src.x < 0 || src.x >= W || src.y < HUD_TOP || src.y >= HUD_BOT) {
				setPixel(after, x, y, 22, 26, 32);
				continue;
			}
			const [r, g, b] = sampleSurfaceRgb(before, src.x, src.y);
			// Alpha-blend translucent green deployable-tile highlight overlay (+85 green tint).
			setPixel(after, x, y, r * 0.85, g * 0.85 + 85, b * 0.85);
		}
	}

	// Render elevated platform patch shifted by vertical parallax (dx: +6, dy: -16 normalized).
	for (
		let y = Math.floor(projTarget.y + parDyPx - 18);
		y <= Math.ceil(projTarget.y + parDyPx + 18);
		y += 1
	) {
		if (y < HUD_TOP || y >= HUD_BOT) continue;
		for (
			let x = Math.floor(projTarget.x + parDxPx - 22);
			x <= Math.ceil(projTarget.x + parDxPx + 22);
			x += 1
		) {
			if (x < 0 || x >= W) continue;
			const src = projectHomography(Hinv, x - parDxPx, y - parDyPx);
			if (src === undefined) continue;
			const [r, g, b] = sampleSurfaceRgb(before, src.x, src.y);
			setPixel(after, x, y, r * 0.85, g * 0.85 + 85, b * 0.85);
		}
	}

	// Keep static top and bottom HUD bands completely fixed across tilt.
	drawStaticHud(after);
	// Dragged ghost sprite centered near engagePoint (~212, 866) / (220, 820).
	fillRect(after, 122, 282, 34, 42, 250, 90, 210);
	fillRect(after, 128, 288, 22, 30, 255, 240, 120);

	const homographyTarget1k = {
		x: Math.round((projTarget.x / W) * 10_000) / 10,
		y: Math.round((projTarget.y / H) * 10_000) / 10,
	};
	return {
		Htrue,
		after,
		before,
		homographyTarget1k,
		trueTarget1k: {
			x: homographyTarget1k.x + PARALLAX_1K.dx,
			y: homographyTarget1k.y + PARALLAX_1K.dy,
		},
	};
}

function makeSolidSurface(r: number, g: number, b: number): RgbaSurface {
	const data = new Uint8Array(W * H * 4);
	for (let i = 0; i < data.byteLength; i += 4) {
		data[i] = r;
		data[i + 1] = g;
		data[i + 2] = b;
		data[i + 3] = 255;
	}
	return { data, height: H, width: W };
}

function makeServoDriver(options: {
	readonly id: string;
	readonly observe: (stepCount: number) => Promise<DeviceObservationResult>;
	readonly onStep?: (step: DeviceActionStep, steps: DeviceActionStep[]) => void;
	readonly targetId: string;
}): { readonly driver: DeviceDriver; readonly steps: DeviceActionStep[] } {
	const steps: DeviceActionStep[] = [];
	const driver: DeviceDriver = {
		id: options.id,
		async executePrimitive(_tid, step) {
			steps.push(step);
			options.onStep?.(step, steps);
		},
		async listTargets() {
			return [
				{
					activeApp: { packageName: "grid-app", title: "Tactical Grid" },
					capabilities: ["frame.capture", "touch"],
					label: "Synthetic Android",
					platform: "android",
					resolution: { height: H, width: W },
					targetId: options.targetId,
				},
			];
		},
		observe: () => options.observe(steps.length),
	};
	return { driver, steps };
}

function makeFrameObs(targetId: string, base64Data: string): DeviceObservationResult {
	return {
		activeApp: { packageName: "grid-app", title: "Tactical Grid" },
		capturedAtMs: Date.now(),
		frame: { base64Data, height: H, mimeType: "image/png", somAnnotated: false, width: W },
		resolution: { height: H, width: W },
		targetId,
		uiNodes: [],
	};
}

describe("PR 4 homography RANSAC and visual-servoed split-drag", () => {
	test("homography-ransac handles singular systems, w=0, and 40% outliers deterministically", () => {
		expect(solveLinearSystem8x8(new Float64Array(64), new Float64Array(8))).toBeUndefined();
		expect(
			projectHomography(new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 0]), 10, 20),
		).toBeUndefined();

		const quad: PointCorrespondence[] = [
			{ x0: 10, x1: 32, y0: 20, y1: 35 },
			{ x0: 280, x1: 274, y0: 20, y1: 42 },
			{ x0: 10, x1: 18, y0: 170, y1: 176 },
			{ x0: 280, x1: 298, y0: 170, y1: 182 },
		];
		const Htrue = fitNormalizedHomographyDlt(quad)!;
		const pairs: PointCorrespondence[] = [];
		for (let i = 0; i < 20; i += 1) {
			const x0 = 20 + (i % 5) * 58;
			const y0 = 25 + Math.floor(i / 5) * 42;
			const p1 = projectHomography(Htrue, x0, y0)!;
			pairs.push({ x0, x1: p1.x, y0, y1: p1.y });
		}
		for (let i = 0; i < 12; i += 1) {
			pairs.push({ x0: 15 + i * 20, x1: 300 - i * 22, y0: 30 + i * 10, y1: 10 + (i % 4) * 45 });
		}
		const a = estimateHomographyRansac(pairs, { seed: 0x5eed1234 });
		const b = estimateHomographyRansac(pairs, { seed: 0x5eed1234 });
		expect(a).toBeDefined();
		expect(a!.inlierCount).toBe(20);
		expect(a!.rmsErrorPx).toBeLessThan(0.05);
		expect(Array.from(a!.H)).toEqual(Array.from(b!.H));
	});

	test("recovers projective-tilted, green-tinted, parallax-shifted target within <= 12 1k units in sub-frame budget", () => {
		const scene = buildSyntheticTiltedScene();
		const uncorrectedError = Math.hypot(
			TARGET_1K.x - scene.trueTarget1k.x,
			TARGET_1K.y - scene.trueTarget1k.y,
		);
		expect(uncorrectedError).toBeGreaterThan(75);
		expect(computeSurfaceDiffRatio(scene.before, scene.after)).toBeGreaterThan(0.05);
		expect(computeSurfaceDiffRatio(scene.after, scene.after)).toBe(0);

		// Warm up JSC once before measuring steady-state servo latency.
		estimateTiltedTargetCoordinate({
			afterSurface: scene.after,
			beforeSurface: scene.before,
			fingerMaskPoint1k: { x: 220, y: 820 },
			targetBeforeTilt1k: TARGET_1K,
		});
		const t0 = performance.now();
		const est = estimateTiltedTargetCoordinate({
			afterSurface: scene.after,
			beforeSurface: scene.before,
			fingerMaskPoint1k: { x: 220, y: 820 },
			targetBeforeTilt1k: TARGET_1K,
		});
		const elapsedMs = performance.now() - t0;

		expect(est.ok).toBe(true);
		expect(est.inlierCount!).toBeGreaterThanOrEqual(12);
		expect(est.correctedTarget1k).toBeDefined();
		const error1k = Math.hypot(
			est.correctedTarget1k!.x - scene.trueTarget1k.x,
			est.correctedTarget1k!.y - scene.trueTarget1k.y,
		);
		expect(error1k).toBeLessThanOrEqual(12);
		expect(elapsedMs).toBeLessThan(process.env.CI ? 250 : 120);
	});

	test("device_servo_drag runs closed-loop split-drag and postDropFlick against tilted frame", async () => {
		const scene = buildSyntheticTiltedScene();
		const beforeB64 = Buffer.from(encodeRgbaToPng(scene.before)).toString("base64");
		const afterB64 = Buffer.from(encodeRgbaToPng(scene.after)).toString("base64");
		let engaged = false;
		const { driver, steps } = makeServoDriver({
			id: "fake-servo-android",
			observe: async () => makeFrameObs("android:servo-1", engaged ? afterB64 : beforeB64),
			onStep: (step, all) => {
				if (step.kind === "touch" && step.action === "move" && all.length >= 2) engaged = true;
			},
			targetId: "android:servo-1",
		});

		const harness = await createPluginHarness({ driver });
		try {
			const raw = await harness.context.tools.invoke(
				"device-control.servo_drag",
				{
					holdBeforeReleaseMs: 10,
					observeAfter: false,
					postDropFlick: { durationMs: 80, dx: 120, dy: 0, settleMs: 10 },
					start: START_1K,
					targetBeforeTilt: TARGET_1K,
					targetId: "android:servo-1",
					tiltQuiescence: {
						frameDiffThresholdRatio: 0.008,
						maxWaitMs: 300,
						minDelayMs: 0,
						pollIntervalMs: 40,
						requiredStableSamples: 2,
					},
				},
				ADMIN_INVOCATION("conv-servo-ok"),
			);
			const res = parseFirstJsonLine(raw);
			expect(res.ok).toBe(true);
			expect(res.tiltSettled).toBe(true);
			expect(res.postDropFlickApplied).toBe(true);
			const drop = res.correctedTarget1k as { readonly x: number; readonly y: number };
			expect(
				Math.hypot(drop.x - scene.trueTarget1k.x, drop.y - scene.trueTarget1k.y),
			).toBeLessThanOrEqual(12);
			expect(Math.hypot(drop.x - TARGET_1K.x, drop.y - TARGET_1K.y)).toBeGreaterThan(60);

			expect(steps).toHaveLength(5);
			expect(steps[0]).toMatchObject({
				action: "down",
				kind: "touch",
				x: START_1K.x,
				y: START_1K.y,
			});
			expect(steps[1]).toMatchObject({ action: "move", kind: "touch" });
			expect(steps[2]).toMatchObject({ action: "move", kind: "touch", x: drop.x, y: drop.y });
			expect(steps[3]).toMatchObject({ action: "up", kind: "touch", x: drop.x, y: drop.y });
			expect(steps[4]).toMatchObject({
				action: "swipe",
				durationMs: 80,
				kind: "touch",
				toX: Math.min(1_000, Math.round(drop.x + 120)),
				toY: Math.round(drop.y),
				x: drop.x,
				y: drop.y,
			});
		} finally {
			await harness.cleanup();
		}
	});

	test("fails closed and releases safely at start on tracking loss", async () => {
		const scene = buildSyntheticTiltedScene();
		const beforeB64 = Buffer.from(encodeRgbaToPng(scene.before)).toString("base64");
		const modalB64 = Buffer.from(encodeRgbaToPng(makeSolidSurface(220, 220, 228))).toString(
			"base64",
		);
		let engaged = false;
		const { driver, steps } = makeServoDriver({
			id: "fake-servo-lost",
			observe: async () => makeFrameObs("android:servo-lost", engaged ? modalB64 : beforeB64),
			onStep: (step, all) => {
				if (step.kind === "touch" && step.action === "move" && all.length === 2) engaged = true;
			},
			targetId: "android:servo-lost",
		});

		const harness = await createPluginHarness({ driver });
		try {
			const raw = await harness.context.tools.invoke(
				"device-control.servo_drag",
				{
					observeAfter: false,
					start: START_1K,
					targetBeforeTilt: TARGET_1K,
					targetId: "android:servo-lost",
					tiltQuiescence: {
						frameDiffThresholdRatio: 0.008,
						maxWaitMs: 200,
						minDelayMs: 0,
						pollIntervalMs: 40,
						requiredStableSamples: 1,
					},
				},
				ADMIN_INVOCATION("conv-servo-lost"),
			);
			const res = parseFirstJsonLine(raw);
			expect(res.ok).toBe(false);
			expect(res.error).toBe("visual_servo_lost_track");
			expect(res.releasedSafelyAtStart).toBe(true);
			expect(steps.slice(-2)).toEqual([
				{ action: "move", kind: "touch", x: START_1K.x, y: START_1K.y },
				{ action: "up", kind: "touch", x: START_1K.x, y: START_1K.y },
			]);
			expect(
				steps.some((s) => s.kind === "touch" && s.action === "up" && s.x === TARGET_1K.x),
			).toBe(false);
		} finally {
			await harness.cleanup();
		}
	});

	test("dead-man's-switch releases touch at start when mid-hold error occurs", async () => {
		const scene = buildSyntheticTiltedScene();
		const beforeB64 = Buffer.from(encodeRgbaToPng(scene.before)).toString("base64");
		let observeCalls = 0;
		const { driver, steps } = makeServoDriver({
			id: "fake-servo-crash",
			observe: async () => {
				observeCalls += 1;
				if (observeCalls >= 2) throw new Error("mid_hold_capture_boom");
				return makeFrameObs("android:servo-crash", beforeB64);
			},
			targetId: "android:servo-crash",
		});

		const harness = await createPluginHarness({ driver });
		try {
			const raw = await harness.context.tools.invoke(
				"device-control.servo_drag",
				{
					observeAfter: false,
					start: START_1K,
					targetBeforeTilt: TARGET_1K,
					targetId: "android:servo-crash",
					tiltQuiescence: {
						frameDiffThresholdRatio: 0.008,
						maxWaitMs: 200,
						minDelayMs: 0,
						pollIntervalMs: 40,
						requiredStableSamples: 1,
					},
				},
				ADMIN_INVOCATION("conv-servo-crash"),
			);
			const res = parseFirstJsonLine(raw);
			expect(res.ok).toBe(false);
			expect(res.releasedSafelyAtStart).toBe(true);
			expect(steps.at(-1)).toMatchObject({
				action: "up",
				kind: "touch",
				x: START_1K.x,
				y: START_1K.y,
			});
		} finally {
			await harness.cleanup();
		}
	});
});
