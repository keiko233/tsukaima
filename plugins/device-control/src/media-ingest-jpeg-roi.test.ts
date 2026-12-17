import { describe, expect, test } from "bun:test";
import type { DeviceObservationResult } from "@tsukaima/contracts";
import { createPluginContext, type PluginMediaRecord } from "@tsukaima/sdk";
import {
	decodePngToRgba,
	deviceControlManifest,
	encodeRgbaToPng,
	ingestObservationResult,
	type RgbaSurface,
} from "./index.ts";

const COORDINATE_NOTE =
	"Coordinates: normalized [0, 1000] x [0, 1000] matching the SoM grid numbers on the image (never use raw image pixel dimensions as coordinates; pass roi to device_observe to zoom into small targets).";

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

function makeObservation(surface: RgbaSurface): DeviceObservationResult {
	return {
		capturedAtMs: 1_700_000_000_000,
		frame: {
			base64Data: Buffer.from(encodeRgbaToPng(surface)).toString("base64"),
			height: surface.height,
			mimeType: "image/png",
			somAnnotated: false,
			width: surface.width,
		},
		resolution: { height: surface.height, width: surface.width },
		targetId: "android:test",
	};
}

function pixelAt(surface: RgbaSurface, x: number, y: number): readonly number[] {
	const index = (y * surface.width + x) * 4;
	return [surface.data[index] ?? 0, surface.data[index + 1] ?? 0, surface.data[index + 2] ?? 0];
}

function jpegDimensions(
	bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
	for (let offset = 2; offset + 8 < bytes.byteLength; offset += 1) {
		if (bytes[offset] !== 0xff || bytes[offset + 1] !== 0xc0) continue;
		return {
			height: ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0),
			width: ((bytes[offset + 7] ?? 0) << 8) | (bytes[offset + 8] ?? 0),
		};
	}
	return undefined;
}

function createIngestHarness() {
	const mediaRecords: PluginMediaRecord[] = [];
	const stored: { readonly bytes: Uint8Array; readonly height: number; readonly width: number }[] =
		[];
	const context = createPluginContext({
		logger: {
			debug() {},
			error() {},
			info() {},
			trace() {},
			warn() {},
		},
		manifest: deviceControlManifest,
		media: {
			async findById(id) {
				return mediaRecords.find((record) => record.id === id);
			},
			async findBySha(sha) {
				return mediaRecords.find((record) => record.sha256 === sha);
			},
			async readBytes() {
				return new Uint8Array();
			},
			async store(input) {
				const resolvedHeight = input.height ?? 1;
				const resolvedWidth = input.width ?? 1;
				const record: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: null,
					expiresAt: null,
					height: resolvedHeight,
					id: `media-${mediaRecords.length + 1}`,
					kind: input.kind,
					...(input.metadata === undefined ? {} : { metadata: input.metadata }),
					mimeType: input.mimeType ?? "image/png",
					sha256: "deadbeef",
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "generated",
					width: resolvedWidth,
				};
				mediaRecords.push(record);
				stored.push({ bytes: input.bytes, height: resolvedHeight, width: resolvedWidth });
				return record;
			},
		},
		pluginId: "device-control",
	});
	return { context, mediaRecords, stored };
}

