import { describe, expect, test } from "bun:test";
import type { NormalizedBounds, RealtimeVideoOverlayMode } from "@tsukaima/contracts";
import {
	COMPOSITOR_HEIGHT,
	COMPOSITOR_WIDTH,
	HUD_STRIP_HEIGHT,
	RealtimeVideoCompositor,
	SOM_GRID_DIVISIONS,
	type CompositorCanvasLike,
	type CompositorCaptureStream,
	type CompositorContext2D,
	type CompositorImage,
	type CompositorImageDecoder,
	fitLetterbox,
} from "./realtime-video-compositor";

interface RecordedCall {
	readonly op: string;
	readonly args: readonly number[];
	readonly text?: string;
	readonly image?: unknown;
	readonly fillStyle?: string;
	readonly strokeStyle?: string;
	readonly font?: string;
}

interface FakeCanvas {
	readonly canvas: CompositorCanvasLike;
	readonly calls: RecordedCall[];
}

function createFakeCanvas(width = COMPOSITOR_WIDTH, height = COMPOSITOR_HEIGHT): FakeCanvas {
	const calls: RecordedCall[] = [];
	const context: CompositorContext2D = {
		fillStyle: "",
		strokeStyle: "",
		lineWidth: 0,
		font: "",
		textAlign: "",
		textBaseline: "",
		drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh) {
			calls.push({
				op: "drawImage",
				image,
				args: [sx, sy, sw, sh, dx, dy, dw, dh],
				fillStyle: this.fillStyle,
				strokeStyle: this.strokeStyle,
			});
		},
		fillRect(x, y, w, h) {
			calls.push({ op: "fillRect", args: [x, y, w, h], fillStyle: this.fillStyle });
		},
		strokeRect(x, y, w, h) {
			calls.push({ op: "strokeRect", args: [x, y, w, h], strokeStyle: this.strokeStyle });
		},
		fillText(text, x, y) {
			calls.push({
				op: "fillText",
				args: [x, y],
				text,
				fillStyle: this.fillStyle,
				font: this.font,
			});
		},
		beginPath() {
			calls.push({ op: "beginPath", args: [] });
		},
		moveTo(x, y) {
			calls.push({ op: "moveTo", args: [x, y] });
		},
		lineTo(x, y) {
			calls.push({ op: "lineTo", args: [x, y] });
		},
		stroke() {
			calls.push({ op: "stroke", args: [], strokeStyle: this.strokeStyle });
		},
	};
	return {
		canvas: {
			width,
			height,
			getContext: (contextId) => (contextId === "2d" ? context : null),
		},
		calls,
	};
}

interface CaptureRecorder {
	readonly captureStream: CompositorCaptureStream;
	readonly state: { captureCalls: number; fps: number[]; stopCount: number };
}

function createCaptureRecorder(): CaptureRecorder {
	const state = { captureCalls: 0, fps: [] as number[], stopCount: 0 };
	const track = {
		stop: () => {
			state.stopCount += 1;
		},
	};
	const captureStream: CompositorCaptureStream = (_canvas, fps) => {
		state.captureCalls += 1;
		state.fps.push(fps);
		return { getVideoTracks: () => [track] };
	};
	return { captureStream, state };
}

interface HarnessOptions {
	readonly overlayMode?: RealtimeVideoOverlayMode;
	readonly goalStatusText?: string;
	readonly imageWidth?: number;
	readonly imageHeight?: number;
	readonly now?: () => number;
	readonly decodeImage?: CompositorImageDecoder;
}

function createHarness(options: HarnessOptions = {}) {
	const fake = createFakeCanvas();
	const capture = createCaptureRecorder();
	const closed = { count: 0 };
	const image: CompositorImage = {
		width: options.imageWidth ?? 800,
		height: options.imageHeight ?? 600,
		close: () => {
			closed.count += 1;
		},
	};
	const compositor = new RealtimeVideoCompositor({
		canvas: fake.canvas,
		captureStream: capture.captureStream,
		decodeImage: options.decodeImage ?? (async () => image),
		now: options.now,
		overlayMode: options.overlayMode,
		goalStatusText: options.goalStatusText,
	});
	return { compositor, fake, capture, image, closed };
}

function ops(calls: readonly RecordedCall[], op: string): RecordedCall[] {
	return calls.filter((call) => call.op === op);
}

