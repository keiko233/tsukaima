import { describe, expect, test } from "bun:test";
import { detectImageMime } from "./image-signature.ts";

describe("detectImageMime", () => {
	test("recognizes WebP whatever its RIFF length field holds", () => {
		for (const length of [
			[0x1a, 0x00, 0x00, 0x00],
			[0xff, 0x4c, 0x02, 0x00],
		]) {
			const bytes = Uint8Array.from([
				...Buffer.from("RIFF"),
				...length,
				...Buffer.from("WEBPVP8 "),
			]);
			expect(detectImageMime(bytes)).toBe("image/webp");
		}
	});

	test("does not mistake other RIFF containers or text for an image", () => {
		expect(detectImageMime(Buffer.from("RIFF\u0001\u0000\u0000\u0000WAVEfmt "))).toBeUndefined();
		expect(detectImageMime(Buffer.from("RIFF is a container format"))).toBeUndefined();
		expect(detectImageMime(new Uint8Array())).toBeUndefined();
	});
});