describe("inline JPEG, ROI zoom, and trail ingest", () => {
	test("encodes oversized 1280x720 inline frames as JPEG without downscaling to 800x450", async () => {
		const harness = createIngestHarness();
		const surface = makeNoisyGradient(1_280, 720, 16);
		const observation = makeObservation(surface);
		const result = await ingestObservationResult(harness.context, observation, true, "conv-large", {
			somGrid: false,
			targetResolution: { height: 720, width: 1_280 },
		});

		// MediaStore keeps the crisp PNG at full resolution so existing consumers stay compatible.
		expect(result.mediaRecord?.mimeType).toBe("image/png");
		expect(result.mediaRecord?.width).toBe(1_280);
		expect(result.mediaRecord?.height).toBe(720);
		expect(harness.stored[0]?.bytes.byteLength).toBeGreaterThan(256 * 1024);

		const inline = result.toolResult.images?.[0];
		expect(inline?.mimeType).toBe("image/jpeg");
		const jpegBytes = new Uint8Array(Buffer.from(inline?.data ?? "", "base64"));
		expect(jpegBytes.byteLength).toBeLessThanOrEqual(512 * 1024);
		expect(jpegBytes[0]).toBe(0xff);
		expect(jpegBytes[1]).toBe(0xd8);
		expect(jpegBytes[jpegBytes.byteLength - 2]).toBe(0xff);
		expect(jpegBytes[jpegBytes.byteLength - 1]).toBe(0xd9);
		expect(jpegDimensions(jpegBytes)).toEqual({ height: 720, width: 1_280 });

		const text = result.toolResult.content[0]?.text ?? "";
		expect(text).toContain("Frame stored: [image mediaId=media-1] (image/png");
		expect(text).toContain(COORDINATE_NOTE);
	});

	test("encodes small SoM-annotated PNG frames as inline JPEG while keeping MediaStore PNG", async () => {
		const harness = createIngestHarness();
		const observation = makeObservation(makeSolidSurface(200, 150));
		const result = await ingestObservationResult(harness.context, observation, true, "conv-som", {
			somGrid: true,
			targetResolution: { height: 150, width: 200 },
		});

		expect(result.mediaRecord?.mimeType).toBe("image/png");
		expect(
			(result.mediaRecord?.metadata as { somAnnotated?: boolean } | undefined)?.somAnnotated,
		).toBe(true);
		expect(result.toolResult.images?.[0]?.mimeType).toBe("image/jpeg");
		const inlineBytes = new Uint8Array(
			Buffer.from(result.toolResult.images?.[0]?.data ?? "", "base64"),
		);
		expect(jpegDimensions(inlineBytes)).toEqual({ height: 150, width: 200 });

		const storedPng = decodePngToRgba(harness.stored[0]?.bytes ?? new Uint8Array());
		expect(storedPng).toBeDefined();
		if (storedPng === undefined) return;
		expect(pixelAt(storedPng, 40, 16)).not.toEqual([20, 24, 34]);

		const text = result.toolResult.content[0]?.text ?? "";
		expect(text).toContain("SoM [0..1000] grid");
		expect(text).toContain(COORDINATE_NOTE);
	});

	test("crops full-screen frames server-side for ROI and renders global [0..1000] coordinates", async () => {
		const harness = createIngestHarness();
		const observation = makeObservation(makeSolidSurface(400, 300));
		const roi = { height: 400, width: 400, x: 200, y: 200 };
		const result = await ingestObservationResult(harness.context, observation, true, "conv-roi", {
			roi,
			somGrid: true,
			targetResolution: { height: 300, width: 400 },
		});

		expect(result.mediaRecord?.width).toBe(160);
		expect(result.mediaRecord?.height).toBe(120);
		expect(result.mediaRecord?.mimeType).toBe("image/png");
		const storedPng = decodePngToRgba(harness.stored[0]?.bytes ?? new Uint8Array());
		expect(storedPng).toBeDefined();
		if (storedPng === undefined) return;
		expect(storedPng.width).toBe(160);
		expect(storedPng.height).toBe(120);
		// Global 450 maps to 99 inside ROI 200..600; full-frame mapping would have drawn at 72.
		expect(pixelAt(storedPng, 99, 16)).not.toEqual([20, 24, 34]);
		expect(pixelAt(storedPng, 72, 16)).toEqual([20, 24, 34]);

		const text = result.toolResult.content[0]?.text ?? "";
		expect(text).toContain("ROI zoom: global x=200..600, y=200..600");
		expect(text).toContain(COORDINATE_NOTE);
	});

	test("does not double-crop ROI when the edge driver already cropped the frame", async () => {
		const harness = createIngestHarness();
		const observation = makeObservation(makeSolidSurface(160, 120));
		const result = await ingestObservationResult(harness.context, observation, true, "conv-edge", {
			roi: { height: 400, width: 400, x: 200, y: 200 },
			somGrid: true,
			targetResolution: { height: 300, width: 400 },
		});

		expect(result.mediaRecord?.width).toBe(160);
		expect(result.mediaRecord?.height).toBe(120);
		const storedPng = decodePngToRgba(harness.stored[0]?.bytes ?? new Uint8Array());
		expect(storedPng).toBeDefined();
		if (storedPng === undefined) return;
		expect(storedPng.width).toBe(160);
		expect(storedPng.height).toBe(120);
		expect(pixelAt(storedPng, 99, 16)).not.toEqual([20, 24, 34]);
	});

	test("renders lastActionTrail and honors preferInlineJpeg=false", async () => {
		const harness = createIngestHarness();
		const surface = makeSolidSurface(200, 150);
		const observation = makeObservation(surface);
		const withTrail = await ingestObservationResult(
			harness.context,
			observation,
			true,
			"conv-trail",
			{
				lastActionTrail: { kind: "click", points: [{ x: 500, y: 500 }] },
				somGrid: false,
				targetResolution: { height: 150, width: 200 },
			},
		);

		expect(withTrail.mediaRecord?.mimeType).toBe("image/png");
		const storedPng = decodePngToRgba(harness.stored[0]?.bytes ?? new Uint8Array());
		expect(storedPng).toBeDefined();
		if (storedPng === undefined) return;
		const trailPixel = pixelAt(storedPng, 105, 75);
		expect(trailPixel[0]).toBeGreaterThan(200);
		expect(trailPixel[1]).toBeGreaterThan(100);
		expect(trailPixel[2]).toBeLessThan(60);

		const inlinePng = decodePngToRgba(
			new Uint8Array(Buffer.from(withTrail.toolResult.images?.[0]?.data ?? "", "base64")),
		);
		expect(inlinePng).toBeDefined();
		if (inlinePng !== undefined) {
			const inlineTrailPixel = pixelAt(inlinePng, 105, 75);
			expect(inlineTrailPixel[0]).toBeGreaterThan(200);
			expect(inlineTrailPixel[1]).toBeGreaterThan(100);
			expect(inlineTrailPixel[2]).toBeLessThan(60);
		}

		const noJpeg = await ingestObservationResult(
			harness.context,
			observation,
			true,
			"conv-no-jpeg",
			{
				preferInlineJpeg: false,
				somGrid: true,
				targetResolution: { height: 150, width: 200 },
			},
		);
		expect(noJpeg.toolResult.images?.[0]?.mimeType).toBe("image/png");
	});
});
