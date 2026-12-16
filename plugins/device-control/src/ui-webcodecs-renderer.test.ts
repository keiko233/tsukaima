import { describe, expect, test } from "bun:test";
import {
	decodeFastInputPayload,
	decodeTskbFrame,
	DeviceBinaryFrameKind,
	encodeTskbFrame,
	FastInputAction,
	packImageFlags,
	packVideoFlags,
	unpackFastInputFlags,
	type TskbDecodedFrame,
} from "@tsukaima/contracts";
import {
	buildFastInputPacket,
	buildFastKeyInputPacket,
	computeFastInputModifiers,
	domCodeToLinuxEvdevKeycode,
	forwardViewportKeyEvent,
	isWebCodecsStreamAvailable,
	parseAnnexBH264CodecString,
	WebCodecsStreamPlayer,
	type Canvas2DContextLike,
	type CanvasLike,
	type EncodedVideoChunkInitLike,
	type FastInputDispatch,
	type ImageBitmapLike,
	type VideoDecoderConfigLike,
	type VideoDecoderInitLike,
	type VideoDecoderLike,
	type VideoFrameLike,
} from "./ui-webcodecs-renderer.ts";

class FakeVideoDecoder implements VideoDecoderLike {
	public closed = 0;
	public readonly configs: VideoDecoderConfigLike[] = [];
	public readonly decodedChunks: EncodedVideoChunkInitLike[] = [];
	public decodeQueueSize = 0;
	public readonly init: VideoDecoderInitLike;
	public resets = 0;
	public state: "closed" | "configured" | "unconfigured" = "unconfigured";

	public constructor(init: VideoDecoderInitLike) {
		this.init = init;
	}

	public configure(config: VideoDecoderConfigLike): void {
		this.configs.push(config);
		this.state = "configured";
	}

	public decode(chunk: EncodedVideoChunkInitLike): void {
		this.decodedChunks.push(chunk);
	}

	public emitFrame(frame: VideoFrameLike): void {
		this.init.output(frame);
	}

	public reset(): void {
		this.resets += 1;
		this.state = "unconfigured";
	}

	public close(): void {
		this.closed += 1;
		this.state = "closed";
	}
}

function createFakeCanvas(options: { readonly throwOnDraw?: boolean } = {}): {
	readonly canvas: CanvasLike;
	readonly drawn: Array<{ readonly dx: number; readonly dy: number; readonly image: unknown }>;
} {
	const drawn: Array<{ readonly dx: number; readonly dy: number; readonly image: unknown }> = [];
	const ctx: Canvas2DContextLike = {
		drawImage(image, dx, dy) {
			if (options.throwOnDraw) throw new Error("draw_failed");
			drawn.push({ dx, dy, image });
		},
	};
	const canvas: CanvasLike = {
		getContext: () => ctx,
		height: 0,
		width: 0,
	};
	return { canvas, drawn };
}

function makeVideoChunk(options: {
	readonly codec?: "h264" | "hevc" | "jpeg";
	readonly keyframe: boolean;
	readonly meta?: Record<string, unknown>;
	readonly payload: Uint8Array;
	readonly seq?: number;
	readonly streamSlot?: number;
	readonly timestampUs?: number;
}): TskbDecodedFrame {
	const encoded = encodeTskbFrame({
		flags: packVideoFlags(options.streamSlot ?? 1, options.codec ?? "h264", options.keyframe),
		kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
		meta: options.meta,
		payload: options.payload,
		seq: options.seq ?? 1,
		timestampUs: options.timestampUs ?? 10_000,
	});
	const decoded = decodeTskbFrame(encoded);
	if (decoded === null) throw new Error("Expected valid TSKB frame");
	return decoded;
}

describe("isWebCodecsStreamAvailable", () => {
	test("checks VideoDecoder, EncodedVideoChunk, and window.isSecureContext", () => {
		const g = globalThis as Record<string, unknown>;
		const origDecoder = g.VideoDecoder;
		const origChunk = g.EncodedVideoChunk;
		const origWindow = g.window;
		try {
			delete g.VideoDecoder;
			delete g.EncodedVideoChunk;
			delete g.window;
			expect(isWebCodecsStreamAvailable()).toBe(false);

			g.VideoDecoder = () => undefined;
			g.EncodedVideoChunk = () => undefined;
			g.window = { isSecureContext: false };
			expect(isWebCodecsStreamAvailable()).toBe(false);

			g.window = { isSecureContext: true };
			expect(isWebCodecsStreamAvailable()).toBe(true);
		} finally {
			if (origDecoder === undefined) delete g.VideoDecoder;
			else g.VideoDecoder = origDecoder;
			if (origChunk === undefined) delete g.EncodedVideoChunk;
			else g.EncodedVideoChunk = origChunk;
			if (origWindow === undefined) delete g.window;
			else g.window = origWindow;
		}
	});
});

