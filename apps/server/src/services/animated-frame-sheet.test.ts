import { describe, expect, test } from "bun:test";
import {
	buildAnimatedFrameSheet,
	isAnimatedImage,
	isAnimatedWebp,
} from "./animated-frame-sheet.ts";

function fakeAnimatedWebp(): Uint8Array {
	const bytes = new Uint8Array(24);
	// RIFF....WEBPVP8X
	bytes.set([0x52, 0x49, 0x46, 0x46], 0);
	bytes.set([0x57, 0x45, 0x42, 0x50], 8);
	bytes.set([0x56, 0x50, 0x38, 0x58], 12);
	bytes[20] = 0x02; // animation flag
	return bytes;
}

describe("animated-frame-sheet", () => {
	test("detects GIF and animated WebP headers without external plugins", () => {
		expect(isAnimatedImage("image/gif", new Uint8Array([0x47, 0x49, 0x46]))).toBe(true);
		expect(isAnimatedImage("image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
		expect(isAnimatedWebp(fakeAnimatedWebp())).toBe(true);
		expect(isAnimatedImage("image/webp", fakeAnimatedWebp())).toBe(true);
		const staticWebp = fakeAnimatedWebp();
		staticWebp[20] = 0x00;
		expect(isAnimatedImage("image/webp", staticWebp)).toBe(false);
	});

	test("returns undefined for still images or when ffmpeg is unavailable", async () => {
		expect(
			await buildAnimatedFrameSheet(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "image/png"),
		).toBeUndefined();
		expect(
			await buildAnimatedFrameSheet(new Uint8Array([0x47, 0x49, 0x46]), "image/gif", {
				ffmpegPath: "/nonexistent/ffmpeg-binary",
			}),
		).toBeUndefined();
	});
});
