import { describe, expect, test } from "bun:test";
import type { DeviceActionStep } from "@tsukaima/contracts";
import {
	ACTION_TRAIL_TTL_MS,
	ActionTrailStore,
	decodePngToRgba,
	DeviceGatewayService,
	drawSomOverlayInPlace,
	encodeRgbaToJpeg,
	encodeRgbaToPng,
	extractActionTrail,
	parseDeviceControlConfig,
	renderSomAndScaleFrame,
	type RgbaSurface,
} from "./index.ts";

function makeNoisyGradient(width: number, height: number, amplitude: number): RgbaSurface {
	const data = new Uint8Array(width * height * 4);
	let seed = 1_234_567;
	const nextRandom = (): number => {
		seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
		return (seed >>> 24) & 0xff;
	};
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const index = (y * width + x) * 4;
			const noise = (nextRandom() / 255) * amplitude - amplitude / 2;
			data[index] = Math.max(0, Math.min(255, (x * 255) / width + noise));
			data[index + 1] = Math.max(0, Math.min(255, (y * 255) / height + noise));
			data[index + 2] = Math.max(0, Math.min(255, ((x + y) * 128) / (width + height) + noise));
			data[index + 3] = 255;
		}
	}
	return { data, height, width };
}

function makeSolidSurface(
	width: number,
	height: number,
	rgb: readonly [number, number, number] = [20, 24, 34],
): RgbaSurface {
	const data = new Uint8Array(width * height * 4);
	for (let index = 0; index < data.byteLength; index += 4) {
		data[index] = rgb[0];
		data[index + 1] = rgb[1];
		data[index + 2] = rgb[2];
		data[index + 3] = 255;
	}
	return { data, height, width };
}

function pixelAt(surface: RgbaSurface, x: number, y: number): readonly number[] {
	const index = (y * surface.width + x) * 4;
	return [surface.data[index] ?? 0, surface.data[index + 1] ?? 0, surface.data[index + 2] ?? 0];
}

function findJpegSegment(
	bytes: Uint8Array,
	targetMarker: number,
): { readonly dataOffset: number; readonly marker: number } | undefined {
	let offset = 2;
	while (offset + 3 < bytes.byteLength) {
		if (bytes[offset] !== 0xff) {
			offset += 1;
			continue;
		}
		const marker = bytes[offset + 1] ?? 0;
		if (marker === 0xff) {
			offset += 1;
			continue;
		}
		if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
			offset += 2;
			continue;
		}
		const length = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
		if (marker === targetMarker) return { dataOffset: offset + 4, marker };
		if (marker === 0xda) break;
		offset += 2 + length;
	}
	return undefined;
}

function jpegDimensions(
	bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
	const sof = findJpegSegment(bytes, 0xc0);
	if (sof === undefined) return undefined;
	return {
		height: ((bytes[sof.dataOffset + 1] ?? 0) << 8) | (bytes[sof.dataOffset + 2] ?? 0),
		width: ((bytes[sof.dataOffset + 3] ?? 0) << 8) | (bytes[sof.dataOffset + 4] ?? 0),
	};
}