describe("parseAnnexBH264CodecString", () => {
	test("parses 4-byte Annex-B Baseline SPS (avc1.42E01F)", () => {
		const sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01]);
		expect(parseAnnexBH264CodecString(sps)).toBe("avc1.42E01F");
	});

	test("parses 3-byte Annex-B Main SPS (avc1.4D4028)", () => {
		const sps = new Uint8Array([0x00, 0x00, 0x01, 0x27, 0x4d, 0x40, 0x28, 0x9a]);
		expect(parseAnnexBH264CodecString(sps)).toBe("avc1.4D4028");
	});

	test("skips preceding non-SPS NALUs and parses High SPS (avc1.640028)", () => {
		const stream = new Uint8Array([
			// AUD NALU (type 9)
			0x00, 0x00, 0x00, 0x01, 0x09, 0xf0,
			// SPS NALU (type 7)
			0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28, 0xac,
			// PPS NALU (type 8)
			0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80,
		]);
		expect(parseAnnexBH264CodecString(stream)).toBe("avc1.640028");
	});

	test("returns undefined for non-SPS NALUs, truncated SPS, or empty buffers", () => {
		const ppsAndIdr = new Uint8Array([
			0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,
		]);
		const truncatedSps = new Uint8Array([0x00, 0x00, 0x01, 0x67, 0x64, 0x00]);
		expect(parseAnnexBH264CodecString(ppsAndIdr)).toBeUndefined();
		expect(parseAnnexBH264CodecString(truncatedSps)).toBeUndefined();
		expect(parseAnnexBH264CodecString(new Uint8Array(0))).toBeUndefined();
	});
});

