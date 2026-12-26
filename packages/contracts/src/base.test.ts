import { describe, expect, test } from "bun:test";
import {
	messagePartMediaReferenceText,
	messagePartModelText,
	messagePartSchema,
	messagePartText,
	messagePartsText,
	type MessagePart,
} from "./base.ts";

describe("message parts", () => {
	test("keeps legacy hash-only image/sticker rows readable", () => {
		expect(messagePartSchema.parse({ sha256: "legacy-hash", type: "image" })).toEqual({
			sha256: "legacy-hash",
			type: "image",
		});
		expect(messagePartSchema.parse({ sha256: "legacy-sticker", type: "sticker" })).toEqual({
			sha256: "legacy-sticker",
			type: "sticker",
		});
		expect(messagePartText({ sha256: "legacy-hash", type: "image" })).toBe("[image]");
	});

	test("accepts all seven part variants with safe media references", () => {
		const parts: MessagePart[] = [
			{ text: "hello", type: "text" },
			{ mediaId: "media-image", mimeType: "image/png", type: "image" },
			{ channelRef: "face:123", type: "sticker" },
			{
				mediaId: "media-audio",
				transcript: "spoken words",
				transcriptStatus: "ok",
				type: "audio",
			},
			{ mediaId: "media-video", type: "video" },
			{ fileName: "report.pdf", mediaId: "media-file", type: "file" },
			{ label: "Example User", type: "mention", userId: "10002" },
			{ all: true, type: "mention" },
			{
				nativeType: "json-card",
				safeFields: { truncated: true },
				summary: "Card summary",
				type: "channel-native",
			},
		];
		for (const part of parts) expect(messagePartSchema.parse(part)).toEqual(part);
		expect(messagePartsText(parts)).toBe(
			"hello [image] [sticker] [voice: spoken words] [video] [file: report.pdf] @Example User @all Card summary",
		);
	});

	test("validates mention parts require userId or all: true", () => {
		expect(() => messagePartSchema.parse({ type: "mention" })).toThrow();
		expect(() => messagePartSchema.parse({ label: "Example", type: "mention" })).toThrow();
		expect(messagePartSchema.parse({ type: "mention", userId: "10002" })).toEqual({
			type: "mention",
			userId: "10002",
		});
		expect(messagePartText({ type: "mention", userId: "10002" })).toBe("@10002");
		expect(messagePartSchema.parse({ all: true, type: "mention" })).toEqual({
			all: true,
			type: "mention",
		});
	});

	test("requires a resolvable reference for media parts", () => {
		expect(() => messagePartSchema.parse({ type: "image" })).toThrow();
		expect(() => messagePartSchema.parse({ fileName: "x.txt", type: "file" })).toThrow();
		expect(
			messagePartSchema.parse({ fileName: "x.txt", sourceUrl: "https://x.test/x", type: "file" }),
		).toEqual({ fileName: "x.txt", sourceUrl: "https://x.test/x", type: "file" });
	});

	test("exposes the canonical media reference for stored media parts", () => {
		expect(
			messagePartMediaReferenceText({
				durationMs: 12_400,
				mediaId: "media-video",
				mimeType: "video/mp4",
				type: "video",
			}),
		).toBe("[video mediaId=media-video mime=video/mp4 duration=12s]");
		expect(messagePartMediaReferenceText({ mediaId: "media-audio", type: "audio" })).toBe(
			"[audio mediaId=media-audio]",
		);
		expect(messagePartMediaReferenceText({ mediaId: "media-image", type: "image" })).toBe(
			"[image mediaId=media-image]",
		);
	});

	test("omits the reference for parts whose bytes are not in the media store", () => {
		expect(
			messagePartMediaReferenceText({ sourceUrl: "https://cdn.test/a.mp4", type: "video" }),
		).toBe("[video]");
		expect(messagePartMediaReferenceText({ channelRef: "file-1", type: "audio" })).toBe("[audio]");
	});

	test("keeps model text reference-bearing and transcript text neutral", () => {
		const stored: MessagePart = { mediaId: "media-video", type: "video" };
		expect(messagePartModelText(stored)).toBe("[video mediaId=media-video]");
		expect(messagePartText(stored)).toBe("[video]");
		// Non-media parts and sticker faces must not change their neutral rendering.
		expect(messagePartModelText({ text: "hi", type: "text" })).toBe("hi");
		expect(messagePartModelText({ channelRef: "face:1", type: "sticker" })).toBe("[sticker]");
		expect(messagePartModelText({ fileName: "a.pdf", type: "file" })).toBe("[file: a.pdf]");
		expect(
			messagePartModelText({
				fileName: "clip.mp4",
				mediaId: "media-file",
				mimeType: "video/mp4",
				type: "file",
			}),
		).toBe("[file: clip.mp4 mediaId=media-file mime=video/mp4]");
	});

	test("exposes audio transcripts in model text while preserving stored media references", () => {
		expect(
			messagePartModelText({
				channelRef: "voice-1.amr",
				mimeType: "audio/*",
				transcript: "帮我查一下今天的天气",
				transcriptStatus: "ok",
				type: "audio",
			}),
		).toBe("[voice: 帮我查一下今天的天气]");
		expect(
			messagePartModelText({
				durationMs: 4_000,
				mediaId: "media-audio",
				mimeType: "audio/mpeg",
				transcript: "打开台灯",
				transcriptStatus: "ok",
				type: "audio",
			}),
		).toBe("[voice: 打开台灯] [audio mediaId=media-audio mime=audio/mpeg duration=4s]");
		expect(
			messagePartModelText({
				mediaId: "media-audio-raw",
				mimeType: "audio/mpeg",
				transcriptStatus: "fallback",
				type: "audio",
			}),
		).toBe("[audio mediaId=media-audio-raw mime=audio/mpeg]");
	});
});