describe("baseline JPEG encoder", () => {
	test("produces a valid JFIF/SOF0 4:2:0 JPEG with DQT, DHT, SOS, and EOI", () => {
		const surface = makeNoisyGradient(64, 48, 120);
		const jpeg = encodeRgbaToJpeg(surface, 84);

		expect(jpeg[0]).toBe(0xff);
		expect(jpeg[1]).toBe(0xd8);
		expect(jpeg[jpeg.byteLength - 2]).toBe(0xff);
		expect(jpeg[jpeg.byteLength - 1]).toBe(0xd9);

		expect(jpeg[2]).toBe(0xff);
		expect(jpeg[3]).toBe(0xe0);
		expect(new TextDecoder().decode(jpeg.subarray(6, 11))).toBe("JFIF\0");
		expect(findJpegSegment(jpeg, 0xdb)).toBeDefined();
		expect(findJpegSegment(jpeg, 0xc4)).toBeDefined();
		expect(findJpegSegment(jpeg, 0xc0)).toBeDefined();
		expect(findJpegSegment(jpeg, 0xda)).toBeDefined();

		const sof = findJpegSegment(jpeg, 0xc0);
		expect(sof).toBeDefined();
		if (sof === undefined) return;
		expect(jpeg[sof.dataOffset]).toBe(8);
		expect(jpegDimensions(jpeg)).toEqual({ height: 48, width: 64 });
		expect(jpeg[sof.dataOffset + 5]).toBe(3);
		expect(jpeg[sof.dataOffset + 6]).toBe(1);
		expect(jpeg[sof.dataOffset + 7]).toBe(0x22);
	});

	test("handles odd non-MCU dimensions and rejects invalid input", () => {
		const surface = makeNoisyGradient(17, 13, 80);
		const jpeg = encodeRgbaToJpeg(surface, 84);
		expect(jpegDimensions(jpeg)).toEqual({ height: 13, width: 17 });
		expect(jpeg[jpeg.byteLength - 2]).toBe(0xff);
		expect(jpeg[jpeg.byteLength - 1]).toBe(0xd9);

		expect(() => encodeRgbaToJpeg({ data: new Uint8Array(0), height: 4, width: 0 })).toThrow();
		expect(() => encodeRgbaToJpeg({ data: new Uint8Array(8), height: 4, width: 4 })).toThrow();
	});

	test("achieves significant size savings over PNG on noisy/gradient RGBA", () => {
		const surface = makeNoisyGradient(320, 240, 120);
		const png = encodeRgbaToPng(surface);
		const jpeg84 = encodeRgbaToJpeg(surface, 84);
		const jpeg50 = encodeRgbaToJpeg(surface, 50);

		expect(png.byteLength).toBeGreaterThan(200_000);
		expect(jpeg84.byteLength).toBeLessThan(png.byteLength / 4);
		expect(jpeg50.byteLength).toBeLessThan(jpeg84.byteLength);
		expect(jpegDimensions(jpeg84)).toEqual({ height: 240, width: 320 });
	});
});