describe("WebCodecsStreamPlayer", () => {
	const baselineSpsIdr = new Uint8Array([
		0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f, 0x00, 0x00, 0x01, 0x65, 0x88,
	]);
	const deltaPayload = new Uint8Array([0x00, 0x00, 0x01, 0x41, 0x9a, 0x01]);

	test("drops delta frames before first keyframe", () => {
		const decoders: FakeVideoDecoder[] = [];
		const player = new WebCodecsStreamPlayer({
			createDecoder: (init) => {
				const d = new FakeVideoDecoder(init);
				decoders.push(d);
				return d;
			},
			createEncodedChunk: (init) => init,
		});

		player.handleVideoChunk(makeVideoChunk({ keyframe: false, payload: deltaPayload, seq: 1 }));
		player.handleVideoChunk(makeVideoChunk({ keyframe: false, payload: deltaPayload, seq: 2 }));
		expect(decoders.length).toBe(0);
	});

	test("configures decoder on keyframe, draws frames onto canvas, and always closes every VideoFrame", () => {
		let decoder: FakeVideoDecoder | null = null;
		const { canvas, drawn } = createFakeCanvas();
		const player = new WebCodecsStreamPlayer({
			createDecoder: (init) => {
				decoder = new FakeVideoDecoder(init);
				return decoder;
			},
			createEncodedChunk: (init) => init,
		});
		player.attachCanvas(canvas);

		player.handleVideoChunk(
			makeVideoChunk({
				keyframe: true,
				meta: {
					codec: "h264",
					height: 720,
					streamId: "s1",
					targetId: "t1",
					width: 1_280,
				},
				payload: baselineSpsIdr,
				seq: 1,
				timestampUs: 1_000,
			}),
		);
		player.handleVideoChunk(
			makeVideoChunk({
				keyframe: false,
				payload: deltaPayload,
				seq: 2,
				timestampUs: 34_333,
			}),
		);

		expect(decoder).not.toBeNull();
		const activeDecoder = decoder!;
		expect(activeDecoder.configs).toEqual([
			{
				codec: "avc1.42E01F",
				hardwareAcceleration: "prefer-hardware",
				optimizeForLatency: true,
			},
		]);
		expect(activeDecoder.decodedChunks.length).toBe(2);
		expect(activeDecoder.decodedChunks[0]?.type).toBe("key");
		expect(activeDecoder.decodedChunks[1]?.type).toBe("delta");

		let closedCount = 0;
		const frame1: VideoFrameLike = {
			close: () => {
				closedCount += 1;
			},
			displayHeight: 720,
			displayWidth: 1_280,
		};
		activeDecoder.emitFrame(frame1);
		expect(canvas.width).toBe(1_280);
		expect(canvas.height).toBe(720);
		expect(drawn.length).toBe(1);
		expect(closedCount).toBe(1);

		// Even if drawImage throws, VideoFrame.close() must still execute.
		const failing = createFakeCanvas({ throwOnDraw: true });
		player.attachCanvas(failing.canvas);
		const frame2: VideoFrameLike = {
			close: () => {
				closedCount += 1;
			},
			displayHeight: 720,
			displayWidth: 1_280,
		};
		expect(() => activeDecoder.emitFrame(frame2)).toThrow("draw_failed");
		expect(closedCount).toBe(2);
	});

	test("drops delta frames and throttles onRequestKeyframe when decodeQueueSize > 3", () => {
		let decoder: FakeVideoDecoder | null = null;
		let nowMs = 1_000;
		let keyframeRequests = 0;
		const player = new WebCodecsStreamPlayer({
			createDecoder: (init) => {
				decoder = new FakeVideoDecoder(init);
				return decoder;
			},
			createEncodedChunk: (init) => init,
			now: () => nowMs,
			onRequestKeyframe: () => {
				keyframeRequests += 1;
			},
		});

		player.handleVideoChunk(makeVideoChunk({ keyframe: true, payload: baselineSpsIdr, seq: 1 }));
		const activeDecoder = decoder!;
		expect(activeDecoder.decodedChunks.length).toBe(1);

		activeDecoder.decodeQueueSize = 4;
		player.handleVideoChunk(makeVideoChunk({ keyframe: false, payload: deltaPayload, seq: 2 }));
		expect(activeDecoder.decodedChunks.length).toBe(1);
		expect(keyframeRequests).toBe(1);

		// Subsequent delta within 500ms does not trigger another keyframe request.
		nowMs += 200;
		player.handleVideoChunk(makeVideoChunk({ keyframe: true, payload: baselineSpsIdr, seq: 3 }));
		player.handleVideoChunk(makeVideoChunk({ keyframe: false, payload: deltaPayload, seq: 4 }));
		expect(keyframeRequests).toBe(1);

		// After >= 500ms cooldown, another overloaded delta triggers keyframe request again.
		nowMs += 400;
		player.handleVideoChunk(makeVideoChunk({ keyframe: true, payload: baselineSpsIdr, seq: 5 }));
		player.handleVideoChunk(makeVideoChunk({ keyframe: false, payload: deltaPayload, seq: 6 }));
		expect(keyframeRequests).toBe(2);
	});

	test("handles PREVIEW_IMAGE fallback and closes ImageBitmap", async () => {
		const { canvas, drawn } = createFakeCanvas();
		let bitmapClosed = 0;
		const player = new WebCodecsStreamPlayer({
			createBitmap: async (): Promise<ImageBitmapLike> => ({
				close: () => {
					bitmapClosed += 1;
				},
				height: 540,
				width: 960,
			}),
		});
		player.attachCanvas(canvas);

		const packet = encodeTskbFrame({
			flags: packImageFlags(2, "image/jpeg"),
			kind: DeviceBinaryFrameKind.PREVIEW_IMAGE,
			payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
			seq: 1,
			timestampUs: 20_000,
		});
		const decoded = decodeTskbFrame(packet)!;
		await player.handlePreviewImage(decoded);

		expect(canvas.width).toBe(960);
		expect(canvas.height).toBe(540);
		expect(drawn.length).toBe(1);
		expect(bitmapClosed).toBe(1);
	});

	test("reset() and dispose() clean up decoder without leaks", () => {
		let decoder: FakeVideoDecoder | null = null;
		const player = new WebCodecsStreamPlayer({
			createDecoder: (init) => {
				decoder = new FakeVideoDecoder(init);
				return decoder;
			},
			createEncodedChunk: (init) => init,
		});

		player.handleVideoChunk(makeVideoChunk({ keyframe: true, payload: baselineSpsIdr, seq: 1 }));
		const activeDecoder = decoder!;
		player.reset();
		expect(activeDecoder.resets).toBe(1);

		// Delta after reset is dropped until next keyframe.
		player.handleVideoChunk(makeVideoChunk({ keyframe: false, payload: deltaPayload, seq: 2 }));
		expect(activeDecoder.decodedChunks.length).toBe(1);

		player.dispose();
		expect(activeDecoder.closed).toBe(1);
		expect(activeDecoder.state).toBe("closed");

		// Chunks after dispose are ignored cleanly.
		player.handleVideoChunk(makeVideoChunk({ keyframe: true, payload: baselineSpsIdr, seq: 3 }));
		expect(activeDecoder.decodedChunks.length).toBe(1);
	});
});

