import { describe, expect, test } from "bun:test";
import type { DeviceActionStep, DeviceObservationResult } from "@tsukaima/contracts";
import type { DeviceDriver } from "../../../tools/device-node/src/index.ts";
import {
	ADMIN_INVOCATION,
	createPluginHarness,
	parseFirstJsonLine,
} from "./ground-and-act-test-harness.ts";
import { encodeRgbaToJpeg } from "./jpeg-encoder.ts";
import { encodeRgbaToPng, type RgbaSurface } from "./som-renderer.ts";

const W = 640;
const H = 360;
const START_1K = { x: 180, y: 860 } as const;
const TARGET_1K = { x: 600, y: 440 } as const;
const SHIFT_PX = { dx: 18, dy: -12 } as const;

function hash2(x: number, y: number): number {
	let n = (Math.imul(x, 374_761_393) + Math.imul(y, 668_265_263)) | 0;
	n = Math.imul(n ^ (n >>> 13), 1_274_126_177);
	return ((n ^ (n >>> 16)) >>> 0) / 0xffff_ffff;
}

function fillRect(
	surface: RgbaSurface,
	x0: number,
	y0: number,
	w: number,
	h: number,
	r: number,
	g: number,
	b: number,
): void {
	for (let y = Math.max(0, Math.floor(y0)); y < Math.min(H, Math.ceil(y0 + h)); y += 1) {
		for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, Math.ceil(x0 + w)); x += 1) {
			const i = (y * W + x) * 4;
			surface.data[i] = r;
			surface.data[i + 1] = g;
			surface.data[i + 2] = b;
			surface.data[i + 3] = 255;
		}
	}
}

function buildTexturedSurface(shiftX = 0, shiftY = 0): RgbaSurface {
	const surface: RgbaSurface = { data: new Uint8Array(W * H * 4), height: H, width: W };
	fillRect(surface, 0, 0, W, H, 26, 30, 38);
	const tileW = 54;
	const tileH = 42;
	const top = Math.ceil(H * 0.1);
	for (let row = 0; row < 6; row += 1) {
		for (let col = 0; col < 12; col += 1) {
			const seed = hash2(col + 5, row + 11);
			const x0 = col * tileW + shiftX;
			const y0 = top + row * tileH + shiftY;
			fillRect(
				surface,
				x0,
				y0,
				tileW,
				tileH,
				64 + Math.round(seed * 70),
				70 + Math.round(hash2(col + 19, row + 3) * 60),
				80 + Math.round(hash2(col + 7, row + 23) * 66),
			);
			fillRect(surface, x0, y0, tileW, 2, 24, 26, 30);
			fillRect(surface, x0, y0, 2, tileH, 24, 26, 30);
			if ((row + col) % 2 === 0) {
				const mx = x0 + 8 + Math.round(hash2(col, row + 31) * 18);
				const my = y0 + 8 + Math.round(hash2(col + 17, row) * 12);
				fillRect(surface, mx, my, 16, 12, 200, 145 + ((row * 17) % 70), 95 + ((col * 13) % 85));
				fillRect(surface, mx + 3, my + 3, 6, 6, 30, 34, 42);
			}
		}
	}
	const tx = (TARGET_1K.x / 1_000) * W + shiftX;
	const ty = (TARGET_1K.y / 1_000) * H + shiftY;
	fillRect(surface, tx - 20, ty - 16, 40, 32, 215, 200, 170);
	fillRect(surface, tx - 10, ty - 10, 20, 20, 52, 74, 102);
	fillRect(surface, tx - 4, ty - 4, 8, 8, 245, 232, 190);
	return surface;
}

function makeLinuxStyleDriver(options: {
	readonly id: string;
	readonly observeFrame: (args: {
		readonly fastCapture: boolean | undefined;
		readonly stepCount: number;
	}) => DeviceObservationResult["frame"];
	readonly targetId: string;
}): {
	readonly driver: DeviceDriver;
	readonly observeCalls: {
		readonly fastCapture: boolean | undefined;
		readonly stepCount: number;
	}[];
	readonly steps: DeviceActionStep[];
} {
	const observeCalls: { readonly fastCapture: boolean | undefined; readonly stepCount: number }[] =
		[];
	const steps: DeviceActionStep[] = [];
	const driver: DeviceDriver = {
		id: options.id,
		async executePrimitive(_tid, step) {
			steps.push(step);
		},
		async listTargets() {
			return [
				{
					activeApp: { packageName: "canvas-app", title: "Synthetic Canvas" },
					capabilities: ["frame.capture", "pointer"],
					label: "Synthetic Linux",
					platform: "linux",
					resolution: { height: H, width: W },
					targetId: options.targetId,
				},
			];
		},
		async observe(req) {
			const call = { fastCapture: req.fastCapture, stepCount: steps.length };
			observeCalls.push(call);
			const frame = options.observeFrame(call);
			return {
				activeApp: { packageName: "canvas-app", title: "Synthetic Canvas" },
				capturedAtMs: Date.now(),
				...(frame === undefined ? {} : { frame }),
				resolution: { height: H, width: W },
				targetId: options.targetId,
				uiNodes: [],
			};
		},
	};
	return { driver, observeCalls, steps };
}