describe("SoM overlay ROI coordinates, blind grid, and action trails", () => {
	test("draws minor/major grid lines and interior coordinate badges for blind surfaces", () => {
		const raw = encodeRgbaToPng(makeSolidSurface(400, 300));
		const blind = renderSomAndScaleFrame(
			{ bytes: raw, mimeType: "image/png", somGrid: true },
			{ height: 300, width: 400 },
		);
		const blindSurface = decodePngToRgba(blind.bytes);
		expect(blindSurface).toBeDefined();
		if (blindSurface === undefined) return;

		// Major dashed grid at x = 200 (round(0.2 * 399)) and minor dashed grid at x = 100.
		expect(pixelAt(blindSurface, 80, 16)).not.toEqual([20, 24, 34]);
		expect(pixelAt(blindSurface, 40, 16)).not.toEqual([20, 24, 34]);
		expect(pixelAt(blindSurface, 48, 16)).toEqual([20, 24, 34]);
		// Interior (400,200) badge pill sits at pixel (160,120) + (3,3) padding.
		expect(pixelAt(blindSurface, 164, 124)).not.toEqual([20, 24, 34]);

		const withUiNodes = renderSomAndScaleFrame(
			{
				bytes: raw,
				mimeType: "image/png",
				somGrid: true,
				uiNodes: [
					{
						bounds: { height: 50, width: 50, x: 0, y: 0 },
						interactive: true,
						ref: "#1",
						role: "button",
					},
				],
			},
			{ height: 300, width: 400 },
		);
		const uiSurface = decodePngToRgba(withUiNodes.bytes);
		expect(uiSurface).toBeDefined();
		if (uiSurface === undefined) return;
		// Non-blind surfaces keep the compact major-only grid and omit interior badges.
		expect(pixelAt(uiSurface, 40, 16)).toEqual([20, 24, 34]);
		expect(pixelAt(uiSurface, 164, 124)).toEqual([20, 24, 34]);
	});

	test("maps ROI-cropped grid lines to global [0..1000] coordinates", () => {
		const raw = encodeRgbaToPng(makeSolidSurface(400, 300));
		const roi = { height: 400, width: 400, x: 200, y: 200 };
		const rendered = renderSomAndScaleFrame(
			{ bytes: raw, cropToRoi: true, mimeType: "image/png", roi, somGrid: true },
			{ height: 300, width: 400 },
		);
		expect(rendered.width).toBe(160);
		expect(rendered.height).toBe(120);
		const surface = decodePngToRgba(rendered.bytes);
		expect(surface).toBeDefined();
		if (surface === undefined) return;

		// Global 450 maps to (450 - 200) / 400 * 159 = 99; full-frame mapping would be 72.
		expect(pixelAt(surface, 99, 16)).not.toEqual([20, 24, 34]);
		expect(pixelAt(surface, 72, 16)).toEqual([20, 24, 34]);

		const alreadyCropped = renderSomAndScaleFrame(
			{
				bytes: encodeRgbaToPng(makeSolidSurface(160, 120)),
				mimeType: "image/png",
				roi,
				somGrid: true,
			},
			{ height: 120, width: 160 },
		);
		expect(alreadyCropped.width).toBe(160);
		expect(alreadyCropped.height).toBe(120);
		const croppedSurface = decodePngToRgba(alreadyCropped.bytes);
		expect(croppedSurface).toBeDefined();
		if (croppedSurface === undefined) return;
		expect(pixelAt(croppedSurface, 99, 16)).not.toEqual([20, 24, 34]);
		expect(pixelAt(croppedSurface, 72, 16)).toEqual([20, 24, 34]);
	});

	test("renders click and multi-point action trails through the ROI mapping", () => {
		const raw = encodeRgbaToPng(makeSolidSurface(400, 300));
		const roi = { height: 500, width: 600, x: 200, y: 250 };
		const click = renderSomAndScaleFrame(
			{
				bytes: raw,
				cropToRoi: true,
				lastActionTrail: { kind: "click", points: [{ x: 300, y: 300 }] },
				mimeType: "image/png",
				roi,
				somGrid: false,
			},
			{ height: 300, width: 400 },
		);
		expect(click.width).toBe(240);
		expect(click.height).toBe(150);
		const clickSurface = decodePngToRgba(click.bytes);
		expect(clickSurface).toBeDefined();
		if (clickSurface === undefined) return;
		// Global (300,300) inside ROI 200..800 x 250..750 lands at (40,15).
		const orange = pixelAt(clickSurface, 45, 15);
		expect(orange[0]).toBeGreaterThan(200);
		expect(orange[1]).toBeGreaterThan(100);
		expect(orange[2]).toBeLessThan(60);
		// A full-frame mapping would place the marker around (72,45).
		expect(pixelAt(clickSurface, 77, 45)).toEqual([20, 24, 34]);

		const drag = renderSomAndScaleFrame(
			{
				bytes: raw,
				lastActionTrail: {
					kind: "drag",
					points: [
						{ x: 200, y: 500 },
						{ x: 800, y: 500 },
					],
				},
				mimeType: "image/png",
				somGrid: false,
			},
			{ height: 300, width: 400 },
		);
		const dragSurface = decodePngToRgba(drag.bytes);
		expect(dragSurface).toBeDefined();
		if (dragSurface === undefined) return;
		const start = pixelAt(dragSurface, 80, 150);
		expect(start[1]).toBeGreaterThan(180);
		expect(start[0]).toBeLessThan(80);
		const midpoint = pixelAt(dragSurface, 200, 150);
		expect(midpoint[0]).toBeGreaterThan(200);
		expect(midpoint[1]).toBeGreaterThan(100);
		expect(pixelAt(dragSurface, 200, 100)).toEqual([20, 24, 34]);
		const ring = pixelAt(dragSurface, 309, 150);
		expect(ring[0]).toBeGreaterThan(200);
		expect(ring[1]).toBeLessThan(60);
		expect(ring[2]).toBeGreaterThan(150);
	});

	test("supports direct drawSomOverlayInPlace options and JPEG output", () => {
		const surface = makeSolidSurface(200, 150);
		drawSomOverlayInPlace(surface, undefined, {
			lastActionTrail: { kind: "click", points: [{ x: 400, y: 400 }] },
			roi: { height: 400, width: 400, x: 200, y: 200 },
		});
		const marker = pixelAt(surface, 105, 75);
		expect(marker[0]).toBeGreaterThan(200);
		expect(marker[1]).toBeGreaterThan(100);
		expect(marker[2]).toBeLessThan(60);

		const raw = encodeRgbaToPng(makeSolidSurface(240, 160));
		const rendered = renderSomAndScaleFrame(
			{
				bytes: raw,
				jpegQuality: 80,
				mimeType: "image/png",
				outputMimeType: "image/jpeg",
				somGrid: true,
			},
			{ height: 160, width: 240 },
		);
		expect(rendered.mimeType).toBe("image/jpeg");
		expect(rendered.bytes[0]).toBe(0xff);
		expect(rendered.bytes[1]).toBe(0xd8);
		expect(rendered.bytes[rendered.bytes.byteLength - 2]).toBe(0xff);
		expect(rendered.bytes[rendered.bytes.byteLength - 1]).toBe(0xd9);
		expect(jpegDimensions(rendered.bytes)).toEqual({ height: 160, width: 240 });
	});
});