describe("buildFastInputPacket & computeFastInputModifiers", () => {
	test("roundtrips FAST_INPUT TSKB packets with decodeTskbFrame and decodeFastInputPayload", () => {
		const modifiers = computeFastInputModifiers({
			altKey: true,
			ctrlKey: true,
			metaKey: false,
			shiftKey: true,
		});
		expect(modifiers).toBe(0x01 | 0x02 | 0x04);

		const packet = buildFastInputPacket({
			action: FastInputAction.wheel,
			code: 0,
			deltaX: -120,
			deltaY: 240,
			modifiers,
			seq: 42,
			streamSlot: 7,
			timestampUs: 987_654,
			xNorm: 512.5,
			yNorm: 250.2,
		});

		const decodedFrame = decodeTskbFrame(packet);
		expect(decodedFrame).not.toBeNull();
		expect(decodedFrame!.kind).toBe(DeviceBinaryFrameKind.FAST_INPUT);
		expect(decodedFrame!.seq).toBe(42);
		expect(decodedFrame!.timestampUs).toBe(987_654);
		expect(decodedFrame!.metaBytes.byteLength).toBe(0);

		const flags = unpackFastInputFlags(decodedFrame!.flags);
		expect(flags).toEqual({
			action: FastInputAction.wheel,
			streamSlot: 7,
		});

		const payload = decodeFastInputPayload(decodedFrame!.payload);
		expect(payload).toEqual({
			code: 0,
			deltaX: -120,
			deltaY: 240,
			modifiers: 0x07,
			xTenths: 5_125,
			yTenths: 2_502,
		});
	});

	test("encodes pointer_down and clamps out-of-range coordinates", () => {
		const packet = buildFastInputPacket({
			action: FastInputAction.pointer_down,
			code: 2,
			seq: 9,
			streamSlot: 3,
			timestampUs: 123_456,
			xNorm: 1_500,
			yNorm: -10,
		});
		const frame = decodeTskbFrame(packet)!;
		expect(unpackFastInputFlags(frame.flags)).toEqual({
			action: FastInputAction.pointer_down,
			streamSlot: 3,
		});
		expect(decodeFastInputPayload(frame.payload)).toEqual({
			code: 2,
			deltaX: 0,
			deltaY: 0,
			modifiers: 0,
			xTenths: 10_000,
			yTenths: 0,
		});
	});
});

