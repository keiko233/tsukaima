import { describe, expect, test } from "bun:test";
import type { MessagePart } from "@tsukaima/contracts";
import {
	containsUnicodeEmoji,
	extractUnicodeEmojis,
	resolveOutboundEmojiPolicy,
	sanitizeOutboundEmojiParts,
	sanitizeOutboundEmojiText,
} from "./emoji-guard.ts";

describe("outbound Unicode emoji guardrail", () => {
	test("strips standard smiley, pictographic, skin-tone, ZWJ, keycap, and flag emoji", () => {
		const input = "好的😄马上看😏 没问题👍🏽 全家福👨‍👩‍👧‍👦 第1️⃣步 旗帜🇨🇳 爱心❤️ 提醒⚠️ 星星✨ 完成✅";
		expect(containsUnicodeEmoji(input)).toBe(true);
		const result = sanitizeOutboundEmojiText(input);
		expect(result.hadEmoji).toBe(true);
		expect(result.removedCount).toBe(10);
		expect(result.becameEmpty).toBe(false);
		expect(containsUnicodeEmoji(result.text)).toBe(false);
		expect(result.text).toBe("好的马上看 没问题 全家福 第步 旗帜 爱心 提醒 星星 完成");
	});

	test("preserves CJK, Latin, kaomoji, punctuation, bullets, numbers, and bare legal symbols", () => {
		const input = "你好，世界！• 项目 1 / #2 / *ok* — 省略…「引用」^_^ QAQ orz © 2026 Acme® Brand™";
		expect(containsUnicodeEmoji(input)).toBe(false);
		const result = sanitizeOutboundEmojiText(input);
		expect(result.hadEmoji).toBe(false);
		expect(result.removedCount).toBe(0);
		expect(result.text).toBe(input);
	});

	test("strips variation-selector-16 presentation of legal symbols and orphan selectors", () => {
		const result = sanitizeOutboundEmojiText("Test ©️ ®️ ™️ \uFE0F ok");
		expect(result.hadEmoji).toBe(true);
		expect(result.text).toBe("Test ok");
	});

	test("marks emoji-only replies as becameEmpty so outbound layers suppress empty sends", () => {
		const result = sanitizeOutboundEmojiText("  😄😏✨  ");
		expect(result.hadEmoji).toBe(true);
		expect(result.becameEmpty).toBe(true);
		expect(result.text).toBe("");
		expect(extractUnicodeEmojis("😄😏")).toEqual(["😄", "😏"]);
	});

	test("preserves multi-line structure while tidying inline spaces", () => {
		const input = "第一行 😄 测试\n第二行 😏\n\n第三行 ok";
		const result = sanitizeOutboundEmojiText(input);
		expect(result.hadEmoji).toBe(true);
		expect(result.text).toBe("第一行 测试\n第二行\n\n第三行 ok");
	});

	test("respects explicit allow policy without mutating text", () => {
		const input = "Allow mode 😄 keeps emoji";
		const result = sanitizeOutboundEmojiText(input, { policy: "allow" });
		expect(result.hadEmoji).toBe(false);
		expect(result.removedCount).toBe(0);
		expect(result.text).toBe(input);
	});

	test("sanitizes MessagePart arrays while preserving stickers and images untouched", () => {
		const parts: MessagePart[] = [
			{ text: "先发个图 😄", type: "text" },
			{ mediaId: "media-sticker-1", type: "sticker" },
			{ text: "😏", type: "text" },
			{ mediaId: "media-img-2", type: "image" },
		];
		const result = sanitizeOutboundEmojiParts(parts);
		expect(result.hadEmoji).toBe(true);
		expect(result.removedCount).toBe(2);
		expect(result.becameEmpty).toBe(false);
		expect(result.parts).toEqual([
			{ text: "先发个图", type: "text" },
			{ mediaId: "media-sticker-1", type: "sticker" },
			{ mediaId: "media-img-2", type: "image" },
		]);
	});

	test("defaults to forbid across IM chat surfaces", () => {
		expect(resolveOutboundEmojiPolicy("group")).toBe("forbid");
		expect(resolveOutboundEmojiPolicy("private")).toBe("forbid");
		expect(resolveOutboundEmojiPolicy("webui")).toBe("forbid");
		expect(resolveOutboundEmojiPolicy("group", "allow")).toBe("allow");
	});
});