describe("RealtimeVideoCompositor", () => {
	test("letterboxes a decoded frame with aspect-preserving bars", async () => {
		const { compositor, fake, closed } = createHarness({
			imageWidth: 800,
			imageHeight: 600,
			overlayMode: "clean",
		});

		const drew = await compositor.presentFrame({ bytes: new Uint8Array([1, 2, 3]) });
		expect(drew).toBe(true);

		const background = ops(fake.calls, "fillRect")[0];
		expect(background?.fillStyle).toBe("#000000");
		expect(background?.args).toEqual([0, 0, COMPOSITOR_WIDTH, COMPOSITOR_HEIGHT]);

		const [draw] = ops(fake.calls, "drawImage");
		expect(draw?.args).toEqual([0, 0, 800, 600, 160, 0, 960, 720]);
		expect(closed.count).toBe(1);
	});

	test("computes letterbox rectangles for wide and tall sources", () => {
		expect(fitLetterbox(800, 600, 1280, 720)).toEqual({
			x: 160,
			y: 0,
			width: 960,
			height: 720,
		});
		expect(fitLetterbox(400, 800, 1280, 720)).toEqual({
			x: 460,
			y: 0,
			width: 360,
			height: 720,
		});
	});

	test("draws SoM grid lines only for grid overlay modes", async () => {
		const expectedStrokes = (SOM_GRID_DIVISIONS - 1) * 2;

		const grid = createHarness({ overlayMode: "som_grid" });
		await grid.compositor.presentFrame({ bytes: new Uint8Array([9]) });
		expect(ops(grid.fake.calls, "stroke")).toHaveLength(expectedStrokes);
		expect(ops(grid.fake.calls, "fillRect").some((c) => c.args[3] === HUD_STRIP_HEIGHT)).toBe(
			false,
		);
		expect(ops(grid.fake.calls, "moveTo")[0]?.args).toEqual([256, 0]);

		const clean = createHarness({ overlayMode: "clean" });
		await clean.compositor.presentFrame({ bytes: new Uint8Array([9]) });
		expect(ops(clean.fake.calls, "stroke")).toHaveLength(0);
		expect(ops(clean.fake.calls, "drawImage")).toHaveLength(1);

		const full = createHarness({ overlayMode: "som_grid_and_hud" });
		await full.compositor.presentFrame({ bytes: new Uint8Array([9]) });
		expect(ops(full.fake.calls, "stroke")).toHaveLength(expectedStrokes);
		expect(ops(full.fake.calls, "fillRect").some((c) => c.args[3] === HUD_STRIP_HEIGHT)).toBe(true);
	});

	test("paints a 28px Goal status HUD strip using caller-supplied text", async () => {
		const statusText = "Step 2 of 3: dismiss the dialog";
		const { compositor, fake } = createHarness({
			overlayMode: "som_grid_and_hud",
			goalStatusText: statusText,
		});
		await compositor.presentFrame({ bytes: new Uint8Array([7]) });

		const hud = ops(fake.calls, "fillRect").find((c) => c.args[3] === HUD_STRIP_HEIGHT);
		expect(hud?.args).toEqual([
			0,
			COMPOSITOR_HEIGHT - HUD_STRIP_HEIGHT,
			COMPOSITOR_WIDTH,
			HUD_STRIP_HEIGHT,
		]);

		const texts = ops(fake.calls, "fillText");
		expect(texts).toHaveLength(1);
		expect(texts[0]?.text).toBe(statusText);
		expect(texts[0]?.args).toEqual([
			12,
			COMPOSITOR_HEIGHT - HUD_STRIP_HEIGHT + HUD_STRIP_HEIGHT / 2,
		]);
	});

	test("keeps the HUD strip but omits text when no status was supplied", async () => {
		const { compositor, fake } = createHarness({ overlayMode: "som_grid_and_hud" });
		await compositor.presentFrame({ bytes: new Uint8Array([7]) });
		expect(ops(fake.calls, "fillRect").some((c) => c.args[3] === HUD_STRIP_HEIGHT)).toBe(true);
		expect(ops(fake.calls, "fillText")).toHaveLength(0);
	});

	test("zooms onto a normalized ROI and expires after 8 seconds", async () => {
		let clock = 1_000;
		const { compositor, fake } = createHarness({
			imageWidth: 1_000,
			imageHeight: 1_000,
			overlayMode: "clean",
			now: () => clock,
		});
		const roi: NormalizedBounds = { x: 250, y: 250, width: 500, height: 500 };

		await compositor.presentFrame({ bytes: new Uint8Array([1]) });
		expect(ops(fake.calls, "drawImage").at(-1)?.args).toEqual([
			0, 0, 1_000, 1_000, 280, 0, 720, 720,
		]);

		compositor.zoomTo(roi, clock);
		fake.calls.length = 0;
		await compositor.presentFrame({ bytes: new Uint8Array([2]) });
		expect(ops(fake.calls, "drawImage").at(-1)?.args).toEqual([
			250, 250, 500, 500, 280, 0, 720, 720,
		]);

		clock = 8_999;
		fake.calls.length = 0;
		await compositor.presentFrame({ bytes: new Uint8Array([3]) });
		expect(ops(fake.calls, "drawImage").at(-1)?.args).toEqual([
			250, 250, 500, 500, 280, 0, 720, 720,
		]);

		clock = 9_000;
		fake.calls.length = 0;
		await compositor.presentFrame({ bytes: new Uint8Array([4]) });
		expect(ops(fake.calls, "drawImage").at(-1)?.args).toEqual([
			0, 0, 1_000, 1_000, 280, 0, 720, 720,
		]);
	});

	test("resetZoom clears an active ROI zoom", async () => {
		const { compositor, fake } = createHarness({
			imageWidth: 1_000,
			imageHeight: 1_000,
			overlayMode: "clean",
			now: () => 0,
		});
		compositor.zoomTo({ x: 0, y: 0, width: 500, height: 500 }, 0);
		compositor.resetZoom();
		await compositor.presentFrame({ bytes: new Uint8Array([1]) });
		expect(ops(fake.calls, "drawImage").at(-1)?.args).toEqual([
			0, 0, 1_000, 1_000, 280, 0, 720, 720,
		]);
	});

	test("blank paints an opaque #000000 surface", () => {
		const { compositor, fake } = createHarness();
		compositor.blank();

		const fills = ops(fake.calls, "fillRect");
		expect(fills).toHaveLength(1);
		expect(fills[0]?.fillStyle).toBe("#000000");
		expect(fills[0]?.args).toEqual([0, 0, COMPOSITOR_WIDTH, COMPOSITOR_HEIGHT]);
		expect(ops(fake.calls, "drawImage")).toHaveLength(0);
	});

	test("never draws a privacy-blocked frame and blanks instead", async () => {
		let decodeCalls = 0;
		const { compositor, fake } = createHarness({
			decodeImage: async () => {
				decodeCalls += 1;
				return null;
			},
		});

		const drew = await compositor.presentFrame({
			bytes: new Uint8Array([1]),
			privacyBlocked: true,
			privacyBlockedReason: "sensitive_window",
		});

		expect(drew).toBe(false);
		expect(decodeCalls).toBe(0);
		expect(ops(fake.calls, "drawImage")).toHaveLength(0);
		expect(ops(fake.calls, "fillText")).toHaveLength(0);
		const fills = ops(fake.calls, "fillRect");
		expect(fills).toHaveLength(1);
		expect(fills[0]?.fillStyle).toBe("#000000");
	});

	test("blanks and skips painting when the decoder returns nothing", async () => {
		const { compositor, fake } = createHarness({ decodeImage: async () => null });
		const drew = await compositor.presentFrame({ bytes: new Uint8Array([1]) });
		expect(drew).toBe(false);
		expect(ops(fake.calls, "drawImage")).toHaveLength(0);
		expect(ops(fake.calls, "fillRect")[0]?.fillStyle).toBe("#000000");
	});

	test("captures the video track lazily at 1 FPS and stops it on dispose", () => {
		const { compositor, capture } = createHarness();
		expect(capture.state.captureCalls).toBe(0);

		const track = compositor.getVideoTrack();
		expect(track).not.toBeNull();
		expect(capture.state.captureCalls).toBe(1);
		expect(capture.state.fps).toEqual([1]);
		expect(capture.state.stopCount).toBe(0);

		expect(compositor.getVideoTrack()).toBe(track);
		expect(capture.state.captureCalls).toBe(1);

		compositor.dispose();
		expect(capture.state.stopCount).toBe(1);
		expect(compositor.getVideoTrack()).toBeNull();
	});
});