describe("domCodeToLinuxEvdevKeycode & keyboard FAST_INPUT", () => {
	test("maps WASD, Enter, Esc, Arrows, navigation, F1-F12, modifiers, and punctuation to Linux evdev codes", () => {
		const expected: ReadonlyArray<readonly [string, number]> = [
			["KeyW", 17],
			["KeyA", 30],
			["KeyS", 31],
			["KeyD", 32],
			["Digit1", 2],
			["Digit0", 11],
			["Enter", 28],
			["Escape", 1],
			["Backspace", 14],
			["Tab", 15],
			["Space", 57],
			["ArrowUp", 103],
			["ArrowDown", 108],
			["ArrowLeft", 105],
			["ArrowRight", 106],
			["Home", 102],
			["End", 107],
			["PageUp", 104],
			["PageDown", 109],
			["Insert", 110],
			["Delete", 111],
			["F1", 59],
			["F10", 68],
			["F11", 87],
			["F12", 88],
			["ShiftLeft", 42],
			["ShiftRight", 54],
			["ControlLeft", 29],
			["ControlRight", 97],
			["AltLeft", 56],
			["AltRight", 100],
			["MetaLeft", 125],
			["MetaRight", 126],
			["Minus", 12],
			["Equal", 13],
			["BracketLeft", 26],
			["BracketRight", 27],
			["Backslash", 43],
			["Semicolon", 39],
			["Quote", 40],
			["Backquote", 41],
			["Comma", 51],
			["Period", 52],
			["Slash", 53],
		];
		for (const [domCode, evdevCode] of expected) {
			expect(domCodeToLinuxEvdevKeycode(domCode)).toBe(evdevCode);
		}
		expect(domCodeToLinuxEvdevKeycode("Unidentified")).toBeUndefined();
		expect(domCodeToLinuxEvdevKeycode("toString")).toBeUndefined();
		expect(domCodeToLinuxEvdevKeycode("")).toBeUndefined();
	});

	test("roundtrips key_down and key_up FAST_INPUT packets via buildFastKeyInputPacket", () => {
		const downPacket = buildFastKeyInputPacket(
			{ altKey: false, code: "KeyW", ctrlKey: true, metaKey: false, shiftKey: true },
			5,
			101,
			FastInputAction.key_down,
			555_000,
		);
		expect(downPacket).not.toBeNull();
		const downFrame = decodeTskbFrame(downPacket!)!;
		expect(downFrame.kind).toBe(DeviceBinaryFrameKind.FAST_INPUT);
		expect(downFrame.seq).toBe(101);
		expect(downFrame.timestampUs).toBe(555_000);
		expect(unpackFastInputFlags(downFrame.flags)).toEqual({
			action: FastInputAction.key_down,
			streamSlot: 5,
		});
		expect(decodeFastInputPayload(downFrame.payload)).toEqual({
			code: 17,
			deltaX: 0,
			deltaY: 0,
			modifiers: 0x01 | 0x02,
			xTenths: 0,
			yTenths: 0,
		});

		const upPacket = buildFastKeyInputPacket(
			{ altKey: true, code: "F12", ctrlKey: false, metaKey: true, shiftKey: false },
			5,
			102,
			FastInputAction.key_up,
			556_000,
		);
		expect(upPacket).not.toBeNull();
		const upFrame = decodeTskbFrame(upPacket!)!;
		expect(unpackFastInputFlags(upFrame.flags)).toEqual({
			action: FastInputAction.key_up,
			streamSlot: 5,
		});
		expect(decodeFastInputPayload(upFrame.payload)).toEqual({
			code: 88,
			deltaX: 0,
			deltaY: 0,
			modifiers: 0x04 | 0x08,
			xTenths: 0,
			yTenths: 0,
		});

		expect(
			buildFastKeyInputPacket(
				{ altKey: false, code: "UnknownKey", ctrlKey: false, metaKey: false, shiftKey: false },
				5,
				103,
				FastInputAction.key_down,
			),
		).toBeNull();
	});

	test("forwardViewportKeyEvent dispatches mapped keys, skips Escape/editable inputs, and suppresses repeat key_down", () => {
		const dispatched: FastInputDispatch[] = [];
		let prevented = 0;
		const makeEvent = (
			overrides: Partial<{
				altKey: boolean;
				code: string;
				ctrlKey: boolean;
				metaKey: boolean;
				repeat: boolean;
				shiftKey: boolean;
				target: unknown;
			}>,
		) => ({
			altKey: overrides.altKey ?? false,
			code: overrides.code ?? "KeyA",
			ctrlKey: overrides.ctrlKey ?? false,
			metaKey: overrides.metaKey ?? false,
			preventDefault: () => {
				prevented += 1;
			},
			repeat: overrides.repeat ?? false,
			shiftKey: overrides.shiftKey ?? false,
			target: overrides.target,
		});

		expect(
			forwardViewportKeyEvent(
				makeEvent({ code: "KeyA", shiftKey: true }),
				FastInputAction.key_down,
				(d) => {
					dispatched.push(d);
					return true;
				},
			),
		).toBe(true);
		expect(dispatched).toEqual([
			{ action: FastInputAction.key_down, code: 30, modifiers: 0x01, xNorm: 0, yNorm: 0 },
		]);
		expect(prevented).toBe(1);

		// Repeat key_down prevents default scroll/typing without duplicating key_down dispatch.
		expect(
			forwardViewportKeyEvent(
				makeEvent({ code: "Space", repeat: true }),
				FastInputAction.key_down,
				(d) => {
					dispatched.push(d);
					return true;
				},
			),
		).toBe(true);
		expect(dispatched.length).toBe(1);
		expect(prevented).toBe(2);

		// Escape and editable targets are ignored without calling preventDefault().
		expect(
			forwardViewportKeyEvent(makeEvent({ code: "Escape" }), FastInputAction.key_down, () => true),
		).toBe(false);
		expect(
			forwardViewportKeyEvent(
				makeEvent({ code: "KeyD", target: { tagName: "INPUT" } }),
				FastInputAction.key_down,
				() => true,
			),
		).toBe(false);
		expect(prevented).toBe(2);
	});
});