describe("device_servo_drag capture format contract", () => {
	test("requests lossless PNG for pre-tilt and quiescence and succeeds when fastCapture returns JPEG", async () => {
		const before = buildTexturedSurface(0, 0);
		const after = buildTexturedSurface(SHIFT_PX.dx, SHIFT_PX.dy);
		const beforePng = Buffer.from(encodeRgbaToPng(before)).toString("base64");
		const afterPng = Buffer.from(encodeRgbaToPng(after)).toString("base64");
		const afterJpeg = Buffer.from(encodeRgbaToJpeg(after)).toString("base64");

		const { driver, observeCalls, steps } = makeLinuxStyleDriver({
			id: "fake-linux-servo",
			observeFrame: ({ fastCapture, stepCount }) => {
				if (fastCapture === true) {
					return {
						base64Data: afterJpeg,
						height: H,
						mimeType: "image/jpeg",
						somAnnotated: false,
						width: W,
					};
				}
				return {
					base64Data: stepCount >= 2 ? afterPng : beforePng,
					height: H,
					mimeType: "image/png",
					somAnnotated: false,
					width: W,
				};
			},
			targetId: "linux:servo-1",
		});

		const harness = await createPluginHarness({ driver });
		try {
			const outcome = await harness.context.tools.invoke(
				"device-control.servo_drag",
				{
					holdBeforeReleaseMs: 0,
					observeAfter: true,
					start: START_1K,
					targetBeforeTilt: TARGET_1K,
					targetId: "linux:servo-1",
					tiltQuiescence: {
						frameDiffThresholdRatio: 0.008,
						maxWaitMs: 300,
						minDelayMs: 0,
						pollIntervalMs: 40,
						requiredStableSamples: 1,
					},
				},
				ADMIN_INVOCATION("conv-servo-linux"),
			);
			const res = parseFirstJsonLine(outcome);
			expect(res.ok).toBe(true);
			expect(res.tiltSettled).toBe(true);
			expect(outcome.ok).toBe(true);
			if (outcome.ok) {
				expect(outcome.result.images?.length ?? 0).toBeGreaterThanOrEqual(1);
			}
			// Pre-tilt (stepCount 0) and tilt-quiescence (stepCount 2) must request fastCapture: false.
			const preTiltAndQuiescence = observeCalls.filter((c) => c.stepCount < 4);
			expect(preTiltAndQuiescence.length).toBeGreaterThanOrEqual(2);
			expect(preTiltAndQuiescence.every((c) => c.fastCapture === false)).toBe(true);
			// Final observeAfter call uses fastCapture: true.
			expect(observeCalls.at(-1)).toMatchObject({ fastCapture: true, stepCount: 4 });
			expect(steps).toHaveLength(4);
		} finally {
			await harness.cleanup();
		}
	});

	test("fails cleanly with unsupported_or_missing_pre_tilt_png on non-PNG or missing pre-tilt frame", async () => {
		const surface = buildTexturedSurface(0, 0);
		const jpegB64 = Buffer.from(encodeRgbaToJpeg(surface)).toString("base64");

		const nonPng = makeLinuxStyleDriver({
			id: "fake-linux-jpeg-only",
			observeFrame: () => ({
				base64Data: jpegB64,
				height: H,
				mimeType: "image/jpeg",
				somAnnotated: false,
				width: W,
			}),
			targetId: "linux:jpeg-only",
		});
		const missingFrame = makeLinuxStyleDriver({
			id: "fake-linux-no-frame",
			observeFrame: () => undefined,
			targetId: "linux:no-frame",
		});

		const harnessJpeg = await createPluginHarness({ driver: nonPng.driver });
		try {
			const res = parseFirstJsonLine(
				await harnessJpeg.context.tools.invoke(
					"device-control.servo_drag",
					{
						observeAfter: false,
						start: START_1K,
						targetBeforeTilt: TARGET_1K,
						targetId: "linux:jpeg-only",
					},
					ADMIN_INVOCATION("conv-servo-jpeg"),
				),
			);
			expect(res).toMatchObject({
				error: "unsupported_or_missing_pre_tilt_png",
				ok: false,
			});
			expect(nonPng.observeCalls[0]?.fastCapture).toBe(false);
			expect(nonPng.steps).toHaveLength(0);
		} finally {
			await harnessJpeg.cleanup();
		}

		const harnessMissing = await createPluginHarness({ driver: missingFrame.driver });
		try {
			const res = parseFirstJsonLine(
				await harnessMissing.context.tools.invoke(
					"device-control.servo_drag",
					{
						observeAfter: false,
						start: START_1K,
						targetBeforeTilt: TARGET_1K,
						targetId: "linux:no-frame",
					},
					ADMIN_INVOCATION("conv-servo-missing"),
				),
			);
			expect(res).toMatchObject({
				error: "unsupported_or_missing_pre_tilt_png",
				ok: false,
			});
			expect(missingFrame.observeCalls[0]?.fastCapture).toBe(false);
			expect(missingFrame.steps).toHaveLength(0);
		} finally {
			await harnessMissing.cleanup();
		}
	});
});