describe("action trail extraction, TTL, and gateway recording", () => {
	test("extracts clicks, drags/swipes, and paths from the last pointer/touch step", () => {
		expect(extractActionTrail([{ action: "tap", kind: "touch", x: 120, y: 340 }])).toEqual({
			kind: "click",
			points: [{ x: 120, y: 340 }],
		});
		expect(
			extractActionTrail([{ action: "drag", kind: "pointer", toX: 800, toY: 500, x: 200, y: 300 }]),
		).toEqual({
			kind: "drag",
			points: [
				{ x: 200, y: 300 },
				{ x: 800, y: 500 },
			],
		});
		expect(
			extractActionTrail([
				{
					action: "path",
					kind: "touch",
					waypoints: [
						{ x: 100, y: 200 },
						{ x: 300, y: 400 },
						{ x: 500, y: 600 },
					],
				},
			]),
		).toEqual({
			kind: "path",
			points: [
				{ x: 100, y: 200 },
				{ x: 300, y: 400 },
				{ x: 500, y: 600 },
			],
		});
		expect(
			extractActionTrail([
				{ action: "tap", kind: "touch", x: 10, y: 20 },
				{ action: "swipe", kind: "touch", toX: 90, toY: 80, x: 30, y: 40 },
				{ action: "type_text", kind: "keyboard", text: "ok" },
			]),
		).toEqual({
			kind: "swipe",
			points: [
				{ x: 30, y: 40 },
				{ x: 90, y: 80 },
			],
		});
		expect(extractActionTrail([{ action: "type_text", kind: "keyboard", text: "x" }])).toBe(
			undefined,
		);
		expect(extractActionTrail([{ action: "tap", kind: "touch" }])).toBeUndefined();
	});

	test("expires recorded trails after the 15s TTL and exposes gateway helpers", () => {
		expect(ACTION_TRAIL_TTL_MS).toBe(15_000);
		const store = new ActionTrailStore(ACTION_TRAIL_TTL_MS);
		const steps: DeviceActionStep[] = [{ action: "tap", kind: "touch", x: 120, y: 340 }];
		expect(store.record("android:test", steps, 1_000)).toEqual({
			kind: "click",
			points: [{ x: 120, y: 340 }],
		});
		expect(store.peek("android:test", 16_000)).toEqual({
			kind: "click",
			points: [{ x: 120, y: 340 }],
		});
		expect(store.peek("android:test", 16_001)).toBeUndefined();

		const gateway = new DeviceGatewayService(
			{
				debug() {},
				error() {},
				info() {},
				trace() {},
				warn() {},
			},
			parseDeviceControlConfig({}),
			undefined,
		);
		expect(gateway.consumeOrPeekActionTrail("android:test")).toBeUndefined();
		const trail = gateway.recordActionTrail("android:test", [
			{ action: "tap", kind: "touch", x: 10, y: 20 },
		]);
		expect(trail).toEqual({ kind: "click", points: [{ x: 10, y: 20 }] });
		expect(gateway.consumeOrPeekActionTrail("android:test")).toEqual(trail);
	});
});
