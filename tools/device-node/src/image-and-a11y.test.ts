import { describe, expect, test } from "bun:test";
import {
	computeLumaFrameDelta,
	computeMeanLuma,
	decodeAndroidRawScreencap,
	decodePngSurface,
	EdgeWatcherEngine,
	encodePngSurface,
	executeMicroMacro,
	extractRoiLumaGrid,
	MockDeviceDriver,
	type RgbaImageSurface,
} from "./index.ts";

function buildQuadrantSurface(
	width: number,
	height: number,
	topLeftRgb: readonly [number, number, number],
	bottomRightRgb: readonly [number, number, number],
): RgbaImageSurface {
	const data = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y += 1) {
		for (let x = 0; x < width; x += 1) {
			const isBottomRight = x >= width / 2 && y >= height / 2;
			const rgb = isBottomRight ? bottomRightRgb : topLeftRgb;
			const idx = (y * width + x) * 4;
			data[idx] = rgb[0];
			data[idx + 1] = rgb[1];
			data[idx + 2] = rgb[2];
			data[idx + 3] = 255;
		}
	}
	return { data, height, width };
}

describe("image-surface pixel codecs, ROI luma/delta watchers, and semantic a11y micro-macros", () => {
	test("decodes Android RawWithGzip framebuffer headers (16-byte RGBA_8888 and BGRA_8888)", () => {
		const width = 4;
		const height = 2;
		const pixels = width * height;
		const rawBgra = new Uint8Array(16 + pixels * 4);
		const view = new DataView(rawBgra.buffer);
		view.setUint32(0, width, true);
		view.setUint32(4, height, true);
		view.setUint32(8, 5, true); // format 5 = BGRA_8888
		view.setUint32(12, 0, true);
		for (let p = 0; p < pixels; p += 1) {
			const off = 16 + p * 4;
			rawBgra[off] = 40; // B
			rawBgra[off + 1] = 120; // G
			rawBgra[off + 2] = 220; // R
			rawBgra[off + 3] = 255; // A
		}
		const gz = new Uint8Array(Bun.gzipSync(rawBgra));
		const decoded = decodeAndroidRawScreencap(gz);
		expect(decoded).toBeDefined();
		expect(decoded?.width).toBe(4);
		expect(decoded?.height).toBe(2);
		expect(decoded?.data[0]).toBe(220);
		expect(decoded?.data[1]).toBe(120);
		expect(decoded?.data[2]).toBe(40);
	});

	test("computes true pixel-space ROI luma and ROI-scoped frame delta instead of DEFLATE byte entropy", async () => {
		const frame1 = buildQuadrantSurface(64, 64, [15, 15, 15], [240, 240, 240]);
		const png1 = encodePngSurface(frame1);
		const decoded1 = decodePngSurface(png1)!;

		const topLeftLuma = computeMeanLuma(
			extractRoiLumaGrid(decoded1, { height: 400, width: 400, x: 0, y: 0 }),
		);
		const bottomRightLuma = computeMeanLuma(
			extractRoiLumaGrid(decoded1, { height: 400, width: 400, x: 600, y: 600 }),
		);
		expect(topLeftLuma).toBeLessThan(25);
		expect(bottomRightLuma).toBeGreaterThan(230);

		// Mutating ONLY the bottom-right quadrant must yield 0 delta inside the top-left ROI!
		const frame2 = buildQuadrantSurface(64, 64, [15, 15, 15], [30, 30, 30]);
		const decoded2 = decodePngSurface(encodePngSurface(frame2))!;
		const tlDelta = computeLumaFrameDelta(
			extractRoiLumaGrid(decoded1, { height: 400, width: 400, x: 0, y: 0 }),
			extractRoiLumaGrid(decoded2, { height: 400, width: 400, x: 0, y: 0 }),
		);
		const brDelta = computeLumaFrameDelta(
			extractRoiLumaGrid(decoded1, { height: 400, width: 400, x: 600, y: 600 }),
			extractRoiLumaGrid(decoded2, { height: 400, width: 400, x: 600, y: 600 }),
		);
		expect(tlDelta).toBe(0);
		expect(brDelta).toBeGreaterThan(0.75);

		// Verify EdgeWatcherEngine triggers roi_luma accurately on the bright quadrant only
		const driver = new MockDeviceDriver([
			{
				frameBase64: Buffer.from(png1).toString("base64"),
				label: "Pixel Watcher Target",
				platform: "linux",
				resolution: { height: 64, width: 64 },
				targetId: "virtual:pixel-watch",
				uiNodes: [],
			},
		]);
		const triggered: string[] = [];
		const engine = new EdgeWatcherEngine({
			onTrigger: (spec, detail) => triggered.push(`${spec.watcherId}:${detail}`),
			resolveDriver: () => driver,
		});
		try {
			engine.upsert({
				condition: {
					comparator: "gt",
					kind: "roi_luma",
					roi: { height: 400, width: 400, x: 0, y: 0 },
					threshold: 100,
				},
				createdAtMs: Date.now(),
				intervalMs: 200,
				once: true,
				targetId: "virtual:pixel-watch",
				watcherId: "dark-quadrant",
			});
			engine.upsert({
				condition: {
					comparator: "gt",
					kind: "roi_luma",
					roi: { height: 400, width: 400, x: 600, y: 600 },
					threshold: 200,
				},
				createdAtMs: Date.now(),
				intervalMs: 200,
				once: true,
				targetId: "virtual:pixel-watch",
				watcherId: "bright-quadrant",
			});
			await Bun.sleep(260);
			expect(triggered.some((item) => item.startsWith("bright-quadrant:"))).toBe(true);
			expect(triggered.some((item) => item.startsWith("dark-quadrant:"))).toBe(false);
		} finally {
			engine.clear();
		}
	});

	test("executes semantic a11y steps by selector or #ref with fallback pointer/keyboard/scroll synthesis", async () => {
		const driver = new MockDeviceDriver([
			{
				label: "A11y Fallback Device",
				platform: "android",
				resolution: { height: 1000, width: 1000 },
				targetId: "virtual:a11y",
				uiNodes: [
					{
						actions: ["click", "focus", "set_text"],
						bounds: { height: 80, width: 400, x: 100, y: 200 },
						editable: true,
						enabled: true,
						interactive: true,
						label: "Search operator",
						ref: "#1",
						resourceId: "com.example:id/search_input",
						role: "textbox",
					},
					{
						actions: ["scroll_forward", "scroll_backward"],
						bounds: { height: 600, width: 800, x: 100, y: 320 },
						enabled: true,
						interactive: true,
						ref: "#2",
						role: "scroll_area",
						scrollable: true,
					},
				],
			},
		]);

		const res = await executeMicroMacro({
			driver,
			request: {
				observeAfter: false,
				settleMs: 0,
				steps: [
					{
						action: "set_text",
						kind: "a11y",
						selector: { resourceId: "search_input", role: "textbox" },
						text: "Amiya",
					},
					{
						action: "scroll_forward",
						kind: "a11y",
						targetRef: "#2",
					},
				],
				targetId: "virtual:a11y",
				yieldOnHumanInput: false,
			},
		});
		expect(res.ok).toBe(true);
		expect(res.completedSteps).toBe(2);
		expect(driver.executedSteps).toHaveLength(3);
		expect(driver.executedSteps[0]?.step).toEqual({
			action: "click",
			kind: "pointer",
			x: 300,
			y: 240,
		});
		expect(driver.executedSteps[1]?.step).toEqual({
			action: "type_text",
			kind: "keyboard",
			text: "Amiya",
		});
		expect(driver.executedSteps[2]?.step.kind).toBe("touch");
	});
});
